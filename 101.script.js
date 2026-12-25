(() => {
  const COMPOSITE_ID = '101:cmp_alpha';
  const PROXY_URL = '/api/tenant-101-proxy';

  function renderOutput101(record) {
    const out = document.getElementById('output101');
    if (!out) return;
    out.textContent = JSON.stringify({
      composite_company_id: COMPOSITE_ID,
      full_name: record.full_name,
      phone: record.phone,
      course_code: record.course_code,
      saved_at: record.created_at || new Date().toISOString()
    }, null, 2);
  }

  async function loadLatest101() {
    const statusEl = document.getElementById('status101');
    try {
      const res = await fetch(`${PROXY_URL}?composite_company_id=${encodeURIComponent(COMPOSITE_ID)}`);
      const data = await res.json();
      if (res.ok && data?.latest) {
        renderOutput101(data.latest);
        if (statusEl) statusEl.textContent = 'Loaded from proxy';
      }
    } catch (_) {
      if (statusEl) statusEl.textContent = 'Ready (offline fallback)';
    }
  }

  document.addEventListener('submit', async (e) => {
    const form = e.target;
    if (!form || form.id !== 'demoForm101') return;
    e.preventDefault();

    const payload = {
      composite_company_id: COMPOSITE_ID,
      full_name: document.getElementById('f101_name')?.value.trim() || '',
      phone: document.getElementById('f101_phone')?.value.trim() || '',
      course_code: document.getElementById('f101_course')?.value.trim() || ''
    };

    const statusEl = document.getElementById('status101');
    if (statusEl) statusEl.textContent = 'Saving...';

    try {
      const res = await fetch(PROXY_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Submit failed');

      renderOutput101(data.record || payload);
      if (statusEl) statusEl.textContent = 'Saved & rendered';
      form.reset();
    } catch (err) {
      renderOutput101(payload);
      if (statusEl) statusEl.textContent = `Local preview: ${err.message}`;
    }
  });

  loadLatest101();
})();
