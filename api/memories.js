import { put, list, del } from '@vercel/blob';
import { randomUUID, randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { facesIn } from './_lib/faces.js';

// Memories are stored in Vercel Blob, one small JSON file each:
//   memories/<timestamp>-<id>.json   (text + photo links)
//   photos/<id>-<n>.jpg              (optional photos)
// Whoever shares a memory gets a private edit key (kept on their phone), so they can change it later.
// To remove a memory, delete its file in the Vercel dashboard (Storage > Blob).

const MAX_MEMORIES = 300;
const MAX_PHOTOS = 6;
const MAX_PHOTO_BYTES = 3 * 1024 * 1024;
const recent = new Map(); // best-effort per-IP rate limit

function clean(value, max) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max);
}
const hash = (s) => createHash('sha256').update(String(s)).digest('hex');

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4.4 * 1024 * 1024) throw new Error('too-large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

async function allMemoryBlobs() {
  const found = [];
  let cursor;
  do {
    const page = await list({ prefix: 'memories/', cursor, limit: 1000 });
    found.push(...page.blobs);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return found;
}

// ---------- Translation (Spanish <-> English) through Vercel AI Gateway ----------
let lastTranslateError = '';
let translateDownUntil = 0; // after a failure, wait before trying to backfill again
async function translate(text, req) {
  const token = process.env.AI_GATEWAY_API_KEY || process.env.VERCEL_OIDC_TOKEN || String((req && req.headers['x-vercel-oidc-token']) || '');
  if (!token || !text) { lastTranslateError = token ? '' : 'no credential'; return null; }
  // The team's AI Gateway may be on the free tier, which refuses some models: try each in turn and keep the first that answers.
  const order = workingModel ? [workingModel, ...MODELS.filter((m) => m !== workingModel)] : MODELS;
  const errs = [];
  for (const model of order) {
    const out = await translateWith(model, token, text);
    if (out && out.tr) { workingModel = model; lastTranslateError = ''; return out.tr; }
    errs.push(model + ': ' + (out && out.err || 'no answer'));
    if (out && out.stop) break;
  }
  lastTranslateError = errs.join(' | ').slice(0, 600);
  translateDownUntil = Date.now() + 2 * 60 * 1000;
  return null;
}

const MODELS = ['google/gemini-2.5-flash-lite', 'google/gemini-2.5-flash', 'deepseek/deepseek-v4-flash', 'alibaba/qwen3.5-flash', 'anthropic/claude-haiku-5.5'];
let workingModel = '';

async function translateWith(model, token, text) {
  try {
    const r = await fetch('https://ai-gateway.vercel.sh/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({
        model,
        max_tokens: 1500,
        temperature: 0.2,
        messages: [
          { role: 'system', content: 'You translate short memorial messages written by family and friends of Iriam, a young man who passed away. If the message is in Spanish, translate it to natural English. If it is in English or any other language, translate it to natural Latin American Spanish (Mexican usage). Keep names, nicknames and emojis as they are, keep the warmth and tone, and add nothing. Reply with JSON only, no code fences: {"from":"es|en|other","to":"en|es","text":"<translation>"}' },
          { role: 'user', content: text },
        ],
      }),
    });
    if (!r.ok) return { err: r.status + ' ' + (await r.text().catch(() => '')).slice(0, 90), stop: r.status === 401 };
    const d = await r.json();
    const raw = String(d.choices?.[0]?.message?.content || '').replace(/^```(?:json)?\s*|\s*```$/g, '');
    const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
    if (!j.text || (j.to !== 'en' && j.to !== 'es')) return { err: 'bad reply' };
    return { tr: { from: String(j.from || ''), to: j.to, text: clean(j.text, 3000), of: hash(text).slice(0, 16) } };
  } catch (e) { return { err: String(e && e.message || e).slice(0, 90) }; }
}

function publicView(m) {
  const photos = Array.isArray(m.photos) ? m.photos : (m.photo ? [m.photo] : []);
  const faces = {}; photos.forEach((u) => { if (m.faces && u in m.faces) faces[u] = m.faces[u]; });
  return { id: m.id, name: m.name, relation: m.relation, message: m.message, photos, photo: photos[0] || null, faces, tr: m.tr && m.tr.of === hash(m.message).slice(0, 16) ? { to: m.tr.to, text: m.tr.text } : null, createdAt: m.createdAt, updatedAt: m.updatedAt || m.createdAt };
}

async function readMemory(blob) {
  try {
    const r = await fetch(blob.url + '?v=' + Date.parse(blob.uploadedAt), { cache: 'no-store' });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

// Memories the family asked to take down (test posts). Removed for good the next time the wall loads.
const REMOVED_IDS = ['a1ad5f97-e3b9-40b3-8aff-19844f490c83'];

async function getMemories(req) {
  let found = await allMemoryBlobs();
  const gone = found.filter((b) => REMOVED_IDS.some((id) => b.pathname.endsWith(`-${id}.json`)));
  if (gone.length) {
    await Promise.all(gone.map(async (b) => {
      const m = await readMemory(b);
      const photos = m ? (Array.isArray(m.photos) ? m.photos : (m.photo ? [m.photo] : [])) : [];
      await del([b.url, ...photos]).catch(() => del(b.url).catch(() => {}));
    }));
    found = found.filter((b) => !gone.includes(b));
  }
  found.sort((a, b) => b.pathname.localeCompare(a.pathname));
  const blobs = found.slice(0, MAX_MEMORIES);
  const items = await Promise.all(blobs.map(readMemory));
  // Older memories without a translation get one now (a few per request), saved for next time.
  let budget = Date.now() < translateDownUntil ? 0 : 6;
  await Promise.all(items.map(async (m, i) => {
    if (!m || (m.tr && m.tr.of === hash(m.message).slice(0, 16)) || budget <= 0) return;
    budget--;
    const tr = await translate(m.message, req);
    if (!tr) return;
    m.tr = tr;
    await put(blobs[i].pathname, JSON.stringify(m), { access: 'public', contentType: 'application/json', addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60 }).catch(() => {});
  }));
  // Photos shared before faces were found at upload get theirs once, a few per request, saved for good.
  let faceBudget = 6;
  for (let i = 0; i < items.length && faceBudget > 0; i++) {
    const m = items[i];
    if (!m) continue;
    const photos = Array.isArray(m.photos) ? m.photos : (m.photo ? [m.photo] : []);
    const missing = photos.filter((u) => !(m.faces && u in m.faces));
    if (!missing.length) continue;
    m.faces = { ...(m.faces || {}) };
    for (const u of missing) {
      if (faceBudget-- <= 0) break;
      try { const r = await fetch(u); if (r.ok) m.faces[u] = facesIn(Buffer.from(await r.arrayBuffer())); } catch (e) {}
    }
    await put(blobs[i].pathname, JSON.stringify(m), { access: 'public', contentType: 'application/json', addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60 }).catch(() => {});
  }
  return items.filter(Boolean).map(publicView);
}

// New photos arrive as data URLs; photos already saved arrive as their https link.
async function savePhotos(list, id, keep, faces = {}) {
  const out = [];
  let n = 0;
  for (const p of (Array.isArray(list) ? list : []).slice(0, MAX_PHOTOS)) {
    const s = String(p || '');
    if (keep.includes(s)) { out.push(s); continue; }
    const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(s);
    if (!match) throw new Error('bad-photo');
    const bytes = Buffer.from(match[1], 'base64');
    if (bytes.length > MAX_PHOTO_BYTES) throw new Error('too-large');
    const saved = await put(`photos/${id}-${Date.now()}-${n++}.jpg`, bytes, { access: 'public', contentType: 'image/jpeg', addRandomSuffix: true });
    faces[saved.url] = facesIn(bytes); // found once, when the photo is uploaded
    out.push(saved.url);
  }
  return out;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') {
      // Vercel's CDN answers repeat visits for 20 s, so storage is read a few times a minute at most
      res.setHeader('Vercel-CDN-Cache-Control', 'max-age=20, stale-while-revalidate=600');
      const memories = await getMemories(req);
      return res.status(200).json(lastTranslateError ? { memories, translator: lastTranslateError } : { memories });
    }

    if (req.method === 'PUT') {
      const body = await readBody(req);
      const id = clean(body.id, 64);
      const key = String(body.key || '');
      const blob = (await allMemoryBlobs()).find((b) => b.pathname.endsWith(`-${id}.json`));
      const old = blob && await readMemory(blob);
      if (!old) return res.status(404).json({ error: 'That memory could not be found.' });
      const a = Buffer.from(hash(key)), b = Buffer.from(String(old.keyHash || ''));
      if (!old.keyHash || a.length !== b.length || !timingSafeEqual(a, b)) {
        return res.status(403).json({ error: 'This memory can only be changed from the phone that shared it.' });
      }
      const name = clean(body.name, 80), relation = clean(body.relation, 80), message = clean(body.message, 2000);
      if (!name || !message) return res.status(400).json({ error: 'Please add your name and your memory.' });
      const oldPhotos = Array.isArray(old.photos) ? old.photos : (old.photo ? [old.photo] : []);
      const faces = { ...(old.faces || {}) };
      const photos = await savePhotos(body.photos, id, oldPhotos, faces);
      Object.keys(faces).forEach((u) => { if (!photos.includes(u)) delete faces[u]; });
      const removed = oldPhotos.filter((u) => !photos.includes(u));
      const tr = message === old.message && old.tr ? old.tr : await translate(message, req);
      const memory = { ...old, name, relation, message, photos, photo: photos[0] || null, faces, tr, updatedAt: new Date().toISOString() };
      await put(blob.pathname, JSON.stringify(memory), { access: 'public', contentType: 'application/json', addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60 });
      if (removed.length) await del(removed).catch(() => {});
      return res.status(200).json({ memory: publicView(memory) });
    }

    if (req.method === 'DELETE') {
      const body = await readBody(req);
      const id = clean(body.id, 64);
      const blob = (await allMemoryBlobs()).find((b) => b.pathname.endsWith(`-${id}.json`));
      const old = blob && await readMemory(blob);
      if (!old) return res.status(404).json({ error: 'That memory could not be found.' });
      const admin = process.env.ADMIN_KEY || '';
      const given = String(req.headers['x-admin-key'] || '');
      const isFamily = admin && given.length === admin.length && timingSafeEqual(Buffer.from(given), Buffer.from(admin));
      const a = Buffer.from(hash(String(body.key || ''))), b = Buffer.from(String(old.keyHash || ''));
      const isOwner = old.keyHash && a.length === b.length && timingSafeEqual(a, b);
      if (!isFamily && !isOwner) return res.status(403).json({ error: 'This memory can only be deleted from the phone that shared it, or by the family.' });
      const photos = Array.isArray(old.photos) ? old.photos : (old.photo ? [old.photo] : []);
      await del([blob.url, ...photos]).catch(() => del(blob.url));
      return res.status(200).json({ ok: true });
    }

    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST, PUT, DELETE');
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
    const now = Date.now();
    const window = (recent.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
    if (window.length >= 5) {
      return res.status(429).json({ error: 'Too many memories from this connection. Please try again in a few minutes.' });
    }

    const body = await readBody(req);
    if (body.website) return res.status(200).json({ ok: true }); // honeypot field filled: likely a bot

    const name = clean(body.name, 80);
    const relation = clean(body.relation, 80);
    const message = clean(body.message, 2000);
    if (!name || !message) return res.status(400).json({ error: 'Please add your name and your memory.' });

    const id = randomUUID();
    const faces = {};
    const photos = await savePhotos(body.photos || (body.photo ? [body.photo] : []), id, [], faces);
    const key = randomBytes(24).toString('base64url');
    const createdAt = new Date(now).toISOString();
    const tr = await translate(message, req);
    const memory = { id, name, relation, message, photos, photo: photos[0] || null, faces, tr, createdAt, updatedAt: createdAt, keyHash: hash(key) };
    const stamp = String(now).padStart(15, '0');
    await put(`memories/${stamp}-${id}.json`, JSON.stringify(memory), {
      access: 'public', contentType: 'application/json', addRandomSuffix: false, cacheControlMaxAge: 60,
    });

    window.push(now);
    recent.set(ip, window);
    return res.status(201).json({ memory: publicView(memory), key });
  } catch (err) {
    console.error(err);
    if (err && err.message === 'too-large') return res.status(413).json({ error: 'Those photos are too large. Try fewer photos.' });
    if (err && err.message === 'bad-photo') return res.status(400).json({ error: 'A photo could not be read. Please try another.' });
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
}
