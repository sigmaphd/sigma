import crypto from 'node:crypto';

const SESSION_SECRET = String(process.env.SESSION_SECRET || process.env.JWT_SECRET || '').trim();
const DEFAULT_TENANT_ID = '101';

if (!SESSION_SECRET || SESSION_SECRET.length < 16) {
  console.warn('[ADMIN-PROXY SECURITY]: SESSION_SECRET / JWT_SECRET is missing or weak.');
}

function getSecretKey() {
  return SESSION_SECRET || 'dev-only-change-me-in-prod';
}

/**
 * Resolve Supabase URL & Secret Key dynamically by tenant_id (e.g., 101 -> SB_101_URL / SB_101_SEC)
 * Falls back to master/default env vars if tenant-specific keys are not present.
 */
function getTenantDbConfig(tenantId = DEFAULT_TENANT_ID) {
  const id = String(tenantId || DEFAULT_TENANT_ID).replace(/\D/g, '').slice(0, 10) || DEFAULT_TENANT_ID;
  const url = process.env[`SB_${id}_URL`] || process.env.SB_101_URL || process.env.SUPABASE_URL;
  const serviceKey =
    process.env[`SB_${id}_SEC`] ||
    process.env.SB_101_SEC ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY;

  if (!url || !serviceKey) {
    throw new Error(`Missing Supabase env vars for tenant ${id} (SB_${id}_URL / SB_${id}_SEC)`);
  }
  return { url, serviceKey, id };
}

function json(res, status, body) {
  res.status(status).setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

function sha256(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function signToken(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', getSecretKey()).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  if (!data || !sig) return null;
  const expected = crypto.createHmac('sha256', getSecretKey()).update(data).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!parsed.exp || Date.now() > Number(parsed.exp)) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function sbFetch(path, { tenantId = DEFAULT_TENANT_ID, method = 'GET', body = null, prefer = 'return=representation' } = {}) {
  const { url, serviceKey } = getTenantDbConfig(tenantId);
  const res = await fetch(`${url}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
      Prefer: prefer
    },
    body: body ? JSON.stringify(body) : null
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
  if (!res.ok) {
    throw new Error(typeof data === 'object' && data?.message ? data.message : `Supabase HTTP ${res.status}`);
  }
  return data;
}

function buildSlotPaths(tenantId, row = {}) {
  const tid = String(tenantId || DEFAULT_TENANT_ID).replace(/\D/g, '') || DEFAULT_TENANT_ID;
  return {
    html: row.html_repo_path || `tenants/${tid}/${tid}.html`,
    script_js: row.js_repo_path || `tenants/${tid}/${tid}.script.js`,
    proxy_config: row.proxy_repo_path || `tenants/${tid}/${tid}.proxy_config.json`
  };
}

async function fetchGitHubFileMeta(repoPath, branch = 'main') {
  const owner = process.env.GITHUB_OWNER;
  const repo = process.env.GITHUB_REPO;
  const token = process.env.GITHUB_TOKEN;
  if (!owner || !repo || !token) {
    return { checked: false, exists: false, reason: 'GITHUB_ENV_MISSING', repoPath };
  }

  const encodedPath = repoPath.split('/').map(encodeURIComponent).join('/');
  const url = `https://api.github.com/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;

  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    }
  });

  if (res.status === 404) {
    return { checked: true, exists: false, sha: null, contentSha256: null, repoPath };
  }
  if (!res.ok) {
    return { checked: false, exists: false, reason: `GITHUB_HTTP_${res.status}`, repoPath };
  }

  const jsonData = await res.json();
  const contentBuf = jsonData.content
    ? Buffer.from(String(jsonData.content).replace(/\n/g, ''), 'base64')
    : null;

  return {
    checked: true,
    exists: true,
    sha: jsonData.sha || null,
    contentSha256: contentBuf ? sha256(contentBuf) : null,
    repoPath
  };
}

async function verifyAndSyncFollowupRow({ tenantId, followupCode, branch = 'main' }) {
  const tid = String(tenantId || DEFAULT_TENANT_ID).replace(/\D/g, '') || DEFAULT_TENANT_ID;
  const rows = await sbFetch(
    `tenant_inject_followup_sheet?tenant_id=eq.${encodeURIComponent(tid)}&followup_code=eq.${encodeURIComponent(followupCode)}&limit=1`,
    { tenantId: tid }
  );
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) return null;

  const paths = buildSlotPaths(tid, row);
  const [htmlMeta, jsMeta, proxyMeta] = await Promise.all([
    fetchGitHubFileMeta(paths.html, branch),
    fetchGitHubFileMeta(paths.script_js, branch),
    fetchGitHubFileMeta(paths.proxy_config, branch)
  ]);

  const htmlDbHash = row.html_content ? sha256(row.html_content) : '';
  const jsDbHash = row.js_content ? sha256(row.js_content) : '';
  const proxyObj = row.proxy_config && typeof row.proxy_config === 'object' ? row.proxy_config : {};
  const proxyDbHash = Object.keys(proxyObj).length > 0 ? sha256(JSON.stringify(proxyObj)) : '';

  const htmlOk = htmlMeta.checked
    ? Boolean(htmlMeta.exists && (!htmlDbHash || htmlMeta.contentSha256 === htmlDbHash))
    : Boolean(htmlDbHash);

  const jsOk = jsMeta.checked
    ? Boolean(jsMeta.exists && (!jsDbHash || jsMeta.contentSha256 === jsDbHash))
    : Boolean(jsDbHash);

  const proxyOk = proxyMeta.checked
    ? Boolean(proxyMeta.exists && (!proxyDbHash || proxyMeta.contentSha256 === proxyDbHash))
    : Boolean(proxyDbHash);

  const signalStatus = htmlOk && jsOk && proxyOk ? 'GREEN' : 'RED';
  const nowIso = new Date().toISOString();

  const updatedRows = await sbFetch(`tenant_inject_followup_sheet?id=eq.${row.id}`, {
    tenantId: tid,
    method: 'PATCH',
    body: {
      html_injected: htmlOk,
      js_injected: jsOk,
      proxy_injected: proxyOk,
      html_sha256: htmlMeta.contentSha256 || htmlDbHash || null,
      js_sha256: jsMeta.contentSha256 || jsDbHash || null,
      proxy_sha256: proxyMeta.contentSha256 || proxyDbHash || null,
      repo_branch: branch,
      repo_commit_sha: htmlMeta.sha || jsMeta.sha || proxyMeta.sha || null,
      repo_verified_at: nowIso,
      signal_status: signalStatus,
      updated_at: nowIso
    }
  });

  return {
    row: Array.isArray(updatedRows) ? updatedRows[0] : row,
    repoCheck: {
      html: { path: paths.html, ...htmlMeta, matched: htmlOk },
      script_js: { path: paths.script_js, ...jsMeta, matched: jsOk },
      proxy_config: { path: paths.proxy_config, ...proxyMeta, matched: proxyOk }
    }
  };
}

async function sendCredentialsMail({ recipient_email, user_name, password, require_otp, reason }) {
  const apiKey = process.env.SIGMAPHD_MAIL_API_KEY || process.env.BREVO_API;
  const senderEmail = process.env.SIGMAPHD_MAIL_FROM;
  const senderName = process.env.SIGMAPHD_MAIL_SENDER_NAME || 'Sigma PhD';

  if (!apiKey || !senderEmail) {
    throw new Error('Mail API key (SIGMAPHD_MAIL_API_KEY / BREVO_API) or SIGMAPHD_MAIL_FROM is not configured');
  }

  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'api-key': apiKey
    },
    body: JSON.stringify({
      sender: { name: senderName, email: senderEmail },
      to: [{ email: recipient_email, name: user_name || recipient_email }],
      subject: `Sigma PhD — Credentials (${reason || 'update'})`,
      htmlContent: `
        <div style="font-family:Inter,Arial,sans-serif;line-height:1.6;color:#0f172a">
          <h2>Sigma PhD Control Boot Credentials</h2>
          <p><strong>User / Email:</strong> ${recipient_email}</p>
          <p><strong>Password:</strong> <code style="background:#f1f5f9;padding:2px 6px;border-radius:4px">${password}</code></p>
          <p><strong>Require OTP:</strong> ${require_otp ? 'Yes' : 'No'}</p>
        </div>
      `
    })
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.message || `Brevo HTTP ${res.status}`);
  }
  return data?.messageId || 'brevo_sent';
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return json(res, 405, { error: 'Method not allowed' });
  }

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const action = body.action;
  const tenantId =
    body.tenant_id ||
    body.tenant?.tenant_id ||
    (body.composite_tenant_id ? String(body.composite_tenant_id).split(':')[0] : DEFAULT_TENANT_ID);

  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  const session = verifyToken(token);

  try {
    if (action === 'login') {
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!email || !password) return json(res, 400, { error: 'Email and password are required' });

      const rows = await sbFetch(
        `admin_security_settings?admin_email=eq.${encodeURIComponent(email)}&limit=1`,
        { tenantId }
      );
      const admin = Array.isArray(rows) ? rows[0] : null;
      if (!admin) return json(res, 401, { error: 'Invalid credentials' });

      const hash = sha256(password);
      const valid = admin.password_hash === hash || admin.password_hash === password;
      if (!valid) return json(res, 401, { error: 'Invalid credentials' });

      if (admin.require_otp) {
        const otp = String(crypto.randomInt(100000, 999999));
        await sbFetch('auth_otp_challenges', {
          tenantId,
          method: 'POST',
          body: {
            target_email: email,
            purpose: 'login',
            otp_hash: sha256(otp),
            expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString()
          }
        });
        return json(res, 200, { ok: true, success: true, require_otp: true, otp_preview: otp });
      }

      const session_token = signToken({ email, tenantId, exp: Date.now() + 24 * 60 * 60 * 1000 });
      return json(res, 200, { ok: true, success: true, authenticated: true, require_otp: false, session_token });
    }

    if (action === 'verify_otp') {
      const email = String(body.email || '').trim().toLowerCase();
      const otp = String(body.otp || '').trim();
      const rows = await sbFetch(
        `auth_otp_challenges?target_email=eq.${encodeURIComponent(email)}&purpose=eq.login&consumed_at=is.null&order=created_at.desc&limit=1`,
        { tenantId }
      );
      const challenge = Array.isArray(rows) ? rows[0] : null;
      if (!challenge || new Date(challenge.expires_at) < new Date() || challenge.otp_hash !== sha256(otp)) {
        return json(res, 401, { error: 'Invalid or expired OTP' });
      }
      await sbFetch(`auth_otp_challenges?id=eq.${challenge.id}`, {
        tenantId,
        method: 'PATCH',
        body: { consumed_at: new Date().toISOString() }
      });
      const session_token = signToken({ email, tenantId, exp: Date.now() + 24 * 60 * 60 * 1000 });
      return json(res, 200, { ok: true, success: true, authenticated: true, session_token });
    }

    if (action === 'request_reset_otp') {
      const email = String(body.email || '').trim().toLowerCase();
      const otp = String(crypto.randomInt(100000, 999999));
      await sbFetch('auth_otp_challenges', {
        tenantId,
        method: 'POST',
        body: {
          target_email: email,
          purpose: 'password_reset',
          otp_hash: sha256(otp),
          expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString()
        }
      });
      return json(res, 200, { ok: true, success: true, otp_preview: otp });
    }

    if (action === 'confirm_reset_password') {
      const email = String(body.email || '').trim().toLowerCase();
      const otp = String(body.otp || '').trim();
      const newPassword = String(body.new_password || '');
      const rows = await sbFetch(
        `auth_otp_challenges?target_email=eq.${encodeURIComponent(email)}&purpose=eq.password_reset&consumed_at=is.null&order=created_at.desc&limit=1`,
        { tenantId }
      );
      const challenge = Array.isArray(rows) ? rows[0] : null;
      if (!challenge || new Date(challenge.expires_at) < new Date() || challenge.otp_hash !== sha256(otp)) {
        return json(res, 401, { error: 'Invalid or expired reset OTP' });
      }
      await sbFetch(`auth_otp_challenges?id=eq.${challenge.id}`, {
        tenantId,
        method: 'PATCH',
        body: { consumed_at: new Date().toISOString() }
      });
      await sbFetch(`admin_security_settings?admin_email=eq.${encodeURIComponent(email)}`, {
        tenantId,
        method: 'PATCH',
        body: { password_hash: sha256(newPassword), password_updated_at: new Date().toISOString() }
      });
      return json(res, 200, { ok: true, success: true });
    }

    if (action === 'send_credentials') {
      const recipient = String(body.recipient_email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const userName = String(body.user_name || recipient);
      const requireOtp = Boolean(body.require_otp);
      const compositeTenantId = body.composite_tenant_id || null;
      const reason = body.reason || 'credentials';

      try {
        const messageId = await sendCredentialsMail({
          recipient_email: recipient,
          user_name: userName,
          password,
          require_otp: requireOtp,
          reason
        });
        await sbFetch('credential_email_logs', {
          tenantId,
          method: 'POST',
          body: {
            composite_tenant_id: compositeTenantId,
            recipient_email: recipient,
            user_name: userName,
            require_otp: requireOtp,
            delivery_status: 'sent',
            provider_message_id: messageId,
            sent_at: new Date().toISOString()
          }
        });
        return json(res, 200, { ok: true, success: true, message_id: messageId });
      } catch (err) {
        await sbFetch('credential_email_logs', {
          tenantId,
          method: 'POST',
          body: {
            composite_tenant_id: compositeTenantId,
            recipient_email: recipient,
            user_name: userName,
            require_otp: requireOtp,
            delivery_status: 'failed',
            error_message: err.message
          }
        }).catch(() => {});
        return json(res, 502, { ok: false, success: false, error: err.message });
      }
    }

    // Protected actions below require valid session token
    if (!session) {
      return json(res, 401, { error: 'Unauthorized' });
    }

    if (action === 'update_security') {
      const targetEmail = String(body.email || session.email).trim().toLowerCase();
      await sbFetch(`admin_security_settings?admin_email=eq.${encodeURIComponent(targetEmail)}`, {
        tenantId,
        method: 'PATCH',
        body: { require_otp: Boolean(body.require_otp) }
      });
      return json(res, 200, { ok: true, success: true });
    }

    if (action === 'list_tenants') {
      const [tenantRows, bundleRows] = await Promise.all([
        sbFetch('tenants?order=tenant_id.asc', { tenantId }),
        sbFetch('tenant_code_bundles', { tenantId })
      ]);
      const bundleMap = new Map((bundleRows || []).map((b) => [b.composite_tenant_id, b]));
      const merged = (tenantRows || []).map((t) => {
        const b = bundleMap.get(t.composite_tenant_id) || {};
        return {
          ...t,
          version: b.version || 1,
          html_files: b.html_files || {},
          script_js: b.script_js || '',
          proxy_config: b.proxy_config || {}
        };
      });
      return json(res, 200, { ok: true, success: true, tenants: merged });
    }

    if (action === 'upsert_tenant') {
      const t = body.tenant || {};
      await sbFetch('tenants?on_conflict=composite_tenant_id', {
        tenantId,
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=representation',
        body: {
          tenant_id: t.tenant_id,
          composite_tenant_id: t.composite_tenant_id,
          composite_user_id: t.composite_user_id || null,
          company_name: t.company_name,
          user_name: t.user_name,
          buyer_email: t.buyer_email,
          mobile: t.mobile || null,
          coupon_code: t.coupon_code || null,
          service_status: t.service_status || 'active'
        }
      });
      await sbFetch('tenant_code_bundles?on_conflict=composite_tenant_id', {
        tenantId,
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=representation',
        body: {
          composite_tenant_id: t.composite_tenant_id,
          html_files: t.html_files || {},
          script_js: t.script_js || '',
          proxy_config: t.proxy_config || {},
          version: t.version || 1,
          updated_by: session.email
        }
      });
      return json(res, 200, { ok: true, success: true });
    }

    if (action === 'toggle_tenant_status') {
      await sbFetch(`tenants?composite_tenant_id=eq.${encodeURIComponent(body.composite_tenant_id)}`, {
        tenantId,
        method: 'PATCH',
        body: { service_status: body.service_status }
      });
      return json(res, 200, { ok: true, success: true });
    }

    if (action === 'list_followup_dropdown') {
      const rows = await sbFetch(
        `tenant_inject_followup_sheet?tenant_id=eq.${encodeURIComponent(String(tenantId))}&order=followup_code.asc`,
        { tenantId }
      );
      return json(res, 200, { ok: true, success: true, tenant_id: String(tenantId), items: rows || [] });
    }

    if (action === 'verify_repo_slots') {
      const branch = String(body.branch || process.env.GITHUB_BRANCH || 'main');
      const requestedCodes = Array.isArray(body.followup_codes) && body.followup_codes.length
        ? body.followup_codes
        : (body.followup_code ? [body.followup_code] : []);

      let codes = requestedCodes;
      if (!codes.length) {
        const allRows = await sbFetch(
          `tenant_inject_followup_sheet?tenant_id=eq.${encodeURIComponent(String(tenantId))}&select=followup_code`,
          { tenantId }
        );
        codes = (allRows || []).map((r) => r.followup_code);
      }

      const results = [];
      for (const code of codes) {
        const verified = await verifyAndSyncFollowupRow({ tenantId, followupCode: code, branch });
        if (verified) results.push(verified);
      }
      return json(res, 200, { ok: true, success: true, tenant_id: String(tenantId), results });
    }

    if (action === 'inject_bundle') {
      const compTenantId = String(body.composite_tenant_id || '').trim();
      const slotType = String(body.slot_type || '').trim();
      const slotKey = String(body.slot_key || '').trim();
      const followupCode = String(body.followup_code || '').trim();
      const modalId = String(body.modal_id || '').trim();
      const versionAfter = Number(body.version_after || 1);

      if (!compTenantId) {
        return json(res, 400, { error: 'composite_tenant_id is required' });
      }
      if (!['html', 'script_js', 'proxy_config'].includes(slotType)) {
        return json(res, 400, { error: 'Invalid slot_type. Use html, script_js, or proxy_config' });
      }

      const targetTenantId = compTenantId.split(':')[0] || tenantId;

      const existing = await sbFetch(
        `tenant_code_bundles?composite_tenant_id=eq.${encodeURIComponent(compTenantId)}&select=composite_tenant_id,html_files,version`,
        { tenantId: targetTenantId }
      );

      if (!Array.isArray(existing) || existing.length === 0) {
        await sbFetch('tenant_code_bundles', {
          tenantId: targetTenantId,
          method: 'POST',
          body: {
            composite_tenant_id: compTenantId,
            html_files: {},
            script_js: '',
            proxy_config: {},
            version: 1,
            updated_by: session.email
          }
        });
      }

      const patch = {
        version: versionAfter,
        updated_by: session.email
      };

      let normalizedProxyObj = null;
      let rawHtmlVal = '';
      let rawJsVal = '';

      if (slotType === 'html') {
        const currentHtml =
          existing?.[0]?.html_files && typeof existing[0].html_files === 'object'
            ? existing[0].html_files
            : {};
        const incomingHtml =
          body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
            ? body.payload
            : { [slotKey || `${targetTenantId}.html`]: String(body.payload ?? '') };
        patch.html_files = { ...currentHtml, ...incomingHtml };
        rawHtmlVal = String(incomingHtml[slotKey || `${targetTenantId}.html`] ?? '');
      }

      if (slotType === 'script_js') {
        rawJsVal = typeof body.payload === 'string' ? body.payload : JSON.stringify(body.payload ?? '');
        patch.script_js = rawJsVal;
      }

      if (slotType === 'proxy_config') {
        if (body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)) {
          normalizedProxyObj = body.payload;
        } else {
          try {
            normalizedProxyObj = JSON.parse(String(body.payload || '{}'));
          } catch {
            return json(res, 400, { error: 'proxy_config payload must be valid JSON object' });
          }
        }
        patch.proxy_config = normalizedProxyObj;
      }

      await sbFetch(`tenant_code_bundles?composite_tenant_id=eq.${encodeURIComponent(compTenantId)}`, {
        tenantId: targetTenantId,
        method: 'PATCH',
        body: patch
      });

      await sbFetch('tenant_injection_logs', {
        tenantId: targetTenantId,
        method: 'POST',
        body: {
          composite_tenant_id: compTenantId,
          slot_type: slotType,
          slot_key: slotKey || slotType,
          payload_preview: JSON.stringify(body.payload ?? '').slice(0, 400),
          injected_by: session.email,
          version_after: versionAfter
        }
      });

      let followupVerification = null;
      if (followupCode || modalId) {
        const filterQuery = followupCode
          ? `tenant_id=eq.${encodeURIComponent(targetTenantId)}&followup_code=eq.${encodeURIComponent(followupCode)}`
          : `tenant_id=eq.${encodeURIComponent(targetTenantId)}&modal_id=eq.${encodeURIComponent(modalId)}`;
        const matchedRows = await sbFetch(`tenant_inject_followup_sheet?${filterQuery}&limit=1`, {
          tenantId: targetTenantId
        });
        const targetRow = Array.isArray(matchedRows) ? matchedRows[0] : null;
        if (targetRow) {
          const slotPatch = { updated_at: new Date().toISOString() };
          if (slotType === 'html') {
            slotPatch.html_content = rawHtmlVal;
            slotPatch.html_sha256 = sha256(rawHtmlVal);
          } else if (slotType === 'script_js') {
            slotPatch.js_content = rawJsVal;
            slotPatch.js_sha256 = sha256(rawJsVal);
          } else if (slotType === 'proxy_config') {
            slotPatch.proxy_config = normalizedProxyObj || {};
            slotPatch.proxy_sha256 = sha256(JSON.stringify(normalizedProxyObj || {}));
          }
          await sbFetch(`tenant_inject_followup_sheet?id=eq.${targetRow.id}`, {
            tenantId: targetTenantId,
            method: 'PATCH',
            body: slotPatch
          });
          followupVerification = await verifyAndSyncFollowupRow({
            tenantId: targetTenantId,
            followupCode: targetRow.followup_code,
            branch: String(body.branch || process.env.GITHUB_BRANCH || 'main')
          });
        }
      }

      return json(res, 200, {
        ok: true,
        success: true,
        composite_tenant_id: compTenantId,
        slot_type: slotType,
        version: versionAfter,
        followup: followupVerification
      });
    }

    return json(res, 400, { error: `Unknown action: ${action}` });
  } catch (err) {
    return json(res, 500, { error: err.message || 'Internal server error' });
  }
}