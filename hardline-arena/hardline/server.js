const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');
const PUB = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript' };
const server = http.createServer((q, s) => {
  const f = q.url.split('?')[0] === '/' ? 'index.html' : path.basename(q.url.split('?')[0]);
  fs.readFile(path.join(PUB, f), (e, d) => {
    if (e) { s.writeHead(404); return s.end('Not found'); }
    s.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'text/plain' }); s.end(d);
  });
});
const wss = new WebSocketServer({ server, maxPayload: 4096 });

// ---- Map: boxes are [centerX, centerZ, width, depth, height] ----
const S = 60; let sd = 11; const rnd = () => (sd = sd * 16807 % 2147483647) / 2147483647;
const boxes = [[0, -S, 2 * S + 4, 2, 10], [0, S, 2 * S + 4, 2, 10], [-S, 0, 2, 2 * S + 4, 10], [S, 0, 2, 2 * S + 4, 10]];
const HS = [1.2, 1.2, 2.5, 4, 6];
for (let i = 0; i < 70; i++) {
  const x = (rnd() * 2 - 1) * (S - 8), z = (rnd() * 2 - 1) * (S - 8);
  const w = 2 + rnd() * 6, d = 2 + rnd() * 6, h = HS[Math.floor(rnd() * 5)];
  if (Math.abs(x) < 5 && Math.abs(z) < 5) continue;
  boxes.push([x, z, w, d, h]);
}

// ---- Weapons (damage, fire delay in ms, pellets, spread) ----
const W = [
  { n: 'Rifle', delay: 100, dmg: 22, pel: 1, sp: 0.014 },
  { n: 'Sniper', delay: 1100, dmg: 90, pel: 1, sp: 0 },
  { n: 'Shotgun', delay: 850, dmg: 13, pel: 8, sp: 0.075 },
];
const KILLS_TO_WIN = 25, ROUND_MS = 300000, MAX_PLAYERS = 16;
const players = {}; let nid = 1, phase = 0, roundEnd = Date.now() + ROUND_MS, overUntil = 0, winner = '';
const send = (p, o) => { if (p.ws.readyState === 1) p.ws.send(JSON.stringify(o)); };
const all = o => { const s = JSON.stringify(o); for (const p of Object.values(players)) if (p.ws.readyState === 1) p.ws.send(s); };

function rayBox(o, d, b) {
  const mn = [b[0] - b[2] / 2, 0, b[1] - b[3] / 2], mx = [b[0] + b[2] / 2, b[4], b[1] + b[3] / 2];
  let t0 = 0, t1 = 1e9;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) < 1e-9) { if (o[i] < mn[i] || o[i] > mx[i]) return 1e9; }
    else { let a = (mn[i] - o[i]) / d[i], c = (mx[i] - o[i]) / d[i]; if (a > c) [a, c] = [c, a]; t0 = Math.max(t0, a); t1 = Math.min(t1, c); if (t0 > t1) return 1e9; }
  }
  return t0;
}
function raySphere(o, d, c, r) {
  const ox = o[0] - c[0], oy = o[1] - c[1], oz = o[2] - c[2];
  const b = ox * d[0] + oy * d[1] + oz * d[2], cc = ox * ox + oy * oy + oz * oz - r * r, disc = b * b - cc;
  if (disc < 0) return 1e9; const t = -b - Math.sqrt(disc); return t > 0 ? t : 1e9;
}
function spawn(p) {
  let x, z;
  do { x = (Math.random() * 2 - 1) * (S - 6); z = (Math.random() * 2 - 1) * (S - 6); }
  while (boxes.some(b => Math.abs(x - b[0]) < b[2] / 2 + 1.5 && Math.abs(z - b[1]) < b[3] / 2 + 1.5));
  Object.assign(p, { x, y: 0, z, hp: 100, alive: true });
  send(p, { t: 'spawn', x, y: 0, z });
}
const num = (v, lo, hi, def) => (Number.isFinite(+v) ? Math.min(hi, Math.max(lo, +v)) : def);
function applyPose(p, m) {
  if (!p.alive || !p.joined) return;
  p.x = num(m.x, -S + 1, S - 1, p.x); p.y = num(m.y, 0, 40, p.y); p.z = num(m.z, -S + 1, S - 1, p.z);
  p.yaw = num(m.yaw, -1e4, 1e4, p.yaw); p.pt = num(m.pt, -1.55, 1.55, p.pt);
}
function endRound(top) { phase = 1; winner = top ? top.name : ''; overUntil = Date.now() + 8000; }
function kill(v, k) {
  v.alive = false; v.hp = 0; v.deaths++; k.kills++; v.respawnAt = Date.now() + 3000;
  send(v, { t: 'dead', by: k.name });
  all({ t: 'feed', s: k.name + ' [' + W[k.wp].n + '] ' + v.name });
  if (k.kills >= KILLS_TO_WIN && phase === 0) endRound(k);
}
function fire(p) {
  const w = W[p.wp], o = [p.x, p.y + 1.6, p.z];
  const base = [-Math.sin(p.yaw) * Math.cos(p.pt), Math.sin(p.pt), -Math.cos(p.yaw) * Math.cos(p.pt)];
  for (let i = 0; i < w.pel; i++) {
    const d = base.map(v => v + (Math.random() - 0.5) * w.sp * 2), l = Math.hypot(...d); d[0] /= l; d[1] /= l; d[2] /= l;
    let bt = 1e9; for (const b of boxes) bt = Math.min(bt, rayBox(o, d, b));
    let hit = null, head = false;
    for (const q of Object.values(players)) {
      if (q === p || !q.alive || !q.joined) continue;
      const th = raySphere(o, d, [q.x, q.y + 1.6, q.z], 0.28);
      const tb = Math.min(raySphere(o, d, [q.x, q.y + 0.5, q.z], 0.5), raySphere(o, d, [q.x, q.y + 1.1, q.z], 0.45));
      const t = Math.min(th, tb);
      if (t < bt && t < 150) { bt = t; hit = q; head = th < tb; }
    }
    const e = Math.min(bt, 150);
    if (hit && hit.alive) {
      hit.hp -= w.dmg * (head ? 1.8 : 1);
      send(p, { t: 'hit', h: head ? 1 : 0 }); send(hit, { t: 'dmg' });
      if (hit.hp <= 0) kill(hit, p);
    }
    all({ t: 'tr', s: p.id, a: o, b: [o[0] + d[0] * e, o[1] + d[1] * e, o[2] + d[2] * e] });
  }
}

wss.on('connection', ws => {
  if (Object.keys(players).length >= MAX_PLAYERS) { ws.close(); return; }
  const id = nid++;
  const p = players[id] = { id, ws, name: 'Player' + id, x: 0, y: 0, z: 0, yaw: 0, pt: 0, hp: 100, alive: false, joined: false, kills: 0, deaths: 0, wp: 0, last: 0, respawnAt: 0 };
  send(p, { t: 'init', id, boxes });
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'join' && !p.joined) {
      p.name = String(m.name || '').replace(/[^\w \-]/g, '').trim().slice(0, 14) || p.name; p.joined = true; spawn(p);
      all({ t: 'feed', s: p.name + ' joined' });
    } else if (m.t === 'st') { applyPose(p, m); p.wp = num(m.wp, 0, W.length - 1, p.wp) | 0; }
    else if (m.t === 'shoot') {
      const now = Date.now(); applyPose(p, m);
      if (phase !== 0 || !p.alive || now - p.last < W[p.wp].delay - 25) return;
      p.last = now; fire(p);
    }
  });
  ws.on('close', () => { delete players[id]; if (p.joined) all({ t: 'feed', s: p.name + ' left' }); });
});

setInterval(() => {
  const now = Date.now(), list = Object.values(players).filter(p => p.joined);
  if (phase === 0 && now > roundEnd) endRound(list.sort((a, b) => b.kills - a.kills)[0]);
  if (phase === 1 && now > overUntil) { phase = 0; roundEnd = now + ROUND_MS; for (const p of list) { p.kills = p.deaths = 0; spawn(p); } }
  for (const p of list) if (!p.alive && phase === 0 && p.respawnAt && now > p.respawnAt) { p.respawnAt = 0; spawn(p); }
  const r = v => Math.round(v * 100) / 100;
  all({ t: 's', ph: phase, w: winner, tm: Math.max(0, Math.ceil((roundEnd - now) / 1000)),
    p: list.map(p => [p.id, p.name, r(p.x), r(p.y), r(p.z), r(p.yaw), Math.max(0, Math.round(p.hp)), p.kills, p.deaths, p.alive ? 1 : 0, p.wp]) });
}, 50);
server.listen(process.env.PORT || 3000, () => console.log('Hardline Arena running on port', process.env.PORT || 3000));
