'use strict';

/* ============================================================
   رسالة مجهولة — سيرفر صغير (Node، بدون أي مكتبات)
   - بيخدم الموقع (public/index.html)
   - وبيخزّن الرسايل في مستودع GitHub خاص (Contents API)
     عشان البيانات تفضل موجودة بعد أي restart على الخطة المجانية
   ============================================================ */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

const MAX_TEXT = Number(process.env.MAX_TEXT || 1000);
const MAX_MSGS_PER_OWNER = Number(process.env.MAX_MSGS_PER_OWNER || 1000);
const MAX_STORE_BYTES = 900 * 1024;          // حد GitHub لقراءة الملف عبر Contents API

const DATA_REPO = process.env.DATA_REPO || '';
const DATA_TOKEN = process.env.DATA_TOKEN || '';
const DATA_FILE = process.env.DATA_FILE || 'messages.json';
const DATA_BRANCH = process.env.DATA_BRANCH || 'main';
const LOCAL_DATA = process.env.LOCAL_DATA || '';   // للتجربة المحلية بدون GitHub

const useGithub = !!(DATA_REPO && DATA_TOKEN);

if (!useGithub && !LOCAL_DATA) {
  console.error('FATAL: مفيش مكان تخزين. حط DATA_REPO + DATA_TOKEN أو LOCAL_DATA.');
  process.exit(1);
}

/* ---------------- التخزين ---------------- */

const GH_API = 'https://api.github.com';

function ghHeaders() {
  return {
    Authorization: 'Bearer ' + DATA_TOKEN,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'anon-message',
    'X-GitHub-Api-Version': '2022-11-28'
  };
}

function empty() {
  return { v: 1, owners: {}, messages: {} };
}

function normalize(d) {
  const out = empty();
  if (d && typeof d === 'object') {
    if (d.owners && typeof d.owners === 'object') out.owners = d.owners;
    if (d.messages && typeof d.messages === 'object') out.messages = d.messages;
  }
  return out;
}

let cache = null;
let sha = null;
let chain = Promise.resolve();

function withLock(fn) {
  const p = chain.then(fn, fn);
  chain = p.then(() => {}, () => {});
  return p;
}

async function ghRead() {
  const url = `${GH_API}/repos/${DATA_REPO}/contents/${DATA_FILE}`;
  const r = await fetch(url, { headers: ghHeaders() });
  if (r.status === 404) return { data: empty(), sha: null };
  if (!r.ok) throw new Error('github read ' + r.status + ' ' + (await r.text()).slice(0, 200));
  const j = await r.json();
  const raw = Buffer.from(j.content || '', 'base64').toString('utf8');
  return { data: normalize(raw ? JSON.parse(raw) : null), sha: j.sha };
}

async function ghWrite(data, prevSha, label) {
  const url = `${GH_API}/repos/${DATA_REPO}/contents/${DATA_FILE}`;
  const body = {
    message: label,
    content: Buffer.from(JSON.stringify(data), 'utf8').toString('base64'),
    branch: DATA_BRANCH
  };
  if (prevSha) body.sha = prevSha;
  const r = await fetch(url, {
    method: 'PUT',
    headers: Object.assign(ghHeaders(), { 'Content-Type': 'application/json' }),
    body: JSON.stringify(body)
  });
  if (!r.ok) {
    const t = await r.text();
    const err = new Error('github write ' + r.status + ' ' + t.slice(0, 200));
    err.status = r.status;
    throw err;
  }
  const j = await r.json();
  return j.content.sha;
}

async function load() {
  if (cache) return cache;
  if (useGithub) {
    const r = await ghRead();
    cache = r.data;
    sha = r.sha;
  } else {
    try {
      cache = normalize(JSON.parse(fs.readFileSync(LOCAL_DATA, 'utf8')));
    } catch (e) {
      cache = empty();
    }
  }
  return cache;
}

async function persist(label) {
  const size = Buffer.byteLength(JSON.stringify(cache), 'utf8');
  if (size > MAX_STORE_BYTES) {
    const err = new Error('store full');
    err.status = 507;
    throw err;
  }
  if (useGithub) {
    try {
      sha = await ghWrite(cache, sha, label);
    } catch (e) {
      if (e.status === 409) {                 // حد تاني كتب في نفس الوقت
        const r = await ghRead();
        cache = r.data;
        sha = r.sha;
        sha = await ghWrite(cache, sha, label);
      } else {
        throw e;
      }
    }
  } else {
    fs.writeFileSync(LOCAL_DATA, JSON.stringify(cache));
  }
}

/* ---------------- أدوات ---------------- */

function newId(bytes) {
  return crypto.randomBytes(bytes).toString('base64url').replace(/[-_]/g, '').slice(0, bytes === 9 ? 12 : 8);
}

function cleanText(s) {
  if (typeof s !== 'string') return '';
  return s
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
}

function clientKey(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = xf || req.socket.remoteAddress || 'unknown';
  return crypto.createHash('sha256').update(ip).digest('hex').slice(0, 16);
}

const buckets = new Map();

function hit(key, limit, windowMs) {
  const now = Date.now();
  let arr = buckets.get(key);
  if (!arr) { arr = []; buckets.set(key, arr); }
  while (arr.length && now - arr[0] > windowMs) arr.shift();
  if (arr.length >= limit) return false;
  arr.push(now);
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [k, a] of buckets) {
    while (a.length && now - a[0] > 3600e3) a.shift();
    if (!a.length) buckets.delete(k);
  }
}, 300e3).unref();

const SEC = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains'
};

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  }, SEC));
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let n = 0;
    const chunks = [];
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) {
        const e = new Error('too large');
        e.status = 413;
        reject(e);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function maskPath(p) {
  return p.replace(/\/api\/owners\/[A-Za-z0-9_-]+/g, '/api/owners/*');
}

const HTML_PATH = path.join(__dirname, 'public', 'index.html');
let htmlCache = null;
let htmlMtime = 0;

function serveIndex(res) {
  try {
    const st = fs.statSync(HTML_PATH);
    if (!htmlCache || st.mtimeMs !== htmlMtime) {
      htmlCache = fs.readFileSync(HTML_PATH);
      htmlMtime = st.mtimeMs;
    }
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('index.html missing');
    return;
  }
  res.writeHead(200, Object.assign({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'Content-Length': htmlCache.length
  }, SEC));
  res.end(htmlCache);
}

/* ---------------- المسارات ---------------- */

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const ip = clientKey(req);

  if (!hit('all:' + ip, 180, 60e3)) return json(res, 429, { error: 'too_many' });

  if (p === '/' || p === '/index.html') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method' });
    return serveIndex(res);
  }

  if (p === '/favicon.ico') {
    res.writeHead(204, SEC);
    return res.end();
  }

  if (p === '/api/health') {
    const d = await load();
    return json(res, 200, {
      status: 'ok',
      storage: useGithub ? 'github' : 'local',
      owners: Object.keys(d.owners).length,
      messages: Object.keys(d.messages).length
    });
  }

  /* إنشاء هوية جديدة (لينك جديد) */
  if (p === '/api/owners' && req.method === 'POST') {
    if (!hit('own:' + ip, 6, 3600e3)) return json(res, 429, { error: 'too_many_owners' });
    const out = await withLock(async () => {
      const d = await load();
      const id = newId(9);
      d.owners[id] = { t: Date.now() };
      d.messages[id] = [];
      await persist('new owner');
      return id;
    });
    return json(res, 201, { id: out });
  }

  /* /api/owners/:id/messages  و  /api/owners/:id/messages/:mid */
  const m = p.match(/^\/api\/owners\/([A-Za-z0-9_-]{8,32})(?:\/messages(?:\/([A-Za-z0-9_-]{4,40}))?)?$/);
  if (m) {
    const id = m[1];
    const mid = m[2] || null;
    const d0 = await load();
    if (!d0.owners[id]) return json(res, 404, { error: 'not_found' });

    if (!mid && req.method === 'GET') {
      if (!hit('read:' + ip, 120, 60e3)) return json(res, 429, { error: 'too_many' });
      const list = (d0.messages[id] || []).slice(0, 200);
      return json(res, 200, { count: (d0.messages[id] || []).length, messages: list });
    }

    if (!mid && req.method === 'POST') {
      if (!hit('send:' + ip, 10, 600e3)) return json(res, 429, { error: 'too_many_sends' });
      let payload;
      try {
        payload = JSON.parse(await readBody(req, 8 * 1024));
      } catch (e) {
        return json(res, e.status || 400, { error: 'bad_json' });
      }
      const text = cleanText(payload && payload.text);
      if (!text) return json(res, 400, { error: 'empty' });
      if (text.length > MAX_TEXT) return json(res, 400, { error: 'too_long' });

      const saved = await withLock(async () => {
        const d = await load();
        const list = d.messages[id] || (d.messages[id] = []);
        if (list.length >= MAX_MSGS_PER_OWNER) {
          const e = new Error('full');
          e.status = 507;
          throw e;
        }
        const msg = { id: crypto.randomBytes(6).toString('hex'), t: text, ts: Date.now() };
        list.unshift(msg);
        await persist('message');
        return msg;
      });
      return json(res, 201, { ok: true, id: saved.id });
    }

    if (mid && req.method === 'DELETE') {
      if (!hit('del:' + ip, 60, 600e3)) return json(res, 429, { error: 'too_many' });
      const done = await withLock(async () => {
        const d = await load();
        const list = d.messages[id] || [];
        const i = list.findIndex((x) => x.id === mid);
        if (i < 0) return false;
        list.splice(i, 1);
        await persist('delete message');
        return true;
      });
      if (!done) return json(res, 404, { error: 'not_found' });
      return json(res, 200, { ok: true });
    }

    return json(res, 405, { error: 'method' });
  }

  return json(res, 404, { error: 'not_found' });
}

const server = http.createServer((req, res) => {
  const t0 = Date.now();
  res.on('finish', () => {
    console.log(`${req.method} ${maskPath(new URL(req.url, 'http://x').pathname)} ${res.statusCode} ${Date.now() - t0}ms`);
  });
  handle(req, res).catch((e) => {
    console.error('ERR', e && e.message);
    if (!res.headersSent) json(res, e && e.status ? e.status : 500, { error: 'server' });
  });
});

load()
  .then(() => {
    server.listen(PORT, HOST, () => {
      console.log(`anon-message listening on ${HOST}:${PORT} storage=${useGithub ? 'github' : 'local'}`);
    });
  })
  .catch((e) => {
    console.error('FATAL boot', e.message);
    process.exit(1);
  });
