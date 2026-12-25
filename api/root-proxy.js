import crypto from 'node:crypto';
import net from 'node:net';

const SESSION_SECRET = process.env.SESSION_SECRET || process.env.JWT_SECRET || '';
const SESSION_COOKIE_NAME = 'sigma_session';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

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

function getSigningSecret() {
  if (SESSION_SECRET && SESSION_SECRET.length >= 16) return SESSION_SECRET;
  const fallback = process.env.SB_101_SEC || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (fallback) return sha256(fallback);
  throw new Error('Missing JWT_SECRET / SESSION_SECRET');
}

function signToken(payload) {
  const secret = getSigningSecret();
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyToken(token) {
  if (!token || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  if (!data || !sig) return null;

  const secret = getSigningSecret();
  const expected = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!parsed?.exp || Date.now() > Number(parsed.exp)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function hashPasswordScrypt(plainPassword) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedHex = crypto.scryptSync(plainPassword, salt, 64).toString('hex');
  return `scrypt$${salt}$${derivedHex}`;
}

function verifyPasswordHash(plainPassword, storedHash) {
  if (!plainPassword || !storedHash) return false;
  if (storedHash.startsWith('scrypt$')) {
    const [, salt, expectedHex] = storedHash.split('$');
    if (!salt || !expectedHex) return false;
    const derivedHex = crypto.scryptSync(plainPassword, salt, 64).toString('hex');
    const a = Buffer.from(derivedHex, 'utf8');
    const b = Buffer.from(expectedHex, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  const hex = sha256(plainPassword);
  const a = Buffer.from(hex.toLowerCase(), 'utf8');
  const b = Buffer.from(String(storedHash).toLowerCase(), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function parseCookies(cookieHeader = '') {
  return String(cookieHeader || '')
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .reduce((acc, item) => {
      const idx = item.indexOf('=');
      if (idx > -1) {
        acc[item.slice(0, idx)] = decodeURIComponent(item.slice(idx + 1));
      }
      return acc;
    }, {});
}

function setSessionCookie(res, rawToken, maxAgeSeconds) {
  const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`
  ];
  if (isProd) attrs.push('Secure');
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function clearSessionCookie(res) {
  const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (isProd) attrs.push('Secure');
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function normalizeIpCandidate(raw) {
  if (!raw) return null;
  let value = String(raw).trim();
  if (!value) return null;

  const forMatch = value.match(/for=(?:"?\[?([^;\s\]"]+)\]?"?)/i);
  if (forMatch?.[1]) value = forMatch[1].trim();

  if (/^::ffff:/i.test(value)) {
    value = value.replace(/^::ffff:/i, '');
  }

  const bracketMatch = value.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracketMatch?.[1]) {
    value = bracketMatch[1].trim();
  } else if (net.isIP(value) === 0 && /^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(value)) {
    value = value.split(':')[0];
  }

  value = value.split('%')[0].trim();

  if (!value || value === '::1' || value === '0:0:0:0:0:0:0:1') {
    return null;
  }

  return net.isIP(value) ? value : null;
}

function getClientIp(req) {
  const headerCandidates = [
    req.headers?.['x-vercel-forwarded-for'],
    req.headers?.['cf-connecting-ip'],
    req.headers?.['x-real-ip'],
    req.headers?.['x-forwarded-for']
  ];

  for (const header of headerCandidates) {
    if (!header) continue;
    const parts = Array.isArray(header) ? header.join(',') : String(header);
    for (const part of parts.split(',')) {
      const validIp = normalizeIpCandidate(part);
      if (validIp) return validIp;
    }
  }

  return normalizeIpCandidate(req.socket?.remoteAddress);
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
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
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
    headers: { 'Content-Type': 'application/json', 'api-key': apiKey },
    body: JSON.stringify({
      sender: { name: senderName, email: senderEmail },
      to: [{ email: recipient_email, name: user_name || recipient_email }],
      subject: `Sigma PhD — Credentials (${reason || 'update'})`,
      htmlContent: `<p><strong>User:</strong> ${recipient_email}</p><p><strong>Password:</strong> <code>${password}</code></p><p><strong>OTP:</strong> ${require_otp ? 'Yes' : 'No'}</p>`
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.message || `Brevo HTTP ${res.status}`);
  return data?.messageId || 'brevo_sent';
}

async function resolveSessionContext(req, companyId) {
  const cookies = parseCookies(req.headers.cookie || '');
  const rawCookieToken = cookies[SESSION_COOKIE_NAME] || '';
  const authHeader = req.headers.authorization || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  const nowIso = new Date().toISOString();
  let sessionRow = null;

  if (rawCookieToken) {
    const rows = await sbFetch(
      `tenant_sessions?token_hash=eq.${encodeURIComponent(sha256(rawCookieToken))}&revoked_at=is.null&expires_at=gt.${encodeURIComponent(nowIso)}&select=session_id,composite_user_id,tenant_id,expires_at&limit=1`,
      { companyId }
    );
    sessionRow = Array.isArray(rows) ? rows[0] || null : null;
  }

  const claims = bearerToken ? verifyToken(bearerToken) : null;
  if (!sessionRow && !claims) return null;

  const userId = sessionRow?.composite_user_id || claims?.sub;
  const tenantId = Number(sessionRow?.tenant_id || claims?.tenant_id);
  const targetCompanyId = String(claims?.companyId || companyId || '101');

  if (!userId || !Number.isFinite(tenantId)) return null;

  const [accounts, tenants, configs] = await Promise.all([
    sbFetch(
      `accounts_master?composite_user_id=eq.${encodeURIComponent(userId)}&select=composite_user_id,user_name,buyer_email,account_status,email_otp_required&limit=1`,
      { companyId: targetCompanyId }
    ),
    sbFetch(
      `tenants?id=eq.${tenantId}&select=id,company_id,composite_company_id,company_name,service_status&limit=1`,
      { companyId: targetCompanyId }
    ),
    sbFetch(
      `tenant_configs?tenant_id=eq.${tenantId}&select=tenant_id,header_theme_index,brand_slogan,custom_header_html,custom_footer_html,custom_js,otp_enabled&limit=1`,
      { companyId: targetCompanyId }
    )
  ]);

  const account = Array.isArray(accounts) ? accounts[0] : null;
  const tenant = Array.isArray(tenants) ? tenants[0] : null;
  if (!account || account.account_status !== 'active') return null;
  if (!tenant || tenant.service_status !== 'active') return null;

  const config = Array.isArray(configs) ? configs[0] || null : null;

  return {
    userId,
    tenantId: tenant.id,
    companyId: targetCompanyId,
    account,
    tenant,
    config
  };
}

export default async function handler(req, res) {
  const companyIdFromReq =
    req.query?.company_id ||
    (typeof req.body === 'object' && req.body?.company_id) ||
    '101';

  if (req.method === 'GET') {
    try {
      const ctx = await resolveSessionContext(req, companyIdFromReq);
      if (!ctx) return json(res, 401, { authenticated: false });
      return json(res, 200, {
        ok: true,
        authenticated: true,
        composite_user_id: ctx.account.composite_user_id,
        tenant_id: ctx.tenant.id,
        buyer_email: ctx.account.buyer_email,
        user_name: ctx.account.user_name,
        company_id: ctx.tenant.company_id,
        composite_company_id: ctx.tenant.composite_company_id,
        company_name: ctx.tenant.company_name,
        config: ctx.config
      });
    } catch (err) {
      return json(res, 500, { error: err.message || 'Session check failed' });
    }
  }

  if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const action = body.action || 'login';
  const companyId =
    body.company_id ||
    body.tenant?.company_id ||
    (body.composite_company_id ? String(body.composite_company_id).split(':')[0] : '101');

  try {
    if (action === 'reset_password') {
      const email = String(body.email || body.recipient_email || '').trim().toLowerCase();
      const newPassword = String(body.new_password || '');
      const resetTicket = String(body.reset_ticket || '').trim();

      if (!email || !resetTicket || newPassword.length < 6) {
        return json(res, 400, { error: 'email, reset_ticket, and new_password (min 6 chars) are required.' });
      }

      const claims = verifyToken(resetTicket);
      if (!claims || claims.purpose !== 'reset_verified' || claims.email !== email) {
        return json(res, 401, { error: 'Invalid or expired reset ticket.' });
      }

      const accounts = await sbFetch(
        `accounts_master?buyer_email=ilike.${encodeURIComponent(email)}&select=composite_user_id,account_status&limit=1`,
        { companyId }
      );
      const account = Array.isArray(accounts) ? accounts[0] : null;
      if (!account || account.account_status !== 'active') {
        return json(res, 404, { error: 'Active account not found.' });
      }

      const passwordHash = hashPasswordScrypt(newPassword);

      await sbFetch(
        `accounts_master?composite_user_id=eq.${encodeURIComponent(account.composite_user_id)}`,
        {
          companyId,
          method: 'PATCH',
          prefer: 'return=minimal',
          body: {
            password_hash: passwordHash,
            updated_at: new Date().toISOString()
          }
        }
      );

      await sbFetch(
        `tenant_sessions?composite_user_id=eq.${encodeURIComponent(account.composite_user_id)}&revoked_at=is.null`,
        {
          companyId,
          method: 'PATCH',
          prefer: 'return=minimal',
          body: { revoked_at: new Date().toISOString() }
        }
      ).catch(() => {});

      return json(res, 200, { ok: true, password_updated: true });
    }

    if (action === 'login') {
      const userName = String(body.user_name || body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!userName || !password) {
        return json(res, 400, { error: 'user_name and password are required' });
      }

      const filter = userName.includes('@')
        ? `buyer_email=ilike.${encodeURIComponent(userName)}`
        : `user_name=ilike.${encodeURIComponent(userName)}`;

      const accounts = await sbFetch(
        `accounts_master?${filter}&select=composite_user_id,user_name,buyer_email,password_hash,account_status,email_otp_required&limit=1`,
        { companyId }
      );
      const account = Array.isArray(accounts) ? accounts[0] : null;
      if (!account || account.account_status !== 'active') {
        return json(res, 401, { error: 'Invalid credentials' });
      }
      if (!verifyPasswordHash(password, account.password_hash)) {
        return json(res, 401, { error: 'Invalid credentials' });
      }

      const memberships = await sbFetch(
        `tenant_memberships?composite_user_id=eq.${encodeURIComponent(account.composite_user_id)}&is_active=eq.true&order=is_default.desc&limit=1`,
        { companyId }
      );
      const membership = Array.isArray(memberships) ? memberships[0] : null;
      if (!membership) {
        return json(res, 403, { error: 'No active tenant membership found' });
      }

      const tenantId = Number(membership.tenant_id);
      const tenants = await sbFetch(
        `tenants?id=eq.${tenantId}&select=id,company_id,composite_company_id,company_name,service_status&limit=1`,
        { companyId }
      );
      const tenant = Array.isArray(tenants) ? tenants[0] : null;
      if (!tenant || tenant.service_status !== 'active') {
        return json(res, 403, { error: 'Tenant is inactive' });
      }

      const rawToken = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();

      await sbFetch('tenant_sessions', {
        companyId,
        method: 'POST',
        body: {
          composite_user_id: account.composite_user_id,
          tenant_id: tenant.id,
          token_hash: sha256(rawToken),
          ip_address: getClientIp(req),
          user_agent: req.headers['user-agent'] || null,
          expires_at: expiresAt
        }
      });

      await sbFetch(
        `accounts_master?composite_user_id=eq.${encodeURIComponent(account.composite_user_id)}`,
        {
          companyId,
          method: 'PATCH',
          prefer: 'return=minimal',
          body: { last_login_at: new Date().toISOString(), updated_at: new Date().toISOString() }
        }
      ).catch(() => {});

      const configs = await sbFetch(
        `tenant_configs?tenant_id=eq.${tenant.id}&select=tenant_id,header_theme_index,brand_slogan,custom_header_html,custom_footer_html,custom_js,otp_enabled&limit=1`,
        { companyId }
      );
      const config = Array.isArray(configs) ? configs[0] || null : null;

      const session_token = signToken({
        sub: account.composite_user_id,
        tenant_id: tenant.id,
        email: account.buyer_email,
        companyId: String(tenant.company_id || companyId),
        exp: Date.now() + SESSION_TTL_MS
      });

      setSessionCookie(res, rawToken, Math.floor(SESSION_TTL_MS / 1000));

      return json(res, 200, {
        ok: true,
        authenticated: true,
        require_otp: Boolean(account.email_otp_required || config?.otp_enabled),
        composite_user_id: account.composite_user_id,
        tenant_id: tenant.id,
        buyer_email: account.buyer_email,
        user_name: account.user_name,
        role_key: membership.role_key,
        company_id: tenant.company_id,
        composite_company_id: tenant.composite_company_id,
        company_name: tenant.company_name,
        config,
        session_token
      });
    }

    if (action === 'logout') {
      const cookies = parseCookies(req.headers.cookie || '');
      const rawCookieToken = cookies[SESSION_COOKIE_NAME] || '';
      if (rawCookieToken) {
        await sbFetch(
          `tenant_sessions?token_hash=eq.${encodeURIComponent(sha256(rawCookieToken))}&revoked_at=is.null`,
          { companyId, method: 'PATCH', prefer: 'return=minimal', body: { revoked_at: new Date().toISOString() } }
        ).catch(() => {});
      }
      clearSessionCookie(res);
      return json(res, 200, { ok: true, authenticated: false });
    }

    if (action === 'send_credentials') {
      const messageId = await sendCredentialsMail({
        recipient_email: String(body.recipient_email || '').trim().toLowerCase(),
        user_name: String(body.user_name || ''),
        password: String(body.password || ''),
        require_otp: Boolean(body.require_otp),
        reason: body.reason || 'credentials'
      });
      return json(res, 200, { ok: true, message_id: messageId });
    }

    const ctx = await resolveSessionContext(req, companyId);
    if (!ctx) return json(res, 401, { error: 'Unauthorized' });

    if (action === 'session') {
      return json(res, 200, {
        ok: true,
        authenticated: true,
        composite_user_id: ctx.account.composite_user_id,
        tenant_id: ctx.tenant.id,
        buyer_email: ctx.account.buyer_email,
        user_name: ctx.account.user_name,
        company_id: ctx.tenant.company_id,
        composite_company_id: ctx.tenant.composite_company_id,
        company_name: ctx.tenant.company_name,
        config: ctx.config
      });
    }

    if (action === 'list_tenants') {
      const rows = await sbFetch('tenants?order=company_id.asc', { companyId: ctx.companyId });
      return json(res, 200, { ok: true, tenants: rows || [] });
    }

    if (action === 'toggle_tenant_status') {
      const nextStatus = body.service_status === 'inactive' ? 'inactive' : 'active';
      await sbFetch(`tenants?composite_company_id=eq.${encodeURIComponent(body.composite_company_id)}`, {
        companyId: ctx.companyId,
        method: 'PATCH',
        prefer: 'return=minimal',
        body: { service_status: nextStatus, updated_at: new Date().toISOString() }
      });
      return json(res, 200, { ok: true, service_status: nextStatus });
    }

    return json(res, 400, { error: `Unknown action: ${action}` });
  } catch (err) {
    return json(res, 500, { error: err.message || 'Internal server error' });
  }
}
