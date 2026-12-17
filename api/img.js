// Same-site copy of a shared photo, so the page can look at its pixels and keep faces in frame when cropping.
// Only photos stored in this site's Vercel Blob are served.
export default async function handler(req, res) {
  try {
    const u = new URL(String(req.query.u || ''));
    if (u.protocol !== 'https:' || !u.hostname.endsWith('.public.blob.vercel-storage.com')) return res.status(400).end();
    const r = await fetch(u.toString());
    if (!r.ok) return res.status(r.status).end();
    res.setHeader('Content-Type', r.headers.get('content-type') || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=31536000, immutable');
    return res.status(200).send(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    return res.status(400).end();
  }
}
