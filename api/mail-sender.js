import crypto from 'node:crypto';

const SIGNING_SECRET = process.env.SESSION_SECRET || process.env.JWT_SECRET || '';

function json(res, status, body) {
  res.status(status).setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function getSigningSecret() {
  if (SIGNING_SECRET && SIGNING_SECRET.length >= 16) return SIGNING_SECRET;
  const fallback = process.env.SB_101_SEC || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (fallback) return sha256Hex(fallback);
  throw new Error('Missing JWT_SECRET / SESSION_SECRET');
}

function signChallengeToken(payload) {
  const secret = getSigningSecret();
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyChallengeToken(token) {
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

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

async function sendBrevoMail({ toEmail, toName, subject, htmlContent }) {
  const apiKey = process.env.SIGMAPHD_MAIL_API_KEY || process.env.BREVO_API;
  const senderEmail = process.env.SIGMAPHD_MAIL_FROM;
  const senderName = process.env.SIGMAPHD_MAIL_SENDER_NAME || 'Sigma PhD';

  if (!apiKey || !senderEmail) {
    throw new Error('SIGMAPHD_MAIL_API_KEY (or BREVO_API) and SIGMAPHD_MAIL_FROM are required.');
  }

  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'api-key': apiKey
    },
    body: JSON.stringify({
      sender: { name: senderName, email: senderEmail },
      to: [{ email: toEmail, name: toName || toEmail }],
      subject,
      htmlContent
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
  const action = String(body.action || 'send_otp').trim();
  const recipient = String(body.recipient_email || body.email || body.user_name || '').trim().toLowerCase();
  const companyId = String(body.company_id || '101').replace(/\D/g, '') || '101';

  try {
    // 1. Forgot Password / Login OTP পাঠানো (DB-তে auth_otp_challenges না থাকলেও HMAC টোকেনে যাচাইযোগ্য)
    if (action === 'send_otp' || action === 'request_reset_otp') {
      if (!isValidEmail(recipient)) {
        return json(res, 400, { error: 'Valid recipient_email is required for OTP delivery.' });
      }

      const purpose = action === 'request_reset_otp' ? 'password_reset' : String(body.purpose || 'login_otp');
      const otp = String(crypto.randomInt(100000, 999999));
      const expiresAt = Date.now() + 10 * 60 * 1000;

      const messageId = await sendBrevoMail({
        toEmail: recipient,
        toName: body.user_name || recipient,
        subject:
          purpose === 'password_reset'
            ? 'Sigma PhD — Password Reset OTP'
            : 'Sigma PhD — Verification OTP',
        htmlContent: `
          <div style="font-family:Inter,Arial,sans-serif;line-height:1.6;color:#0f172a;max-width:480px">
            <h2 style="margin:0 0 10px">Sigma PhD Security Code</h2>
            <p style="margin:0 0 12px">Use the OTP below to continue (${purpose.replace('_', ' ')}):</p>
            <div style="font-size:28px;font-weight:800;letter-spacing:6px;background:#f1f5f9;padding:12px 16px;border-radius:10px;display:inline-block">${otp}</div>
            <p style="margin:14px 0 0;font-size:12px;color:#475569">Valid for 10 minutes. Company: #${companyId}</p>
          </div>
        `
      });

      const challenge_token = signChallengeToken({
        email: recipient,
        companyId,
        purpose,
        otpHash: sha256Hex(`${recipient}:${purpose}:${otp}`),
        exp: expiresAt
      });

      return json(res, 200, {
        ok: true,
        sent: true,
        purpose,
        message_id: messageId,
        expires_at: new Date(expiresAt).toISOString(),
        challenge_token
      });
    }

    // 2. OTP যাচাই (Forgot Password Reset বা OTP Confirm-এর আগে)
    if (action === 'verify_otp') {
      const otp = String(body.otp || '').trim();
      const challengeToken = String(body.challenge_token || '').trim();
      const purpose = String(body.purpose || 'password_reset');

      if (!isValidEmail(recipient) || !otp || !challengeToken) {
        return json(res, 400, { error: 'recipient_email, otp, and challenge_token are required.' });
      }

      const claims = verifyChallengeToken(challengeToken);
      if (!claims || claims.email !== recipient || claims.purpose !== purpose) {
        return json(res, 401, { error: 'Invalid or expired OTP challenge.' });
      }

      const expectedHash = sha256Hex(`${recipient}:${purpose}:${otp}`);
      const a = Buffer.from(claims.otpHash, 'utf8');
      const b = Buffer.from(expectedHash, 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return json(res, 401, { error: 'Incorrect OTP code.' });
      }

      const reset_ticket = signChallengeToken({
        email: recipient,
        companyId,
        purpose: 'reset_verified',
        exp: Date.now() + 10 * 60 * 1000
      });

      return json(res, 200, { ok: true, verified: true, reset_ticket });
    }

    // 3. পাসওয়ার্ড / ক্রেডেনশিয়াল ইমেইল পাঠানো
    if (action === 'send_credentials') {
      const password = String(body.password || '');
      if (!isValidEmail(recipient) || !password) {
        return json(res, 400, { error: 'recipient_email and password are required.' });
      }

      const reason = String(body.reason || 'Password Reset Confirmation');
      const requireOtp = Boolean(body.require_otp);

      const messageId = await sendBrevoMail({
        toEmail: recipient,
        toName: body.user_name || recipient,
        subject: `Sigma PhD — ${reason}`,
        htmlContent: `
          <div style="font-family:Inter,Arial,sans-serif;line-height:1.6;color:#0f172a;max-width:480px">
            <h2 style="margin:0 0 10px">Sigma PhD Account Credentials</h2>
            <p><strong>Email / User:</strong> ${recipient}</p>
            <p><strong>Password:</strong> <code style="background:#f1f5f9;padding:2px 6px;border-radius:4px">${password}</code></p>
            <p><strong>Email OTP Required:</strong> ${requireOtp ? 'Yes' : 'No'}</p>
            <p style="font-size:12px;color:#475569">Company Workspace: #${companyId}</p>
          </div>
        `
      });

      return json(res, 200, { ok: true, sent: true, message_id: messageId });
    }

    return json(res, 400, { error: `Unknown action: ${action}` });
  } catch (err) {
    return json(res, 502, { ok: false, error: err?.message || 'Failed to deliver email.' });
  }
}
