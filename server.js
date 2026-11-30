// KlychCoin server: без зависимостей, только Node.js 18+
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const DIR = process.env.DATA_DIR || __dirname;           // папка для data.json
const FILE = path.join(DIR, 'data.json');

const AUTO  = [{id:'a1',inc:1,base:100},{id:'a2',inc:8,base:1100},{id:'a3',inc:50,base:12000},{id:'a4',inc:400,base:130000}];
const CLICK = [{id:'c1',inc:1,base:50},{id:'c2',inc:5,base:500},{id:'c3',inc:25,base:5000},{id:'c4',inc:150,base:60000}];
const ITEMS = Object.fromEntries([...AUTO, ...CLICK].map(i => [i.id, i]));
const MAX_TPS = 15, BURST = 40, OFFLINE_CAP = 7200;

let db = { players: {} };                                  // ключ: ник в нижнем регистре
try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) {}
const byToken = {};
for (const p of Object.values(db.players)) byToken[p.th] = p;

let dirty = false;
function flush() {
  if (!dirty) return; dirty = false;
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(db));
  fs.renameSync(FILE + '.tmp', FILE);
}
setInterval(flush, 5000);
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { flush(); process.exit(0); });

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const lv = (p, id) => p.lv[id] || 0;
const perClick = p => 1 + CLICK.reduce((s, i) => s + i.inc * lv(p, i.id), 0);
const perSec = p => AUTO.reduce((s, i) => s + i.inc * lv(p, i.id), 0);
const cost = (p, it) => Math.floor(it.base * Math.pow(1.15, lv(p, it.id)));

function settle(p) {                                       // начислить пассивный доход и восстановить лимит кликов
  const now = Date.now(), dt = Math.max(0, Math.min((now - p.t) / 1000, OFFLINE_CAP));
  const g = dt * perSec(p); p.bal += g; p.total += g; p.t = now;
  p.bucket = Math.min(BURST, (p.bucket ?? BURST) + dt * MAX_TPS);
  dirty = true;
}
const pub = p => ({ name: p.name, bal: p.bal, total: p.total, taps: p.taps, lv: p.lv, perClick: perClick(p), perSec: perSec(p) });

const regHits = {};                                        // простой лимит регистраций с одного IP
function regAllowed(ip) {
  const h = Date.now() - 3600e3;
  regHits[ip] = (regHits[ip] || []).filter(t => t > h);
  if (regHits[ip].length >= 10) return false;
  regHits[ip].push(Date.now()); return true;
}

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((ok, no) => {
    let b = ''; req.on('data', c => { b += c; if (b.length > 4096) { no(new Error('big')); req.destroy(); } });
    req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch (e) { no(e); } });
  });
}

const routes = {
  '/api/register': (p, b, ip) => {
    const name = String(b.name || '').trim();
    if (!/^[\p{L}\d _.\-]{2,20}$/u.test(name)) return [400, { error: 'Ник: 2–20 символов, буквы, цифры, пробел, _ . -' }];
    const key = name.toLowerCase();
    if (db.players[key]) return [409, { error: 'Этот ник уже занят' }];
    if (!regAllowed(ip)) return [429, { error: 'Слишком много регистраций, попробуй позже' }];
    const token = crypto.randomBytes(24).toString('hex');
    const np = { name, th: sha(token), bal: 0, total: 0, taps: 0, lv: {}, t: Date.now(), bucket: BURST };
    db.players[key] = np; byToken[np.th] = np; dirty = true;
    return [200, { token, me: pub(np) }];
  },
  '/api/state': p => [200, { me: pub(p) }],
  '/api/tap': (p, b) => {
    let n = Math.floor(Number(b.n)); if (!(n > 0)) return [400, { error: 'Нет кликов' }];
    n = Math.min(n, Math.floor(p.bucket));
    if (n > 0) { p.bucket -= n; p.taps += n; const g = n * perClick(p); p.bal += g; p.total += g; dirty = true; }
    return [200, { me: pub(p) }];
  },
  '/api/buy': (p, b) => {
    const it = ITEMS[b.id]; if (!it) return [400, { error: 'Нет такого улучшения' }];
    const c = cost(p, it); if (p.bal < c) return [400, { error: 'Не хватает ключей' }];
    p.bal -= c; p.lv[it.id] = lv(p, it.id) + 1; dirty = true;
    return [200, { me: pub(p) }];
  },
  '/api/send': (p, b) => {
    const amt = Math.floor(Number(b.amount));
    const to = db.players[String(b.to || '').trim().toLowerCase()];
    if (!to) return [404, { error: 'Игрок с таким ником не найден' }];
    if (to === p) return [400, { error: 'Нельзя перевести самому себе' }];
    if (!(amt >= 1)) return [400, { error: 'Сумма должна быть от 1' }];
    if (amt > Math.floor(p.bal)) return [400, { error: 'Не хватает ключей' }];
    settle(to); p.bal -= amt; to.bal += amt; dirty = true;
    return [200, { me: pub(p), sent: { to: to.name, amount: amt } }];
  }
};

http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (req.method === 'GET' && url === '/api/top') {
    const top = Object.values(db.players).sort((a, b) => b.bal - a.bal).slice(0, 50).map(p => ({ name: p.name, bal: Math.floor(p.bal) }));
    return send(res, 200, { top });
  }
  if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
  }
  const h = routes[url];
  if (req.method !== 'POST' || !h) return send(res, 404, { error: 'Не найдено' });
  try {
    const body = await readBody(req);
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    let p = null;
    if (url !== '/api/register') {
      p = byToken[sha((req.headers.authorization || '').replace(/^Bearer /, ''))];
      if (!p) return send(res, 401, { error: 'Нужно войти заново' });
      settle(p);
    }
    const [code, out] = h(p, body, ip);
    send(res, code, Object.assign({ ok: code === 200 }, out));
  } catch (e) { send(res, 400, { error: 'Плохой запрос' }); }
}).listen(PORT, () => console.log('KlychCoin on :' + PORT));
