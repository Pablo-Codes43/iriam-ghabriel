import { put, list, del } from '@vercel/blob';
import { timingSafeEqual } from 'node:crypto';

// The memorial's instrumental playlist, kept in Vercel Blob as site-music/tracks.json
// GET  -> { tracks: [ "<youtube video id>", ... ] }
// POST -> { links: [ "<youtube url>", ... ] }  needs header x-admin-key

function authorized(req) {
  const expected = process.env.ADMIN_KEY || '';
  const given = String(req.headers['x-admin-key'] || '');
  if (!expected || given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

function videoId(link) {
  const s = String(link || '').trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  try {
    const u = new URL(s);
    const host = u.hostname.replace(/^www\.|^m\.|^music\./, '');
    if (host === 'youtu.be') return u.pathname.slice(1, 12);
    if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      if (u.searchParams.get('v')) return u.searchParams.get('v').slice(0, 11);
      const m = u.pathname.match(/^\/(?:embed|shorts|live|v)\/([A-Za-z0-9_-]{11})/);
      if (m) return m[1];
    }
  } catch {}
  return null;
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') {
      res.setHeader('Vercel-CDN-Cache-Control', 'max-age=300, stale-while-revalidate=86400');
      const { blobs } = await list({ prefix: 'site-music/' });
      const newest = blobs.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt))[0];
      if (!newest) return res.status(200).json({ tracks: [] });
      const r = await fetch(newest.url);
      const data = r.ok ? await r.json() : { tracks: [] };
      return res.status(200).json({ tracks: Array.isArray(data.tracks) ? data.tracks : [] });
    }
    if (req.method === 'POST') {
      if (!authorized(req)) return res.status(401).json({ error: 'That key is not right.' });
      const body = await readBody(req);
      const links = Array.isArray(body.links) ? body.links.slice(0, 100) : [];
      const tracks = [];
      const bad = [];
      for (const l of links) {
        if (!String(l).trim()) continue;
        const id = videoId(l);
        if (id && /^[A-Za-z0-9_-]{11}$/.test(id)) { if (!tracks.includes(id)) tracks.push(id); } else bad.push(String(l).slice(0, 200));
      }
      const { blobs } = await list({ prefix: 'site-music/' });
      await put('site-music/tracks.json', JSON.stringify({ tracks }), { access: 'public', contentType: 'application/json', addRandomSuffix: true });
      if (blobs.length) await del(blobs.map((b) => b.url));
      return res.status(200).json({ tracks, bad });
    }
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
}
