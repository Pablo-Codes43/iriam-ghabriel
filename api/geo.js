// Tells the page which country the visitor is in (Vercel adds this header), so it can open in Spanish in Mexico.
export default function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.status(200).json({ country: String(req.headers['x-vercel-ip-country'] || '').slice(0, 2).toUpperCase() });
}
