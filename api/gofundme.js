// Reads the current totals from Iriam's GoFundMe page, so the memorial can show a live counter.
const URL_ = 'https://www.gofundme.com/f/iriams-cremation-and-memorial-fund';
let cache = null, cachedAt = 0;

function money(html, key) {
  const m = html.match(new RegExp('"' + key + '":\\{[^}]*?"amount":(\\d+(?:\\.\\d+)?)'));
  return m ? Number(m[1]) : null;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 's-maxage=120, stale-while-revalidate=600');
  if (cache && Date.now() - cachedAt < 120000) return res.status(200).json(cache);
  try {
    const r = await fetch(URL_, { headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36', 'Accept-Language': 'en-US,en' } });
    if (!r.ok) throw new Error('status ' + r.status);
    const html = await r.text();
    const raised = money(html, 'currentAmount');
    const goal = money(html, 'goalAmount');
    const c = html.match(/"donationCount":(\d+)/);
    if (raised == null || !goal) throw new Error('totals not found');
    cache = { ok: true, raised, goal, count: c ? Number(c[1]) : null, url: URL_ };
    cachedAt = Date.now();
    return res.status(200).json(cache);
  } catch (e) {
    return res.status(200).json({ ok: false, url: URL_, error: String(e.message || e) });
  }
}
