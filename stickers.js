// Стикерпаки из Telegram: загрузка через Bot API, кэш и раздача файлов браузеру.
// Токен бота берётся из переменной окружения TELEGRAM_BOT_TOKEN и никогда не уходит в браузер.
const zlib = require('zlib');
const config = require('./sticker-packs');

const TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const BASE = process.env.TELEGRAM_API_BASE || 'https://api.telegram.org';
const API = `${BASE}/bot${TOKEN}`;
const FILE_API = `${BASE}/file/bot${TOKEN}`;
const REFRESH_MS = 6 * 60 * 60 * 1000;
const CACHE_LIMIT = 150 * 1024 * 1024; // сколько байт стикеров держать в памяти

// Названия паков: из переменной STICKER_PACKS (через запятую) или из файла sticker-packs.js
function packNames() {
  const raw = process.env.STICKER_PACKS ? process.env.STICKER_PACKS.split(/[\s,]+/) : config.packs;
  const names = [];
  for (const item of raw) {
    const s = String(item || '').trim();
    if (!s) continue;
    const m = s.match(/(?:addstickers|addemoji)\/([A-Za-z0-9_]+)/);
    const name = m ? m[1] : s.replace(/^@/, '');
    if (/^[A-Za-z0-9_]{1,64}$/.test(name) && !names.includes(name)) names.push(name);
  }
  return names;
}

let packs = []; // [{ name, title, stickers: [{ id, kind, emoji, fileId, thumbId }] }]
const byKey = new Map(); // "pack/id" -> sticker
const cache = new Map(); // "pack/id[/thumb]" -> { buf, type }
let cacheBytes = 0;
const inflight = new Map();

async function tg(method, params) {
  const url = `${API}/${method}?` + new URLSearchParams(params);
  const res = await fetch(url);
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`${method}: ${data.description || res.status}`);
  return data.result;
}

async function loadPacks() {
  if (!TOKEN) { packs = []; byKey.clear(); return; }
  const next = [];
  const nextKeys = new Map();
  for (const name of packNames()) {
    try {
      const set = await tg('getStickerSet', { name });
      const stickers = set.stickers.map((s) => ({
        id: s.file_unique_id,
        kind: s.is_animated ? 'tgs' : s.is_video ? 'webm' : 'webp',
        emoji: s.emoji || '',
        fileId: s.file_id,
        thumbId: (s.thumbnail || s.thumb || {}).file_id || null
      }));
      next.push({ name: set.name, title: set.title, stickers });
      stickers.forEach((s) => nextKeys.set(`${set.name}/${s.id}`, s));
    } catch (e) {
      console.warn(`Стикерпак «${name}» не загрузился:`, e.message);
    }
  }
  packs = next;
  byKey.clear();
  nextKeys.forEach((v, k) => byKey.set(k, v));
  console.log(`Стикерпаков загружено: ${packs.length} (стикеров: ${byKey.size})`);
}

function remember(key, entry) {
  if (entry.buf.length > 5 * 1024 * 1024) return;
  cache.set(key, entry);
  cacheBytes += entry.buf.length;
  while (cacheBytes > CACHE_LIMIT && cache.size) {
    const [oldKey, old] = cache.entries().next().value;
    cache.delete(oldKey);
    cacheBytes -= old.buf.length;
  }
}

async function download(fileId) {
  const file = await tg('getFile', { file_id: fileId });
  const res = await fetch(`${FILE_API}/${file.file_path}`);
  if (!res.ok) throw new Error('download ' + res.status);
  return { buf: Buffer.from(await res.arrayBuffer()), path: file.file_path };
}

function typeFor(path, kind) {
  if (kind === 'tgs') return 'application/json';
  if (/\.webm$/i.test(path)) return 'video/webm';
  if (/\.jpe?g$/i.test(path)) return 'image/jpeg';
  if (/\.png$/i.test(path)) return 'image/png';
  return 'image/webp';
}

async function getFile(pack, id, thumb) {
  const s = byKey.get(`${pack}/${id}`);
  if (!s) return null;
  const fileId = thumb ? s.thumbId : s.fileId;
  if (!fileId) return null;
  const key = `${pack}/${id}${thumb ? '/thumb' : ''}`;
  if (cache.has(key)) return cache.get(key);
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    const { buf, path } = await download(fileId);
    let entry;
    if (!thumb && s.kind === 'tgs') {
      // .tgs — это сжатый gzip-ом Lottie JSON; распаковываем, чтобы браузер проиграл его сразу
      entry = { buf: zlib.gunzipSync(buf), type: 'application/json' };
    } else {
      entry = { buf, type: typeFor(path, thumb ? 'webp' : s.kind) };
    }
    remember(key, entry);
    return entry;
  })().finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

function mount(app) {
  // Список паков для браузера (без file_id и токена)
  app.get('/stickers', (req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.json(packs.map((p) => ({
      name: p.name,
      title: p.title,
      stickers: p.stickers.map((s) => ({ id: s.id, kind: s.kind, emoji: s.emoji, thumb: !!s.thumbId }))
    })));
  });

  app.get('/sticker/:pack/:id', async (req, res) => {
    const { pack, id } = req.params;
    if (!/^[A-Za-z0-9_]{1,64}$/.test(pack) || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return res.sendStatus(400);
    try {
      const entry = await getFile(pack, id, req.query.thumb === '1');
      if (!entry) return res.sendStatus(404);
      res.set('Content-Type', entry.type);
      res.set('Cache-Control', 'public, max-age=604800, immutable');
      res.send(entry.buf);
    } catch (e) {
      console.warn('Стикер не загрузился:', e.message);
      res.sendStatus(502);
    }
  });

  loadPacks();
  setInterval(loadPacks, REFRESH_MS).unref();
}

function has(pack, id) {
  return byKey.has(`${pack}/${id}`);
}

function kindOf(pack, id) {
  const s = byKey.get(`${pack}/${id}`);
  return s ? s.kind : null;
}

module.exports = { mount, has, kindOf };
