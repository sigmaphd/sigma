function json(res, status, body) {
  res.status(status).setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

function getDbConfig() {
  const url = process.env.SB_101_URL || process.env.SUPABASE_URL;
  const key = process.env.SB_101_SEC || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Missing SB_101_URL or SB_101_SEC');
  return { url, key };
}

export default async function handler(req, res) {
  try {
    const { url, key } = getDbConfig();
    const compositeId = String(req.query?.composite_company_id || '101:cmp_alpha');

    if (req.method === 'GET') {
      const r = await fetch(
        `${url}/rest/v1/tenant_101_submissions?composite_company_id=eq.${encodeURIComponent(compositeId)}&order=created_at.desc&limit=1`,
        { headers: { apikey: key, Authorization: `Bearer ${key}` } }
      );
      const rows = await r.json();
      if (!r.ok) return json(res, r.status, { ok: false, error: rows?.message || 'Fetch failed' });
      return json(res, 200, { ok: true, latest: rows?.[0] || null });
    }

    if (req.method === 'POST') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      const row = {
        composite_company_id: String(body.composite_company_id || compositeId),
        full_name: String(body.full_name || '').trim(),
        phone: String(body.phone || '').trim(),
        course_code: String(body.course_code || '').trim()
      };
      if (!row.full_name || !row.phone || !row.course_code) {
        return json(res, 400, { ok: false, error: 'All 3 fields are required' });
      }

      const r = await fetch(`${url}/rest/v1/tenant_101_submissions`, {
        method: 'POST',
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          Prefer: 'return=representation'
        },
        body: JSON.stringify(row)
      });
      const inserted = await r.json();
      if (!r.ok) return json(res, r.status, { ok: false, error: inserted?.message || 'Insert failed' });
      return json(res, 200, { ok: true, record: Array.isArray(inserted) ? inserted[0] : inserted });
    }

    return json(res, 405, { ok: false, error: 'Method not allowed' });
  } catch (err) {
    return json(res, 500, { ok: false, error: err.message });
  }
}
