import { put, list, del } from '@vercel/blob';
import { timingSafeEqual } from 'node:crypto';

// Family photos for the slideshow and gallery, stored in Vercel Blob as
//   site/<slot>--<random>.jpg
// GET  -> { slots: { "<slot>": "<url>" } }   (newest upload per slot wins)
// POST -> { slot, photo: "data:image/jpeg;base64,..." }  needs header x-admin-key
// DELETE -> { slot }  needs header x-admin-key

const SLOT = /^(s[1-4]-(bg|[1-4])|g[1-6]|mp)$/;
const MAX_BYTES = 4 * 1024 * 1024;

function authorized(req) {
  const expected = process.env.ADMIN_KEY || '';
  const given = String(req.headers['x-admin-key'] || '');
  if (!expected || given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 6 * 1024 * 1024) throw new Error('too-large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

async function allSlotBlobs() {
  const found = [];
  let cursor;
  do {
    const page = await list({ prefix: 'site/', cursor, limit: 1000 });
    found.push(...page.blobs);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return found;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') {
      res.setHeader('Vercel-CDN-Cache-Control', 'max-age=120, stale-while-revalidate=86400');
      const blobs = await allSlotBlobs();
      const newest = {};
      for (const b of blobs) {
        const slot = b.pathname.slice(5).split('--')[0];
        if (!SLOT.test(slot)) continue;
        if (!newest[slot] || new Date(b.uploadedAt) > new Date(newest[slot].uploadedAt)) newest[slot] = b;
      }
      const slots = {};
      for (const k in newest) slots[k] = newest[k].url;
      return res.status(200).json({ slots });
    }

    if (req.method === 'POST' || req.method === 'DELETE') {
      if (!authorized(req)) return res.status(401).json({ error: 'That key is not right.' });
      const body = await readBody(req);
      const slot = String(body.slot || '');
      if (!SLOT.test(slot)) return res.status(400).json({ error: 'Unknown photo spot.' });

      const old = (await allSlotBlobs()).filter((b) => b.pathname.startsWith('site/' + slot + '--'));

      if (req.method === 'DELETE') {
        if (old.length) await del(old.map((b) => b.url));
        return res.status(200).json({ ok: true });
      }

      const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(body.photo || ''));
      if (!match) return res.status(400).json({ error: 'That photo could not be read.' });
      const bytes = Buffer.from(match[1], 'base64');
      if (bytes.length > MAX_BYTES) return res.status(400).json({ error: 'That photo is too large.' });
      const saved = await put(`site/${slot}--.jpg`, bytes, { access: 'public', contentType: 'image/jpeg', addRandomSuffix: true });
      if (old.length) await del(old.map((b) => b.url));
      return res.status(201).json({ slot, url: saved.url });
    }

    res.setHeader('Allow', 'GET, POST, DELETE');
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
}
