import crypto from 'node:crypto';

const SESSION_SECRET = process.env.SESSION_SECRET || process.env.JWT_SECRET || 'change-me-in-prod';

/**
 * Resolve Supabase URL & Secret Key dynamically by company_id (e.g., 101 -> SB_101_URL / SB_101_SEC)
 * Falls back to master/default env vars if company-specific keys are not present.
 */
function getTenantDbConfig(companyId = '101') {
  const id = String(companyId || '101').replace(/\D/g, '') || '101';
  const url = process.env[`SB_${id}_URL`] || process.env.SB_101_URL || process.env.SUPABASE_URL;
  const serviceKey =
    process.env[`SB_${id}_SEC`] ||
    process.env.SB_101_SEC ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY;

  if (!url || !serviceKey) {
    throw new Error(`Missing Supabase env vars for company ${id} (SB_${id}_URL / SB_${id}_SEC)`);
  }
  return { url, serviceKey, id };
}

function json(res, status, body) {
  res.status(status).setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

function sha256(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex');
}

function signToken(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyToken(token) {
  if (!token || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    return null;
  }
  const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
  if (!parsed.exp || Date.now() > parsed.exp) return null;
  return parsed;
}

async function sbFetch(path, { companyId = '101', method = 'GET', body = null, prefer = 'return=representation' } = {}) {
  const { url, serviceKey } = getTenantDbConfig(companyId);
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
  // Default to company 101 (SB_101_URL / SB_101_SEC) unless another company_id is specified
  const companyId =
    body.company_id ||
    body.tenant?.company_id ||
    (body.composite_company_id ? String(body.composite_company_id).split(':')[0] : '101');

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
        { companyId }
      );
      const admin = Array.isArray(rows) ? rows[0] : null;
      if (!admin) return json(res, 401, { error: 'Invalid credentials' });

      const hash = sha256(password);
      const valid = admin.password_hash === hash || admin.password_hash === password;
      if (!valid) return json(res, 401, { error: 'Invalid credentials' });

      if (admin.require_otp) {
        const otp = String(crypto.randomInt(100000, 999999));
        await sbFetch('auth_otp_challenges', {
          companyId,
          method: 'POST',
          body: {
            target_email: email,
            purpose: 'login',
            otp_hash: sha256(otp),
            expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString()
          }
        });
        return json(res, 200, { ok: true, require_otp: true, otp_preview: otp });
      }

      const session_token = signToken({ email, companyId, exp: Date.now() + 24 * 60 * 60 * 1000 });
      return json(res, 200, { ok: true, authenticated: true, require_otp: false, session_token });
    }

    if (action === 'verify_otp') {
      const email = String(body.email || '').trim().toLowerCase();
      const otp = String(body.otp || '').trim();
      const rows = await sbFetch(
        `auth_otp_challenges?target_email=eq.${encodeURIComponent(email)}&purpose=eq.login&consumed_at=is.null&order=created_at.desc&limit=1`,
        { companyId }
      );
      const challenge = Array.isArray(rows) ? rows[0] : null;
      if (!challenge || new Date(challenge.expires_at) < new Date() || challenge.otp_hash !== sha256(otp)) {
        return json(res, 401, { error: 'Invalid or expired OTP' });
      }
      await sbFetch(`auth_otp_challenges?id=eq.${challenge.id}`, {
        companyId,
        method: 'PATCH',
        body: { consumed_at: new Date().toISOString() }
      });
      const session_token = signToken({ email, companyId, exp: Date.now() + 24 * 60 * 60 * 1000 });
      return json(res, 200, { ok: true, authenticated: true, session_token });
    }

    if (action === 'request_reset_otp') {
      const email = String(body.email || '').trim().toLowerCase();
      const otp = String(crypto.randomInt(100000, 999999));
      await sbFetch('auth_otp_challenges', {
        companyId,
        method: 'POST',
        body: {
          target_email: email,
          purpose: 'password_reset',
          otp_hash: sha256(otp),
          expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString()
        }
      });
      return json(res, 200, { ok: true, otp_preview: otp });
    }

    if (action === 'confirm_reset_password') {
      const email = String(body.email || '').trim().toLowerCase();
      const otp = String(body.otp || '').trim();
      const newPassword = String(body.new_password || '');
      const rows = await sbFetch(
        `auth_otp_challenges?target_email=eq.${encodeURIComponent(email)}&purpose=eq.password_reset&consumed_at=is.null&order=created_at.desc&limit=1`,
        { companyId }
      );
      const challenge = Array.isArray(rows) ? rows[0] : null;
      if (!challenge || new Date(challenge.expires_at) < new Date() || challenge.otp_hash !== sha256(otp)) {
        return json(res, 401, { error: 'Invalid or expired reset OTP' });
      }
      await sbFetch(`auth_otp_challenges?id=eq.${challenge.id}`, {
        companyId,
        method: 'PATCH',
        body: { consumed_at: new Date().toISOString() }
      });
      await sbFetch(`admin_security_settings?admin_email=eq.${encodeURIComponent(email)}`, {
        companyId,
        method: 'PATCH',
        body: { password_hash: sha256(newPassword), password_updated_at: new Date().toISOString() }
      });
      return json(res, 200, { ok: true });
    }

    if (action === 'send_credentials') {
      const recipient = String(body.recipient_email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const userName = String(body.user_name || recipient);
      const requireOtp = Boolean(body.require_otp);
      const compositeId = body.composite_company_id || null;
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
          companyId,
          method: 'POST',
          body: {
            composite_company_id: compositeId,
            recipient_email: recipient,
            user_name: userName,
            require_otp: requireOtp,
            delivery_status: 'sent',
            provider_message_id: messageId,
            sent_at: new Date().toISOString()
          }
        });
        return json(res, 200, { ok: true, message_id: messageId });
      } catch (err) {
        await sbFetch('credential_email_logs', {
          companyId,
          method: 'POST',
          body: {
            composite_company_id: compositeId,
            recipient_email: recipient,
            user_name: userName,
            require_otp: requireOtp,
            delivery_status: 'failed',
            error_message: err.message
          }
        }).catch(() => {});
        return json(res, 502, { ok: false, error: err.message });
      }
    }

    // Protected actions below require valid session token
    if (!session) {
      return json(res, 401, { error: 'Unauthorized' });
    }

    if (action === 'update_security') {
      const targetEmail = String(body.email || session.email).trim().toLowerCase();
      await sbFetch(`admin_security_settings?admin_email=eq.${encodeURIComponent(targetEmail)}`, {
        companyId,
        method: 'PATCH',
        body: { require_otp: Boolean(body.require_otp) }
      });
      return json(res, 200, { ok: true });
    }

    if (action === 'list_tenants') {
      const [tenantRows, bundleRows] = await Promise.all([
        sbFetch('tenants?order=company_id.asc', { companyId }),
        sbFetch('tenant_code_bundles', { companyId })
      ]);
      const bundleMap = new Map((bundleRows || []).map((b) => [b.composite_company_id, b]));
      const merged = (tenantRows || []).map((t) => {
        const b = bundleMap.get(t.composite_company_id) || {};
        return {
          ...t,
          version: b.version || 1,
          html_files: b.html_files || {},
          script_js: b.script_js || '',
          proxy_config: b.proxy_config || {}
        };
      });
      return json(res, 200, { ok: true, tenants: merged });
    }

    if (action === 'upsert_tenant') {
      const t = body.tenant || {};
      await sbFetch('tenants?on_conflict=composite_company_id', {
        companyId,
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=representation',
        body: {
          company_id: t.company_id,
          composite_company_id: t.composite_company_id,
          composite_user_id: t.composite_user_id || null,
          company_name: t.company_name,
          user_name: t.user_name,
          buyer_email: t.buyer_email,
          mobile: t.mobile || null,
          coupon_code: t.coupon_code || null,
          service_status: t.service_status || 'active'
        }
      });
      await sbFetch('tenant_code_bundles?on_conflict=composite_company_id', {
        companyId,
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=representation',
        body: {
          composite_company_id: t.composite_company_id,
          html_files: t.html_files || {},
          script_js: t.script_js || '',
          proxy_config: t.proxy_config || {},
          version: t.version || 1,
          updated_by: session.email
        }
      });
      return json(res, 200, { ok: true });
    }

    if (action === 'toggle_tenant_status') {
      await sbFetch(`tenants?composite_company_id=eq.${encodeURIComponent(body.composite_company_id)}`, {
        companyId,
        method: 'PATCH',
        body: { service_status: body.service_status }
      });
      return json(res, 200, { ok: true });
    }

    if (action === 'inject_bundle') {
      const compId = String(body.composite_company_id || '').trim();
      const slotType = String(body.slot_type || '').trim();
      const slotKey = String(body.slot_key || '').trim();
      const versionAfter = Number(body.version_after || 1);

      if (!compId) {
        return json(res, 400, { error: 'composite_company_id is required' });
      }
      if (!['html', 'script_js', 'proxy_config'].includes(slotType)) {
        return json(res, 400, { error: 'Invalid slot_type. Use html, script_js, or proxy_config' });
      }

      const tenantCompanyId = compId.split(':')[0] || companyId;

      const existing = await sbFetch(
        `tenant_code_bundles?composite_company_id=eq.${encodeURIComponent(compId)}&select=composite_company_id,html_files,version`,
        { companyId: tenantCompanyId }
      );

      if (!Array.isArray(existing) || existing.length === 0) {
        await sbFetch('tenant_code_bundles', {
          companyId: tenantCompanyId,
          method: 'POST',
          body: {
            composite_company_id: compId,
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

      if (slotType === 'html') {
        const currentHtml =
          existing?.[0]?.html_files && typeof existing[0].html_files === 'object'
            ? existing[0].html_files
            : {};
        const incomingHtml =
          body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
            ? body.payload
            : { [slotKey || `${tenantCompanyId}.html`]: String(body.payload ?? '') };
        patch.html_files = { ...currentHtml, ...incomingHtml };
      }

      if (slotType === 'script_js') {
        patch.script_js =
          typeof body.payload === 'string' ? body.payload : JSON.stringify(body.payload ?? '');
      }

      if (slotType === 'proxy_config') {
        if (body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)) {
          patch.proxy_config = body.payload;
        } else {
          try {
            patch.proxy_config = JSON.parse(String(body.payload || '{}'));
          } catch {
            return json(res, 400, { error: 'proxy_config payload must be valid JSON object' });
          }
        }
      }

      await sbFetch(`tenant_code_bundles?composite_company_id=eq.${encodeURIComponent(compId)}`, {
        companyId: tenantCompanyId,
        method: 'PATCH',
        body: patch
      });

      await sbFetch('tenant_injection_logs', {
        companyId: tenantCompanyId,
        method: 'POST',
        body: {
          composite_company_id: compId,
          slot_type: slotType,
          slot_key: slotKey || slotType,
          payload_preview: JSON.stringify(body.payload ?? '').slice(0, 400),
          injected_by: session.email,
          version_after: versionAfter
        }
      });

      return json(res, 200, {
        ok: true,
        composite_company_id: compId,
        slot_type: slotType,
        version: versionAfter
      });
    }

    return json(res, 400, { error: `Unknown action: ${action}` });
  } catch (err) {
    return json(res, 500, { error: err.message || 'Internal server error' });
  }
}
