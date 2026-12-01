// KlychCoin v2: Node.js 18+ и Postgres (переменная DATABASE_URL)
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { Pool } = require('pg');
const PORT = process.env.PORT || 3000;
const DB_URL = process.env.DATABASE_URL;
if (!DB_URL && !global.__POOL) { console.error('Не задана переменная DATABASE_URL'); process.exit(1); }
const pool = global.__POOL || new Pool({ connectionString: DB_URL, max: 5, ssl: /localhost|127\.0\.0\.1/.test(DB_URL) ? false : { rejectUnauthorized: false } });

const AUTO  = [{id:'a1',inc:1,base:100},{id:'a2',inc:8,base:1100},{id:'a3',inc:50,base:12000},{id:'a4',inc:400,base:130000}];
const CLICK = [{id:'c1',inc:1,base:50},{id:'c2',inc:5,base:500},{id:'c3',inc:25,base:5000},{id:'c4',inc:150,base:60000}];
const ITEMS = Object.fromEntries([...AUTO, ...CLICK].map(i => [i.id, i]));
const MAX_TPS = 15, BURST = 40, OFFLINE_CAP = 7200, COMMUNITY_FEE = 500;

// ---------- БД ----------
let chain = Promise.resolve();                    // один запрос за раз: так балансы не гоняются друг с другом
const locked = fn => { const r = chain.then(() => fn()); chain = r.catch(() => {}); return r; };
async function tx(fn) {
  const c = await pool.connect();
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
}
async function initDb() {
  await pool.query(`CREATE TABLE IF NOT EXISTS players(
    id SERIAL PRIMARY KEY, name TEXT NOT NULL, kid TEXT, av TEXT, th TEXT UNIQUE NOT NULL,
    bal DOUBLE PRECISION NOT NULL DEFAULT 0, total DOUBLE PRECISION NOT NULL DEFAULT 0, taps BIGINT NOT NULL DEFAULT 0,
    lv TEXT NOT NULL DEFAULT '{}', t BIGINT NOT NULL, bucket DOUBLE PRECISION NOT NULL DEFAULT 40, created BIGINT NOT NULL)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS communities(
    id SERIAL PRIMARY KEY, name TEXT NOT NULL, kgid TEXT, owner INTEGER NOT NULL,
    bal DOUBLE PRECISION NOT NULL DEFAULT 0, created BIGINT NOT NULL)`);
}

// ---------- игровая логика ----------
const toP = r => r && ({ id: +r.id, name: r.name, kid: r.kid, av: r.av, bal: +r.bal, total: +r.total, taps: +r.taps, lv: JSON.parse(r.lv || '{}'), t: +r.t, bucket: +r.bucket });
const lv = (p, id) => p.lv[id] || 0;
const perClick = p => 1 + CLICK.reduce((s, i) => s + i.inc * lv(p, i.id), 0);
const perSec = p => AUTO.reduce((s, i) => s + i.inc * lv(p, i.id), 0);
const cost = (p, it) => Math.floor(it.base * Math.pow(1.15, lv(p, it.id)));
const pub = p => ({ id: p.id, name: p.name, av: p.av, kid: p.kid, bal: p.bal, total: p.total, taps: p.taps, lv: p.lv, perClick: perClick(p), perSec: perSec(p) });
function settle(p) {
  const now = Date.now(), dt = Math.max(0, Math.min((now - p.t) / 1000, OFFLINE_CAP));
  const g = dt * perSec(p); p.bal += g; p.total += g; p.t = now;
  p.bucket = Math.min(BURST, p.bucket + dt * MAX_TPS);
}
const savePlayer = (c, p) => c.query('UPDATE players SET bal=$1,total=$2,taps=$3,lv=$4,t=$5,bucket=$6 WHERE id=$7', [p.bal, p.total, p.taps, JSON.stringify(p.lv), p.t, p.bucket, p.id]);
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const NAME_RE = /^[\p{L}\d _.\-]{2,30}$/u;
const SAFE_ID = /^[\w.\-]{1,32}$/;

const regHits = {};
function regAllowed(ip) {
  const h = Date.now() - 3600e3; regHits[ip] = (regHits[ip] || []).filter(t => t > h);
  if (regHits[ip].length >= 30) return false; regHits[ip].push(Date.now()); return true;
}
const topRow = r => ({ id: +r.id, name: r.name, av: r.av || null, bal: Math.floor(+r.bal) });

const routes = {
  '/api/register': async (c, _p, b, ip) => {
    const name = String(b.name || '').trim();
    if (!NAME_RE.test(name)) return [400, { error: 'Ник: 2–30 символов, буквы, цифры, пробел, _ . -' }];
    if (!regAllowed(ip)) return [429, { error: 'Слишком много регистраций, попробуй позже' }];
    const kid = SAFE_ID.test(String(b.kid || '')) ? String(b.kid) : null;
    const av = /^https:\/\/kaltent\.online\/[^\s"'<>]{1,300}$/.test(String(b.av || '')) ? String(b.av) : null;
    const token = crypto.randomBytes(24).toString('hex'), now = Date.now();
    const r = await c.query('INSERT INTO players(name,kid,av,th,t,bucket,created) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *', [name, kid, av, sha(token), now, BURST, now]);
    return [200, { token, me: pub(toP(r.rows[0])) }];
  },
  '/api/profile': async (c, p, b) => {
    const name = String(b.name || p.name).trim();
    if (!NAME_RE.test(name)) return [400, { error: 'Ник: 2–30 символов, буквы, цифры, пробел, _ . -' }];
    p.name = name;
    if (/^https:\/\/kaltent\.online\/[^\s"'<>]{1,300}$/.test(String(b.av || ''))) p.av = String(b.av);
    if (SAFE_ID.test(String(b.kid || ''))) p.kid = String(b.kid);
    await c.query('UPDATE players SET name=$1, av=$2, kid=$3 WHERE id=$4', [p.name, p.av, p.kid, p.id]);
    return [200, { me: pub(p) }];
  },
  '/api/state': async (c, p) => [200, { me: pub(p) }],
  '/api/tap': async (c, p, b) => {
    let n = Math.floor(Number(b.n)); if (!(n > 0)) return [400, { error: 'Нет кликов' }];
    n = Math.min(n, Math.floor(p.bucket));
    if (n > 0) { p.bucket -= n; p.taps += n; const g = n * perClick(p); p.bal += g; p.total += g; }
    return [200, { me: pub(p) }];
  },
  '/api/buy': async (c, p, b) => {
    const it = ITEMS[b.id]; if (!it) return [400, { error: 'Нет такого улучшения' }];
    const k = cost(p, it); if (p.bal < k) return [400, { error: 'Не хватает ключей' }];
    p.bal -= k; p.lv[it.id] = lv(p, it.id) + 1;
    return [200, { me: pub(p) }];
  },
  '/api/send': async (c, p, b) => {
    const amt = Math.floor(Number(b.amount)), to = Math.floor(Number(b.to));
    if (!(to > 0)) return [400, { error: 'Укажи ID получателя' }];
    if (to === p.id) return [400, { error: 'Нельзя перевести самому себе' }];
    if (!(amt >= 1)) return [400, { error: 'Сумма должна быть от 1' }];
    if (amt > Math.floor(p.bal)) return [400, { error: 'Не хватает ключей' }];
    const rr = await c.query('SELECT * FROM players WHERE id=$1', [to]);
    if (!rr.rows.length) return [404, { error: 'Игрок с таким ID не найден' }];
    const q = toP(rr.rows[0]); settle(q); q.bal += amt; p.bal -= amt;
    await savePlayer(c, q);
    return [200, { me: pub(p), sent: { to: q.name, amount: amt } }];
  },
  '/api/top': async (c, p, b) => {
    if (b.scope === 'friends') {
      const ks = (Array.isArray(b.kids) ? b.kids : []).slice(0, 500).map(String).filter(k => SAFE_ID.test(k));
      const ph = ks.map((_, i) => '$' + (i + 2)).join(',');
      const r = await c.query('SELECT id,name,av,bal FROM players WHERE id=$1' + (ks.length ? ' OR kid IN (' + ph + ')' : '') + ' ORDER BY bal DESC LIMIT 50', [p.id, ...ks]);
      return [200, { top: r.rows.map(topRow) }];
    }
    const r = await c.query('SELECT id,name,av,bal FROM players ORDER BY bal DESC LIMIT 50');
    return [200, { top: r.rows.map(topRow) }];
  },
  '/api/communities': async c => {
    const r = await c.query('SELECT id,name,bal FROM communities ORDER BY bal DESC LIMIT 50');
    return [200, { top: r.rows.map(topRow) }];
  },
  '/api/community/create': async (c, p, b) => {
    const name = String(b.name || '').trim();
    if (!NAME_RE.test(name)) return [400, { error: 'Название: 2–30 символов, буквы, цифры, пробел, _ . -' }];
    if (p.bal < COMMUNITY_FEE) return [400, { error: 'Создание стоит ' + COMMUNITY_FEE + ' ключей' }];
    const own = await c.query('SELECT COUNT(*) AS n FROM communities WHERE owner=$1', [p.id]);
    if (+own.rows[0].n >= 3) return [400, { error: 'Не больше 3 сообществ на игрока' }];
    const kgid = SAFE_ID.test(String(b.kgid || '')) ? String(b.kgid) : null;
    p.bal -= COMMUNITY_FEE;
    const r = await c.query('INSERT INTO communities(name,kgid,owner,created) VALUES($1,$2,$3,$4) RETURNING id', [name, kgid, p.id, Date.now()]);
    return [200, { me: pub(p), community: { id: +r.rows[0].id, name } }];
  },
  '/api/community/send': async (c, p, b) => {
    const amt = Math.floor(Number(b.amount)), to = Math.floor(Number(b.to));
    if (!(amt >= 1)) return [400, { error: 'Сумма должна быть от 1' }];
    if (amt > Math.floor(p.bal)) return [400, { error: 'Не хватает ключей' }];
    const r = await c.query('SELECT id,name FROM communities WHERE id=$1', [to]);
    if (!r.rows.length) return [404, { error: 'Сообщество не найдено' }];
    p.bal -= amt;
    await c.query('UPDATE communities SET bal = bal + $1 WHERE id=$2', [amt, to]);
    return [200, { me: pub(p), sent: { to: r.rows[0].name, amount: amt } }];
  }
};

// ---------- HTTP ----------
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' });
  res.end(JSON.stringify(obj));
}
const readBody = req => new Promise((ok, no) => {
  let b = ''; req.on('data', d => { b += d; if (b.length > 8192) { no(new Error('big')); req.destroy(); } });
  req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch (e) { no(e); } });
});

const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (req.method === 'GET' && url === '/api/config') return send(res, 200, { communityFee: COMMUNITY_FEE });
  if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
  }
  const h = routes[url];
  if (req.method !== 'POST' || !h) return send(res, 404, { error: 'Не найдено' });
  try {
    const body = await readBody(req);
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    const auth = (req.headers.authorization || '').replace(/^Bearer /, '');
    const [code, out] = await locked(() => tx(async c => {
      let p = null;
      if (url !== '/api/register') {
        const r = await c.query('SELECT * FROM players WHERE th=$1', [sha(auth)]);
        if (!r.rows.length) return [401, { error: 'Нужно войти заново' }];
        p = toP(r.rows[0]); settle(p);
      }
      const o = await h(c, p, body, ip);
      if (p) await savePlayer(c, p);
      return o;
    }));
    send(res, code, Object.assign({ ok: code === 200 }, out));
  } catch (e) { console.error(e); send(res, 500, { error: 'Ошибка сервера' }); }
});

module.exports = { start: async () => { await initDb(); return new Promise(r => server.listen(PORT, () => { console.log('KlychCoin on :' + PORT); r(server); })); } };
if (require.main === module) module.exports.start().catch(e => { console.error(e); process.exit(1); });
