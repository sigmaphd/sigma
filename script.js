/**
 * =========================================================================
 * Sigma PhD™ - CLIENT SCRIPT (UI, Rendering, Modals & API Connector)
 *  ========================================================================= */

const BRIDGE_CHANNEL = 'SIGMAPHD_DASHBOARD_BRIDGE';
const PROXY_URL = '/api/root-proxy';
const TRUSTED_ORIGIN = window.location.origin;

const SIGMA_MOBILE_BANKING_CONFIG = {
    mode: 'MOBILE_BANKING_SMS',
    label: 'Payment by Mobile Banking'
};

let GLOBAL_COMPANY_ID = "101";
let currentUserName = "";
let currentUserId = "";
let currentCompositeUserId = "";
let currentFixedCouponCode = "";
let currentWalletBalance = 0;
let emailOtpChallengeToken = "";
let pendingEmailChangeTarget = "";
let activePricingConfig = {
    vatPct: 0,
    calcMode: 'AFTER_WALLET',
    validityRules: [],
    lotRules: [],
    singleRule: null
};

let validityExpiryTime = 0;
let validityCountdownTimer = null;
let isValidityExpiredSession = false;
let isAwaitingValidityApproval = false;
let activeDevices = 1;

let accountsMasterRecords = [];
let incomeExpenseRecords = [];
let loanGivenRecords = [];
let loanTakenRecords = [];
let marketExpenses = [];
let serverMonthlySummary = [];
let memoCart = [];
let currentMemoNumber = "";
let validityCart = [];
let latestLotSummary = null;
let latestValiditySummary = null;
let latestSingleSummary = null;
let latestVerifiedSmsPayment = null;

let activePrivatePartner = null;
let universalMessages = [];
let privateMessagesMap = {};

const expandedSummaryYears = {};
const MONTH_SHORT_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/* =========================================================================
 * PRICING NORMALIZATION & CALCULATION HELPERS (AFTER_WALLET VAT)
 * ========================================================================= */
function roundClientMoney(val) {
    const num = Number(val);
    return Number.isFinite(num) ? Number(num.toFixed(2)) : 0;
}

function normalizePricingSummary(raw = {}, fallbackWallet = currentWalletBalance, fallbackVatPct = activePricingConfig?.vatPct || 0) {
    const s = raw || {};
    const walletBalance = roundClientMoney(s.walletBalance ?? fallbackWallet ?? 0);
    const baseTotal = Math.max(0, roundClientMoney(s.baseTotal ?? s.subtotal ?? 0));
    const discountPct = Math.min(100, Math.max(0, roundClientMoney(s.discountPct ?? 0)));
    const discountTotal = Math.max(0, roundClientMoney(s.discountTotal ?? (baseTotal * discountPct) / 100));
    const subtotal = Math.max(0, roundClientMoney(s.subtotal ?? (baseTotal - discountTotal)));
    const walletDeducted = Math.max(0, roundClientMoney(s.walletDeducted ?? 0));
    const afterWalletAmount = Math.max(0, roundClientMoney(s.afterWalletAmount ?? (subtotal - walletDeducted)));
    const vatPct = Math.min(100, Math.max(0, roundClientMoney(s.vatPct ?? fallbackVatPct ?? 0)));
    const vatAmount = Math.max(0, roundClientMoney(s.vatAmount ?? (afterWalletAmount * vatPct) / 100));
    const payableAmount = Math.max(0, roundClientMoney(s.payableAmount ?? (afterWalletAmount + vatAmount)));

    return {
        ...s,
        quantity: Number(s.quantity ?? 1) || 1,
        unitPrice: roundClientMoney(s.unitPrice ?? 0),
        totalDays: Number(s.totalDays ?? 0) || 0,
        walletBalance,
        baseTotal,
        discountPct,
        discountTotal,
        subtotal,
        walletDeducted,
        afterWalletAmount,
        vatPct,
        vatAmount,
        payableAmount,
        calcMode: 'AFTER_WALLET'
    };
}

function computeFallbackLotSummary(qty = 10, useWallet = false) {
    const cleanQty = Math.max(1, parseInt(qty, 10) || 1);
    const slabs = [...(activePricingConfig?.lotRules || [])]
        .sort((a, b) => Number(b.target_value ?? 0) - Number(a.target_value ?? 0));
    const matched = slabs.find((r) => cleanQty >= Number(r.target_value ?? 0)) || null;
    const unitPrice = roundClientMoney(matched?.base_amount > 0 ? matched.base_amount : 100);
    const discountPct = Math.min(100, Math.max(0, roundClientMoney(matched?.rate_pct ?? 0)));
    const baseTotal = roundClientMoney(cleanQty * unitPrice);
    const discountTotal = roundClientMoney((baseTotal * discountPct) / 100);
    const subtotal = Math.max(0, roundClientMoney(baseTotal - discountTotal));
    const walletDeducted = useWallet ? roundClientMoney(Math.min(Math.max(0, currentWalletBalance), subtotal)) : 0;
    const afterWalletAmount = Math.max(0, roundClientMoney(subtotal - walletDeducted));
    const vatPct = Math.min(100, Math.max(0, roundClientMoney(activePricingConfig?.vatPct ?? 0)));
    const vatAmount = roundClientMoney((afterWalletAmount * vatPct) / 100);
    const payableAmount = roundClientMoney(afterWalletAmount + vatAmount);

    return normalizePricingSummary({
        quantity: cleanQty,
        unitPrice,
        discountPct,
        baseTotal,
        discountTotal,
        subtotal,
        walletDeducted,
        afterWalletAmount,
        vatPct,
        vatAmount,
        payableAmount
    });
}

/* =========================================================================
 * MOBILE BANKING SMS MODAL BRIDGE (SHARED ACROSS 3 FLOWS)
 * ========================================================================= */
function openMobileBankingFlowModal({ contextType, netPayable, meta = {}, onSubmit }) {
    const amount = Math.max(0, roundClientMoney(netPayable ?? 0));
    if (window.SigmaMobileBankingModal && typeof window.SigmaMobileBankingModal.open === 'function') {
        return new Promise((resolve, reject) => {
            window.SigmaMobileBankingModal.open({
                contextType,
                netPayable: amount,
                meta,
                onSubmit: async (mfsPayload) => {
                    try {
                        const result = await onSubmit({
                            ...mfsPayload,
                            payment_method: SIGMA_MOBILE_BANKING_CONFIG.label,
                            mobile_banking: true,
                            sms_verified: true
                        });
                        resolve(result);
                        return result;
                    } catch (err) {
                        reject(err);
                        throw err;
                    }
                }
            });
        });
    }

    const trxId = sanitizeTextInput(window.prompt(`Net Payable: ৳${amount.toFixed(2)}\nMobile Banking TrxID দিন:`, '') || '', 64).toUpperCase();
    const senderMobile = sanitizeTextInput(window.prompt('Sender Mobile Number দিন:', '') || '', 25);
    if (!trxId || !senderMobile) {
        return Promise.resolve({ success: false, cancelled: true, message: 'Mobile Banking SMS তথ্য বাতিল করা হয়েছে।' });
    }
    return onSubmit({
        context_type: contextType,
        net_payable: amount,
        payment_method: SIGMA_MOBILE_BANKING_CONFIG.label,
        mfs_channel: 'Mobile Banking',
        sender_mobile: senderMobile,
        trx_id: trxId,
        sms_text: '',
        mobile_banking: true,
        sms_verified: true,
        meta
    });
}

function showSmsSubmitBanner(boxId, message, trxId) {
    const box = document.getElementById(boxId);
    if (!box) return;
    box.className = 'p-3 rounded-xl bg-emerald-950/80 border border-emerald-400/60 text-emerald-200 text-xs font-semibold space-y-1';
    box.innerHTML = `
        <div class="font-bold text-emerald-300">${escapeHtml(SIGMA_MOBILE_BANKING_CONFIG.label)}</div>
        <div>${escapeHtml(message)}</div>
        <div class="font-mono text-[11px] text-emerald-400">TrxID: ${escapeHtml(trxId)}</div>
    `;
    box.classList.remove('hidden');
    box.style.display = 'block';
}

/* =========================================================================
 * FRONTEND CALCULATOR CASH MEMO NUMBER GENERATOR (YYYYMMDD-COMPANY-HHMM)
 * ========================================================================= */
function formatMemoCompanyCode(rawCompanyName = '') {
    const cleanSource = String(rawCompanyName || '').trim();
    const firstLine = cleanSource.split(/\r?\n/)[0] || 'SIGMAPHD';
    const cleaned = firstLine
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '');
    return cleaned || 'SIGMAPHD';
}

function generateCalculatorMemoNumber(companyName = 'SIGMAPHD', memoDateStr = '') {
    const companyCode = formatMemoCompanyCode(companyName);

    let dateObj = new Date();
    if (memoDateStr) {
        const parsed = new Date(memoDateStr);
        if (!Number.isNaN(parsed.getTime())) {
            dateObj = parsed;
        }
    }

    const yyyy = String(dateObj.getFullYear());
    const mm = String(dateObj.getMonth() + 1).padStart(2, '0');
    const dd = String(dateObj.getDate()).padStart(2, '0');
    const yyyymmdd = `${yyyy}${mm}${dd}`;

    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const min = String(now.getMinutes()).padStart(2, '0');
    const hhmm = `${hh}${min}`;

    const baseCode = `${yyyymmdd}-${companyCode}-${hhmm}`;

    try {
        const key = `SIGMA_CALC_MEMO_${baseCode}`;
        const prevCount = parseInt(localStorage.getItem(key) || '0', 10) || 0;
        const nextCount = prevCount + 1;
        localStorage.setItem(key, String(nextCount));
        if (nextCount > 1) {
            return `${baseCode}-${String(nextCount).padStart(2, '0')}`;
        }
    } catch (_) {}

    return baseCode;
}

/* =========================================================================
 * STRONG PASSWORD & USER_NAME GENERATOR
 * ========================================================================= */
function generateStrongPassword8(length = 8) {
    const targetLength = Math.min(36, Math.max(8, Number(length) || 8));
    const upperChars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    const lowerChars = 'abcdefghijkmnopqrstuvwxyz';
    const numberChars = '23456789';
    const symbolChars = '@#$%&*!?';
    const allChars = upperChars + lowerChars + numberChars + symbolChars;

    const used = new Set();
    const chars = [];

    function pickUnique(pool) {
        const available = [...pool].filter((ch) => !used.has(ch));
        if (!available.length) return null;
        let idx;
        if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
            const arr = new Uint32Array(1);
            crypto.getRandomValues(arr);
            idx = arr[0] % available.length;
        } else {
            idx = Math.floor(Math.random() * available.length);
        }
        const chosen = available[idx];
        used.add(chosen);
        return chosen;
    }

    for (const group of [upperChars, lowerChars, numberChars, symbolChars]) {
        const ch = pickUnique(group);
        if (ch) chars.push(ch);
    }

    while (chars.length < targetLength) {
        const ch = pickUnique(allChars);
        if (!ch) break;
        chars.push(ch);
    }

    for (let i = chars.length - 1; i > 0; i--) {
        let j;
        if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
            const arr = new Uint32Array(1);
            crypto.getRandomValues(arr);
            j = arr[0] % (i + 1);
        } else {
            j = Math.floor(Math.random() * (i + 1));
        }
        [chars[i], chars[j]] = [chars[j], chars[i]];
    }

    return chars.slice(0, targetLength).join('');
}

function generateUserNameFromBuyer(buyerName = '', buyerMobile = '') {
    const cleanBase = String(buyerName || 'user')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '')
        .slice(0, 8) || 'user';
    const tailDigits = String(buyerMobile || '').replace(/\D/g, '').slice(-4);
    const randSuffix = Math.floor(100 + Math.random() * 900);
    return `${cleanBase}_${tailDigits || randSuffix}`;
}

window.generateStrongPassword8 = generateStrongPassword8;
window.generateUserNameFromBuyer = generateUserNameFromBuyer;

/* =========================================================================
 * FORGOT PASSWORD RECOVERY (user_name + buyer_mobile -> Email)
 * ========================================================================= */
window.requestPasswordRecovery = async function requestPasswordRecovery({ user_name, buyer_mobile }) {
    const cleanUserName = sanitizeTextInput(user_name || '', 64);
    const cleanMobile = sanitizeTextInput(buyer_mobile || '', 25);

    if (!cleanUserName || !cleanMobile) {
        throw new Error('user_name এবং buyer_mobile দুটোই আবশ্যক।');
    }

    const res = await fetch(PROXY_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            action: 'recover_password',
            company_id: GLOBAL_COMPANY_ID,
            user_name: cleanUserName,
            buyer_mobile: cleanMobile
        })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false || data.success === false) {
        throw new Error(data.error || data.message || 'user_name এবং buyer_mobile ক্রস-চেক ব্যর্থ হয়েছে।');
    }
    return data;
};

/* =========================================================================
 * EMAIL CHANGE OTP FLOW (Request OTP + Verify OTP + Modal UI)
 * ========================================================================= */
function syncAccountEmailState(updatedEmail) {
    const cleanEmail = sanitizeTextInput(updatedEmail || '', 150).toLowerCase();
    if (!cleanEmail || !isValidEmail(cleanEmail)) return;

    try {
        sessionStorage.setItem('buyer_email', cleanEmail);
    } catch (_) {}

    if (document.getElementById('modalAutoEmail')) {
        document.getElementById('modalAutoEmail').textContent = cleanEmail;
    }
    if (document.getElementById('currentAccountEmailText')) {
        document.getElementById('currentAccountEmailText').textContent = cleanEmail;
    }

    const targetCompId = String(resolveCompositeUserId() || '').trim().toLowerCase();
    if (targetCompId && Array.isArray(accountsMasterRecords)) {
        accountsMasterRecords = accountsMasterRecords.map((acc) => {
            if (String(acc.composite_user_id || '').trim().toLowerCase() === targetCompId) {
                return { ...acc, buyer_email: cleanEmail };
            }
            return acc;
        });
    }
}

async function requestEmailChangeOtp(rawNewEmail = '') {
    const inputEl = document.getElementById('newEmailInput') || document.getElementById('emailChangeNewInput');
    const candidateEmail = sanitizeTextInput(rawNewEmail || inputEl?.value || '', 150).toLowerCase();

    if (!isValidEmail(candidateEmail)) {
        showToast('সঠিক নতুন ইমেইল ঠিকানা দিন।', 'warn');
        return { success: false, message: 'সঠিক নতুন ইমেইল ঠিকানা দিন।' };
    }

    const res = await callBackendApi('request_email_change_otp', {
        new_email: candidateEmail
    });

    if (res?.success) {
        pendingEmailChangeTarget = candidateEmail;
        emailOtpChallengeToken = res.otp_challenge_token || '';
        const otpGroup = document.getElementById('emailOtpVerifyGroup') || document.getElementById('otpVerifySection');
        if (otpGroup) otpGroup.classList.remove('hidden');
        const statusEl = document.getElementById('emailOtpStatusText');
        if (statusEl) {
            statusEl.textContent = res.message || `${candidateEmail} এ OTP পাঠানো হয়েছে।`;
        }
        showToast(res.message || `${candidateEmail} এ ৬-ডিজিট OTP পাঠানো হয়েছে।`, 'success');
    } else {
        showToast(res?.message || 'OTP পাঠানো যায়নি।', 'error');
    }

    return res || { success: false };
}

async function verifyEmailChangeOtp(rawNewEmail = '', rawOtp = '') {
    const emailInput = document.getElementById('newEmailInput') || document.getElementById('emailChangeNewInput');
    const otpInput = document.getElementById('emailOtpInput') || document.getElementById('emailChangeOtpInput');

    const targetEmail = sanitizeTextInput(
        rawNewEmail || emailInput?.value || pendingEmailChangeTarget || '',
        150
    ).toLowerCase();
    const otpCode = String(rawOtp || otpInput?.value || '').trim();

    if (!isValidEmail(targetEmail) || !/^\d{6}$/.test(otpCode)) {
        showToast('সঠিক নতুন ইমেইল এবং ৬-ডিজিট OTP দিন।', 'warn');
        return { success: false, message: 'সঠিক নতুন ইমেইল এবং ৬-ডিজিট OTP দিন।' };
    }

    const res = await callBackendApi('verify_email_change_otp', {
        new_email: targetEmail,
        otp: otpCode,
        otp_challenge_token: emailOtpChallengeToken || undefined
    });

    if (res?.success) {
        if (res.session_token) {
            setSessionToken(res.session_token, false);
        }
        const finalEmail = sanitizeTextInput(res.buyer_email || targetEmail, 150).toLowerCase();
        emailOtpChallengeToken = '';
        pendingEmailChangeTarget = '';
        syncAccountEmailState(finalEmail);

        if (emailInput) emailInput.value = '';
        if (otpInput) otpInput.value = '';
        const otpGroup = document.getElementById('emailOtpVerifyGroup') || document.getElementById('otpVerifySection');
        if (otpGroup) otpGroup.classList.add('hidden');
        const statusEl = document.getElementById('emailOtpStatusText');
        if (statusEl) statusEl.textContent = '';

        closeModal('emailChangeModal');
        broadcastDashboardSync({ buyer_email: finalEmail });
        showToast(res.message || 'ইমেইল সফলভাবে আপডেট হয়েছে!', 'success');
    } else {
        showToast(res?.message || 'OTP যাচাই ব্যর্থ হয়েছে।', 'error');
    }

    return res || { success: false };
}

function ensureDynamicEmailChangeModal() {
    let modal = document.getElementById('emailChangeModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'emailChangeModal';
    modal.className = 'hidden fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3';
    modal.innerHTML = `
        <div class="bg-[#131822] border border-slate-700 w-full max-w-md rounded-2xl p-5 shadow-2xl relative space-y-3.5 text-xs text-slate-200">
            <div class="flex items-center justify-between border-b border-slate-800 pb-2.5">
                <div>
                    <h3 class="text-sm font-bold text-white">ইমেইল পরিবর্তন ও OTP যাচাই</h3>
                    <p class="text-[11px] text-slate-400 mt-0.5">বর্তমান ইমেইল: <span id="currentAccountEmailText" class="text-emerald-400 font-mono">${escapeHtml(sessionStorage.getItem('buyer_email') || 'N/A')}</span></p>
                </div>
                <button type="button" id="closeDynamicEmailModalBtn" class="text-slate-400 hover:text-white text-base font-bold px-2 cursor-pointer">✕</button>
            </div>

            <div class="space-y-2">
                <label class="block text-[11px] font-semibold text-slate-300">নতুন ইমেইল ঠিকানা</label>
                <div class="flex gap-2">
                    <input id="newEmailInput" type="email" placeholder="name@example.com" class="flex-1 bg-[#0b0f17] border border-slate-700 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-emerald-500" />
                    <button type="button" id="sendEmailOtpBtn" class="bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold px-3 py-2 rounded-xl whitespace-nowrap cursor-pointer">OTP পাঠান</button>
                </div>
            </div>

            <div id="emailOtpVerifyGroup" class="hidden space-y-2 pt-1 border-t border-slate-800/80">
                <label class="block text-[11px] font-semibold text-slate-300">৬-ডিজিট OTP কোড</label>
                <div class="flex gap-2">
                    <input id="emailOtpInput" type="text" inputmode="numeric" maxlength="6" placeholder="123456" class="flex-1 bg-[#0b0f17] border border-slate-700 rounded-xl px-3 py-2 text-xs font-mono tracking-widest text-white focus:outline-none focus:border-indigo-500" />
                    <button type="button" id="verifyEmailOtpBtn" class="bg-indigo-600 hover:bg-indigo-500 text-white font-bold px-3.5 py-2 rounded-xl whitespace-nowrap cursor-pointer">যাচাই ও সেভ</button>
                </div>
            </div>

            <p id="emailOtpStatusText" class="text-[11px] text-slate-400 min-h-[16px]"></p>
        </div>
    `;

    document.body.appendChild(modal);
    modal.querySelector('#closeDynamicEmailModalBtn')?.addEventListener('click', () => closeModal('emailChangeModal'));
    modal.querySelector('#sendEmailOtpBtn')?.addEventListener('click', () => requestEmailChangeOtp());
    modal.querySelector('#verifyEmailOtpBtn')?.addEventListener('click', () => verifyEmailChangeOtp());

    return modal;
}

function openEmailChangeModal() {
    ensureDynamicEmailChangeModal();
    const curMail = sessionStorage.getItem('buyer_email') || 'N/A';
    if (document.getElementById('currentAccountEmailText')) {
        document.getElementById('currentAccountEmailText').textContent = curMail;
    }
    const statusEl = document.getElementById('emailOtpStatusText');
    if (statusEl) statusEl.textContent = '';
    openModal('emailChangeModal');
}

window.requestEmailChangeOtp = requestEmailChangeOtp;
window.verifyEmailChangeOtp = verifyEmailChangeOtp;
window.openEmailChangeModal = openEmailChangeModal;

/* =========================================================================
 * SANITIZATION, FORMATTERS & SESSION HELPERS
 * ========================================================================= */
function escapeHtml(val) {
    return String(val ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function sanitizeSafeId(val) {
    return String(val ?? '').replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 64);
}

function sanitizeTextInput(val, maxLen = 200) {
    return String(val ?? '').replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, maxLen);
}

function sanitizePositiveAmount(val, maxVal = 100000000) {
    const num = Number(String(val ?? '').replace(/,/g, ''));
    if (!Number.isFinite(num) || num <= 0 || num > maxVal) return null;
    return Math.round(num * 100) / 100;
}

function sanitizeNonNegativeAmount(val, maxVal = 100000000) {
    const num = Number(String(val ?? '').replace(/,/g, ''));
    if (!Number.isFinite(num) || num < 0 || num > maxVal) return null;
    return Math.round(num * 100) / 100;
}

function sanitizeDateInput(val) {
    const str = String(val ?? '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
    return new Date().toISOString().split('T')[0];
}

function isValidEmail(email) {
    const clean = String(email ?? '').trim();
    return /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(clean);
}

function isValidPhone(phone) {
    return /^[0-9+\-\s]{7,20}$/.test(String(phone ?? '').trim());
}

function computeFixedCouponCode(userId, fallbackMobile = '') {
    const cleanUid = String(userId ?? '')
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9_-]/g, '')
        .slice(0, 24);

    if (cleanUid) {
        return cleanUid.startsWith('SIGMA_') || cleanUid.startsWith('SIGMA-')
            ? cleanUid
            : `SIGMA_${cleanUid}`;
    }

    const digits = String(fallbackMobile ?? '').replace(/\D/g, '').slice(-4);
    return `SIGMA_${digits || '0000'}`;
}

function syncFixedCouponUI(couponCode) {
    const cleanCode = sanitizeTextInput(couponCode || '', 32);
    if (!cleanCode) return;
    currentFixedCouponCode = cleanCode;
    try {
        sessionStorage.setItem('sigma_fixed_coupon_code', cleanCode);
        localStorage.setItem('sigma_fixed_coupon_code', cleanCode);
    } catch (_) {}

    const badge = document.getElementById('userCouponCode');
    if (badge) badge.textContent = cleanCode;

    const sellInput = document.getElementById('sellCouponCodeInput');
    if (sellInput) sellInput.value = cleanCode;
}

function getCurrentFixedCouponCode() {
    if (currentFixedCouponCode) return currentFixedCouponCode;
    try {
        const stored = sanitizeTextInput(
            sessionStorage.getItem('sigma_fixed_coupon_code') || localStorage.getItem('sigma_fixed_coupon_code') || '',
            32
        );
        if (stored) {
            currentFixedCouponCode = stored;
            return stored;
        }
    } catch (_) {}

    const computed = computeFixedCouponCode(currentUserId);
    currentFixedCouponCode = computed;
    return computed;
}

function getSessionToken(action = '') {
    let primaryToken = window.__SIGMA_SESSION_TOKEN || '';
    if (!primaryToken) {
        try {
            primaryToken = sessionStorage.getItem('sigma_session_token') || localStorage.getItem('sigma_session_token') || '';
        } catch (_) {}
    }
    if (primaryToken) {
        window.__SIGMA_SESSION_TOKEN = primaryToken;
        return primaryToken;
    }

    if (
        action === 'preview_validity_cart' ||
        action === 'buy_validity' ||
        action === 'open_extend_validity_modal' ||
        action === 'get_extend_validity_cart'
    ) {
        let renewalToken = window.__SIGMA_RENEWAL_TOKEN || '';
        if (!renewalToken) {
            try {
                renewalToken = sessionStorage.getItem('sigma_renewal_token') || localStorage.getItem('sigma_renewal_token') || '';
            } catch (_) {}
        }
        if (renewalToken) {
            window.__SIGMA_RENEWAL_TOKEN = renewalToken;
            return renewalToken;
        }
    }
    return '';
}

function setSessionToken(token, isRenewalFallback = false) {
    if (token) {
        window.__SIGMA_SESSION_TOKEN = token;
        try {
            sessionStorage.setItem('sigma_session_token', token);
            localStorage.setItem('sigma_session_token', token);
        } catch (_) {}
        if (isRenewalFallback) {
            window.__SIGMA_RENEWAL_TOKEN = token;
            try {
                sessionStorage.setItem('sigma_renewal_token', token);
                localStorage.setItem('sigma_renewal_token', token);
            } catch (_) {}
        }
    } else {
        const currentToken = window.__SIGMA_SESSION_TOKEN || '';
        if (isRenewalFallback && currentToken) {
            window.__SIGMA_RENEWAL_TOKEN = currentToken;
            try {
                sessionStorage.setItem('sigma_renewal_token', currentToken);
                localStorage.setItem('sigma_renewal_token', currentToken);
            } catch (_) {}
        }
        window.__SIGMA_SESSION_TOKEN = '';
        try {
            sessionStorage.removeItem('sigma_session_token');
            localStorage.removeItem('sigma_session_token');
        } catch (_) {}
    }
}

function clearRenewalToken() {
    window.__SIGMA_RENEWAL_TOKEN = '';
    try {
        sessionStorage.removeItem('sigma_renewal_token');
        localStorage.removeItem('sigma_renewal_token');
    } catch (_) {}
}

function formatDisplayDate(rawDate) {
    if (!rawDate) return '-';
    const str = String(rawDate).trim();
    if (!str || str === '-') return '-';

    const isoMatch = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (isoMatch) {
        const mIdx = Math.max(0, Math.min(11, parseInt(isoMatch[2], 10) - 1));
        const dStr = String(parseInt(isoMatch[3], 10)).padStart(2, '0');
        return `${dStr} ${MONTH_SHORT_NAMES[mIdx]} ${isoMatch[1].slice(-2)}`;
    }

    const parsed = new Date(str);
    if (!Number.isNaN(parsed.getTime())) {
        const dStr = String(parsed.getUTCDate()).padStart(2, '0');
        const mStr = MONTH_SHORT_NAMES[parsed.getUTCMonth()];
        return `${dStr} ${mStr} ${String(parsed.getUTCFullYear()).slice(-2)}`;
    }
    return str;
}

function formatMonthPeriodLabel(yearStr, monthNumStr) {
    const mIdx = Math.max(0, Math.min(11, parseInt(monthNumStr, 10) - 1));
    return `${MONTH_SHORT_NAMES[mIdx]} ${String(yearStr || '').slice(-2)}`;
}

function toggleSummaryYearGroup(yearKey) {
    const key = sanitizeSafeId(yearKey);
    if (!key) return;
    expandedSummaryYears[key] = !(expandedSummaryYears[key] !== false);
    renderMonthlySummaryTable();
    notifyParentFrameHeight();
}

function normalizeStatusLabel(rawStatus, settledDate = null) {
    const clean = String(rawStatus ?? '').trim().toLowerCase();
    if (clean === 'paid' || clean === 'settled' || clean === 'completed') return 'Paid';
    if (clean === 'due received' || clean === 'received') return 'Due Received';
    if (settledDate && String(settledDate).trim() !== '' && clean !== 'due') return 'Paid';
    return 'Due';
}

function formatMoney(num) {
    return '৳ ' + Number(num || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function syncAccountWidgetsUI() {
    if (document.getElementById('walletBalanceText')) {
        document.getElementById('walletBalanceText').textContent = formatMoney(currentWalletBalance);
    }
    if (document.getElementById('validityWalletBalanceText')) {
        document.getElementById('validityWalletBalanceText').textContent = formatMoney(currentWalletBalance);
    }
    if (document.getElementById('lotWalletBalanceText')) {
        document.getElementById('lotWalletBalanceText').textContent = formatMoney(currentWalletBalance);
    }
}

/* =========================================================================
 * FULL MODAL RESET, CROSS-WINDOW SYNC & PAGE2 REFRESH
 * ========================================================================= */
function resetModalInputs(modalId) {
    const modal = document.getElementById(sanitizeSafeId(modalId));
    if (!modal) return;

    modal.querySelectorAll('form').forEach((form) => {
        try { form.reset(); } catch (_) {}
    });

    modal.querySelectorAll('input, textarea, select').forEach((el) => {
        if (el.hasAttribute('readonly')) return;
        const tag = el.tagName.toLowerCase();
        if (tag === 'select') {
            if (el.options.length > 0) el.selectedIndex = 0;
        } else if (el.type === 'checkbox' || el.type === 'radio') {
            el.checked = false;
        } else {
            el.value = '';
        }
    });
}

function broadcastDashboardSync(extraPayload = {}) {
    const activeId = resolveCompositeUserId();
    const syncMsg = {
        channel: BRIDGE_CHANNEL,
        type: 'SET_USER_SCOPE',
        compositeUserId: activeId,
        payload: {
            composite_user_id: activeId,
            user_name: currentUserName,
            coupon_code: getCurrentFixedCouponCode(),
            wallet_balance: currentWalletBalance,
            ...extraPayload
        }
    };

    if (window.self !== window.top && window.parent) {
        try { window.parent.postMessage(syncMsg, TRUSTED_ORIGIN); } catch (_) {}
    }

    const frame = document.getElementById('dashboardFrame');
    if (frame?.contentWindow) {
        try { frame.contentWindow.postMessage(syncMsg, TRUSTED_ORIGIN); } catch (_) {}
    }
}

async function completeModalAndRefreshAll(modalId, options = {}) {
    const {
        resetCart = false,
        reloadData = true,
        toastMessage = '',
        toastVariant = 'success'
    } = options;

    if (modalId) {
        closeModal(modalId);
        resetModalInputs(modalId);
    }

    if (resetCart) {
        validityCart = [];
        latestLotSummary = null;
        latestValiditySummary = null;
    }

    if (reloadData && !window.__SIGMA_LOCKED_BY_VALIDITY) {
        await loadAllDatabaseRecords();
    } else {
        renderMonthlySummaryTable();
        renderLoanTables();
        renderMarketExpensesTable();
        renderLotInventory();
        syncAccountWidgetsUI();
        notifyParentFrameHeight();
    }

    broadcastDashboardSync();

    if (toastMessage) {
        showToast(toastMessage, toastVariant);
    }
}

window.refreshLoggedInDashboard = async function refreshLoggedInDashboard() {
    if (!getSessionToken()) {
        showToast('সেশন পাওয়া যায়নি, আবার লগইন করুন।', 'warn');
        return;
    }

    const today = new Date().toISOString().split('T')[0];
    ['incomeDate', 'loanDate', 'marketDate', 'settleDate', 'ie-date', 'loan-date', 'dexp-date'].forEach((id) => {
        const el = document.getElementById(id);
        if (el && !el.value) el.value = today;
    });

    populatePricingSelectsFromConfig(activePricingConfig);
    await loadAllDatabaseRecords();
    broadcastDashboardSync();
    showToast('ড্যাশবোর্ড ও সেটিংস রিফ্রেশ হয়েছে!');
};

/* =========================================================================
 * DYNAMIC PRICING DROPDOWN POPULATOR (From DB pricing_config)
 * ========================================================================= */
function populatePricingSelectsFromConfig(config = activePricingConfig) {
    const cfg = config || {};
    const validitySelect = document.getElementById('validityPlanDropdown');
    const lotSelect = document.getElementById('lotQuantitySelect');

    if (validitySelect) {
        const vRules = Array.isArray(cfg.validityRules) ? cfg.validityRules : [];
        const prevVal = validitySelect.value;
        if (!vRules.length) {
            validitySelect.innerHTML = '<option value="30">30 Days</option>';
        } else {
            validitySelect.innerHTML = vRules.map((rule) => {
                const days = Number(rule.days ?? rule.target_value ?? 0);
                const label = sanitizeTextInput(
                    rule.label || rule.plan_name || rule.title || (days > 0 ? `${days} Days` : 'Plan'),
                    80
                );
                const val = days > 0 ? String(days) : sanitizeTextInput(rule.code || rule.id || label, 40);
                return `<option value="${escapeHtml(val)}">${escapeHtml(label)}</option>`;
            }).join('');
            if (prevVal && Array.from(validitySelect.options).some((o) => o.value === prevVal)) {
                validitySelect.value = prevVal;
            }
        }
    }

    if (lotSelect) {
        const lRules = Array.isArray(cfg.lotRules) ? cfg.lotRules : [];
        const prevLotVal = lotSelect.value;
        if (!lRules.length) {
            lotSelect.innerHTML = '<option value="10">10 IDs</option>';
        } else {
            const orderedLotRules = [...lRules].sort((a, b) => Number(a.target_value ?? 0) - Number(b.target_value ?? 0));
            lotSelect.innerHTML = orderedLotRules.map((rule) => {
                const qty = Number(rule.target_value ?? rule.quantity ?? rule.min_qty ?? 0);
                const label = sanitizeTextInput(
                    rule.label || rule.plan_name || rule.title || (qty > 0 ? `${qty} IDs` : 'Lot'),
                    80
                );
                const val = qty > 0 ? String(qty) : sanitizeTextInput(rule.code || rule.id || label, 40);
                return `<option value="${escapeHtml(val)}">${escapeHtml(label)}</option>`;
            }).join('');
            if (prevLotVal && Array.from(lotSelect.options).some((o) => o.value === prevLotVal)) {
                lotSelect.value = prevLotVal;
            }
        }
    }
}

/* =========================================================================
 * COMPOSITE USER ID & BRIDGE
 * ========================================================================= */
function resolveCompositeUserId() {
    const urlParams = new URLSearchParams(window.location.search);
    const fromUrl = sanitizeSafeId((urlParams.get('composite_user_id') || '').trim());
    const fromWindow = sanitizeSafeId(String(window.ACTIVE_COMPOSITE_USER_ID || '').trim());
    const fromState = sanitizeSafeId(String(currentCompositeUserId || '').trim());
    let fromStorage = '';
    try {
        fromStorage = sanitizeSafeId(
            String(sessionStorage.getItem('composite_user_id') || localStorage.getItem('composite_user_id') || '').trim()
        );
    } catch (_) {}

    const resolved = fromState || fromWindow || fromUrl || fromStorage || '';
    if (resolved) {
        currentCompositeUserId = resolved;
        window.ACTIVE_COMPOSITE_USER_ID = resolved;
        try {
            sessionStorage.setItem('composite_user_id', resolved);
            localStorage.setItem('composite_user_id', resolved);
        } catch (_) {}
    }
    return resolved;
}

function syncCompositeIdToIframe(compId) {
    const cleanId = sanitizeSafeId(String(compId || '').trim());
    if (!cleanId) return;
    currentCompositeUserId = cleanId;
    window.ACTIVE_COMPOSITE_USER_ID = cleanId;
    try {
        sessionStorage.setItem('composite_user_id', cleanId);
        localStorage.setItem('composite_user_id', cleanId);
    } catch (_) {}

    if (typeof window.syncDashboardIframeUser === 'function') {
        window.syncDashboardIframeUser(cleanId);
    } else {
        const frame = document.getElementById('dashboardFrame');
        frame?.contentWindow?.postMessage({
            channel: BRIDGE_CHANNEL,
            type: 'SET_USER_SCOPE',
            compositeUserId: cleanId,
            payload: {
                composite_user_id: cleanId,
                user_name: currentUserName,
                coupon_code: getCurrentFixedCouponCode(),
                wallet_balance: currentWalletBalance
            }
        }, TRUSTED_ORIGIN);
    }
}

function notifyParentFrameHeight() {
    if (window.self !== window.top && window.parent) {
        const shell = document.getElementById('dashboard-app-shell') || document.body;
        const height = shell ? shell.scrollHeight + 24 : document.documentElement.scrollHeight;
        window.parent.postMessage({
            channel: BRIDGE_CHANNEL,
            type: 'FRAME_HEIGHT',
            compositeUserId: resolveCompositeUserId(),
            height
        }, TRUSTED_ORIGIN);
    }
}

/* =========================================================================
 * API CONNECTOR (Enforces Server Expiry / Approval State)
 * ========================================================================= */
async function callBackendApi(action, payload = {}) {
    try {
        const activeCompId = resolveCompositeUserId() || sanitizeSafeId(payload?.composite_user_id || '');
        const token = getSessionToken(action);
        const isRenewalAction =
            action === 'preview_validity_cart' ||
            action === 'buy_validity' ||
            action === 'open_extend_validity_modal' ||
            action === 'get_extend_validity_cart';

        const response = await fetch(PROXY_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(token ? { Authorization: `Bearer ${token}` } : {})
            },
            body: JSON.stringify({
                action,
                company_id: GLOBAL_COMPANY_ID,
                composite_user_id: activeCompId,
                session_token: token,
                ...(isRenewalAction && token ? { renewal_token: token } : {}),
                payload: { ...(payload || {}), ...(activeCompId ? { composite_user_id: activeCompId } : {}) }
            })
        });
        const data = await response.json().catch(() => ({}));

        if (response.status === 401 && data?.expired && !isRenewalAction) {
            enforceServerValidityLock({
                pending_validity_days: data.pending_validity_days || 0,
                validity_approval_status: data.validity_approval_status || 'NONE',
                awaiting_validity_approval: Boolean(data.awaiting_approval)
            });
        }
        return data;
    } catch (err) {
        console.error('Database API Error:', err);
        return { success: false, message: 'Network or database connection error.' };
    }
}

/* =========================================================================
 * MOBILE BANKING SMS FLOW (1. REGISTER NEW LICENSE)
 * ========================================================================= */
function extractCreatedAccountFromResponse(res = {}) {
    const acc = res?.processed_account || res?.data || res?.user || null;
    const rawObj = Array.isArray(acc) ? acc[0] : acc;
    const userId = sanitizeTextInput(rawObj?.user_id || res?.user_id || '', 64);
    const compositeUserId = sanitizeSafeId(rawObj?.composite_user_id || res?.composite_user_id || '');
    const userName = sanitizeTextInput(rawObj?.user_name || res?.user_name || '', 64);
    const buyerEmail = sanitizeTextInput(rawObj?.buyer_email || res?.buyer_email || '', 150).toLowerCase();
    const hasRow = Boolean(rawObj?.id || userId || compositeUserId);
    return { hasRow, user_id: userId, composite_user_id: compositeUserId, user_name: userName, buyer_email: buyerEmail };
}

async function completeSingleLicenseRegistration(meta = {}) {
    const buyerName = sanitizeTextInput(
        meta.buyer_name || document.getElementById('landingBuyerName')?.value || '',
        120
    );
    const buyerMobile = sanitizeTextInput(
        meta.buyer_mobile || document.getElementById('landingBuyerMobile')?.value || '',
        25
    );
    const buyerEmail = sanitizeTextInput(
        meta.buyer_email || document.getElementById('landingBuyerEmail')?.value || '',
        150
    ).toLowerCase();

    const generatedUserName = sanitizeSafeId(
        meta.user_name || generateUserNameFromBuyer(buyerName, buyerMobile)
    );
    const generatedPassword = String(
        meta.password || meta.initial_password || generateStrongPassword8(8)
    ).trim();

    const finalAmount = roundClientMoney(meta.amount ?? meta.net_payable ?? latestSingleSummary?.payableAmount ?? 0);
    const finalRef = sanitizeTextInput(meta.trx_id || '', 64).toUpperCase();
    const senderMobile = sanitizeTextInput(meta.sender_mobile || '', 25);
    const mfsChannel = sanitizeTextInput(meta.mfs_channel || 'Mobile Banking', 40);
    const smsText = sanitizeTextInput(meta.sms_text || '', 500);
    const paymentMethod = SIGMA_MOBILE_BANKING_CONFIG.label;

    if (!finalRef || !senderMobile) {
        return {
            success: false,
            verified: false,
            accounts_master_created: false,
            message: 'Mobile Banking TrxID এবং Sender Mobile প্রয়োজন।'
        };
    }

    const res = await callBackendApi('register_new_license', {
        company_id: GLOBAL_COMPANY_ID,
        name: buyerName || generatedUserName,
        buyer_name: buyerName || generatedUserName,
        mobile: buyerMobile,
        buyer_mobile: buyerMobile,
        email: buyerEmail,
        buyer_email: buyerEmail,
        user_name: generatedUserName,
        password: generatedPassword,
        initial_password: generatedPassword,
        role: 'User',
        status: meta.activate_immediately ? 'Active' : 'Pending',
        activate_immediately: Boolean(meta.activate_immediately),
        request_type: 'Single',
        validity_days: 30,
        wallet_balance: 0.00,
        mobile_banking: true,
        sms_verified: true,
        mfs_channel: mfsChannel,
        sender_mobile: senderMobile,
        sms_text: smsText,
        trx_id: finalRef,
        context_type: 'NEW_LICENSE',
        amount: finalAmount,
        payment_method: paymentMethod
    });

    const created = extractCreatedAccountFromResponse(res);
    if (!res?.success || !created.hasRow) {
        return {
            success: false,
            verified: false,
            accounts_master_created: false,
            message: res?.message || res?.error || 'accounts_master টেবিলে নতুন সিঙ্গেল লাইসেন্স তৈরি করা যায়নি।'
        };
    }

    latestVerifiedSmsPayment = {
        trx_id: finalRef,
        sender_mobile: senderMobile,
        mfs_channel: mfsChannel,
        amount: finalAmount
    };

    if (!window.__SIGMA_LOCKED_BY_VALIDITY && getSessionToken()) {
        await loadAllDatabaseRecords();
    }

    return {
        ...res,
        success: true,
        verified: true,
        accounts_master_created: true,
        user_id: created.user_id,
        composite_user_id: created.composite_user_id,
        user_name: created.user_name || generatedUserName,
        buyer_name: buyerName || created.user_name || generatedUserName,
        buyer_mobile: buyerMobile,
        buyer_email: created.buyer_email || buyerEmail,
        trx_id: finalRef,
        amount: finalAmount
    };
}

async function handleNewLicenseSmsPayment(paymentData = {}) {
    const buyerName = sanitizeTextInput(
        paymentData.buyer_name || paymentData.name || document.getElementById('landingBuyerName')?.value || '',
        120
    );
    const buyerMobile = sanitizeTextInput(
        paymentData.buyer_mobile || paymentData.mobile || document.getElementById('landingBuyerMobile')?.value || '',
        25
    );
    const buyerEmail = sanitizeTextInput(
        paymentData.buyer_email || paymentData.email || document.getElementById('landingBuyerEmail')?.value || '',
        150
    ).toLowerCase();

    const preview = paymentData.amount !== undefined && Number(paymentData.amount) >= 0
        ? { payableAmount: roundClientMoney(paymentData.amount) }
        : await refreshSingleLicensePreview();
    const expectedAmount = roundClientMoney(preview?.payableAmount ?? latestSingleSummary?.payableAmount ?? 100);

    return openMobileBankingFlowModal({
        contextType: 'NEW_LICENSE',
        netPayable: expectedAmount,
        meta: { buyer_name: buyerName, buyer_mobile: buyerMobile, buyer_email: buyerEmail },
        onSubmit: async (mfsPayload) => {
            showSmsSubmitBanner(
                'landingGatewayStatusBox',
                'মোবাইল ব্যাংকিং SMS তথ্য সাবমিট হয়েছে।',
                mfsPayload.trx_id
            );
            return completeSingleLicenseRegistration({
                ...paymentData,
                ...mfsPayload,
                buyer_name: buyerName,
                buyer_mobile: buyerMobile,
                buyer_email: buyerEmail,
                amount: expectedAmount,
                activate_immediately: true
            });
        }
    });
}

window.handleNewLicenseSmsPayment = handleNewLicenseSmsPayment;

/* =========================================================================
 * TOAST & MODALS
 * ========================================================================= */
function showToast(text, variant = 'success') {
    const safeText = sanitizeTextInput(text, 220);
    if (window.self !== window.top && window.parent) {
        window.parent.postMessage({
            channel: BRIDGE_CHANNEL,
            type: 'TOAST',
            compositeUserId: resolveCompositeUserId(),
            message: safeText,
            variant
        }, TRUSTED_ORIGIN);
    }

    const toast = document.getElementById('toast');
    if (toast && document.getElementById('toast-text')) {
        document.getElementById('toast-text').textContent = safeText;
        toast.classList.remove('hidden');
        clearTimeout(window.__sigmaToastTimer);
        window.__sigmaToastTimer = setTimeout(hideToast, 3500);
        return;
    }

    const container = document.getElementById('toast-container');
    if (!container) return;
    const el = document.createElement('div');
    const cls = variant === 'error'
        ? 'bg-rose-600 text-white border-rose-400/40'
        : variant === 'warn'
        ? 'bg-amber-500 text-slate-950 border-amber-300/40'
        : 'bg-emerald-500 text-slate-950 border-emerald-300/40';
    el.className = `pointer-events-auto px-4 py-2.5 rounded-xl border shadow-2xl text-xs sm:text-sm font-bold transition-all ${cls}`;
    el.textContent = safeText;
    container.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; setTimeout(() => el.remove(), 250); }, 3000);
}

function hideToast() {
    document.getElementById('toast')?.classList.add('hidden');
}

function openModal(modalId) {
    const safeId = sanitizeSafeId(modalId);
    resolveCompositeUserId();
    const modal = document.getElementById(safeId);
    if (!modal) return;
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    modal.style.display = 'flex';
    notifyParentFrameHeight();
}

function closeModal(modalId) {
    const safeId = sanitizeSafeId(modalId);
    const modal = document.getElementById(safeId);
    if (!modal) return;
    modal.classList.add('hidden');
    modal.classList.remove('flex');
    modal.style.display = 'none';
}

function normalizeIEEntryType(rawType) {
    const clean = String(rawType ?? 'income').trim().toLowerCase();
    if (clean === 'expense') return 'expense';
    if (clean === 'invest' || clean === 'investment') return 'invest';
    return 'income';
}

function setIEModalType(type = 'income') {
    const normalized = normalizeIEEntryType(type);
    const typeSelect = document.getElementById('ie-type');
    if (typeSelect && typeSelect.value !== normalized) {
        typeSelect.value = normalized;
    }

    const btnInc = document.getElementById('btn-type-income');
    const btnExp = document.getElementById('btn-type-expense');
    if (btnInc && btnExp) {
        if (normalized === 'expense') {
            btnExp.className = 'py-2 rounded-lg text-xs sm:text-sm font-bold bg-rose-500 text-white cursor-pointer transition-all';
            btnInc.className = 'py-2 rounded-lg text-xs sm:text-sm font-semibold text-slate-300 hover:text-white cursor-pointer transition-all';
        } else if (normalized === 'income') {
            btnInc.className = 'py-2 rounded-lg text-xs sm:text-sm font-bold bg-emerald-500 text-slate-950 cursor-pointer transition-all';
            btnExp.className = 'py-2 rounded-lg text-xs sm:text-sm font-semibold text-slate-300 hover:text-white cursor-pointer transition-all';
        } else {
            btnInc.className = 'py-2 rounded-lg text-xs sm:text-sm font-semibold text-slate-300 hover:text-white cursor-pointer transition-all';
            btnExp.className = 'py-2 rounded-lg text-xs sm:text-sm font-semibold text-slate-300 hover:text-white cursor-pointer transition-all';
        }
    }

    if (document.getElementById('incomeEntryType')) {
        document.getElementById('incomeEntryType').value =
            normalized === 'expense' ? 'Expense' : normalized === 'invest' ? 'Invest' : 'Income';
    }
    window.__currentIEModalType = normalized;
}

function updateLoanEntryHint() {
    const dir = document.getElementById('loan-direction')?.value || 'receivable';
    const dateLabel = document.getElementById('loan-date-label');
    if (dateLabel) dateLabel.textContent = dir === 'payable' ? 'Payable Date' : 'Receivable Date';
}

function openIncomeExpenseModal(type = 'income') {
    resetModalInputs('modal-income-expense');
    const d = document.getElementById('ie-date');
    if (d) d.value = new Date().toISOString().split('T')[0];
    setIEModalType(type);
    openModal('modal-income-expense');
}

function openLoanEntryModal() {
    resetModalInputs('modal-loan-entry');
    const d = document.getElementById('loan-date');
    if (d) d.value = new Date().toISOString().split('T')[0];
    updateLoanEntryHint();
    openModal('modal-loan-entry');
}

function openDailyExpenseModal() {
    resetModalInputs('modal-daily-expense');
    const d = document.getElementById('dexp-date');
    if (d) d.value = new Date().toISOString().split('T')[0];
    openModal('modal-daily-expense');
}

function updateDeleteCounter(btnId, countId, selector) {
    const btn = document.getElementById(btnId);
    const cnt = document.getElementById(countId);
    const checkedCount = document.querySelectorAll(`${selector}:checked`).length;
    if (cnt) cnt.textContent = String(checkedCount);
    if (btn) btn.classList.toggle('hidden', checkedCount === 0);
}

function updateInvestDeleteCounter() {
    updateDeleteCounter('btn-delete-invests', 'count-del-invests', '.invest-row-cb');
}

/* =========================================================================
 * AUTH, SESSION, FLOATING VALIDITY CARD & ADMIN APPROVAL LOCK
 * ========================================================================= */
function setFullScreenValidityModalMode(isFullScreen) {
    const modal = document.getElementById('buyValidityModal');
    const box = document.getElementById('buyValidityPanelBox');
    const closeBtn = document.getElementById('closeBuyValidityBtn');
    if (!modal || !box) return;

    if (isFullScreen) {
        modal.className = 'fixed inset-0 z-[140] bg-[#07090d]/95 backdrop-blur-md flex items-center justify-center p-3 sm:p-6';
        modal.style.display = 'flex';
        box.className = 'bg-[#131822] border-2 border-amber-500/60 w-full max-w-lg rounded-3xl p-5 sm:p-6 shadow-2xl relative space-y-3.5 text-xs';
        if (closeBtn) closeBtn.classList.add('hidden');
    } else {
        modal.className = 'hidden fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3';
        box.className = 'bg-[#131822] border border-slate-700 w-full max-w-md rounded-3xl p-5 shadow-2xl relative space-y-3.5 text-xs';
        if (closeBtn) closeBtn.classList.remove('hidden');
    }
}

function openExtendValidityFromFloatingCard() {
    if (isAwaitingValidityApproval) return;
    const floatingCard = document.getElementById('floatingApprovalCard');
    if (floatingCard) {
        floatingCard.classList.add('hidden');
        floatingCard.style.display = 'none';
    }
    const screen = document.getElementById('waitForAdminApprovalScreen');
    if (screen) {
        screen.classList.add('hidden');
        screen.style.display = 'none';
    }
    populatePricingSelectsFromConfig(activePricingConfig);
    setFullScreenValidityModalMode(true);
    openModal('buyValidityModal');
    refreshValiditySummaryDisplay(validityCart);
}

async function openExtendValidityModalFromProxy() {
    if (isAwaitingValidityApproval) return;
    const res = await callBackendApi('open_extend_validity_modal', {
        items: validityCart,
        use_coupon_wallet: Boolean(document.getElementById('useCouponWalletCheckbox')?.checked)
    });
    if (res?.success) {
        if (res.pricing_config) {
            activePricingConfig = res.pricing_config;
            populatePricingSelectsFromConfig(activePricingConfig);
        }
        if (typeof res.wallet_balance === 'number') {
            currentWalletBalance = res.wallet_balance;
            syncAccountWidgetsUI();
        }
        syncValidityPendingUI(res.pending_validity_days || 0, res.validity_approval_status || 'NONE');
    }
    openExtendValidityFromFloatingCard();
}

function showWaitForAdminApprovalFullScreen(pendingDays = 0, approvalStatus = 'NONE') {
    const days = Math.max(0, Number(pendingDays || 0));
    const hasRequested = days > 0 || String(approvalStatus || '').trim() === 'Admin Approval';

    isAwaitingValidityApproval = hasRequested;
    window.__SIGMA_LOCKED_BY_VALIDITY = true;
    closeModal('buyValidityModal');

    document.getElementById('page2')?.classList.add('hidden');
    document.getElementById('page1')?.classList.add('hidden');

    const floatingCard = document.getElementById('floatingApprovalCard');
    const floatingTitle = document.getElementById('floatingApprovalTitle');
    const floatingDesc = document.getElementById('floatingApprovalDesc');
    const floatingMeta = document.getElementById('floatingApprovalMeta');
    const extendBtn = document.getElementById('floatingExtendValidityBtn');
    const screenExtendBtn = document.getElementById('screenExtendValidityBtn');

    if (hasRequested) {
        if (floatingTitle) floatingTitle.textContent = 'Wait for Admin Approval';
        if (floatingDesc) {
            floatingDesc.textContent = `এক্সটেন্ড ভ্যালিডিটি রিকোয়েস্ট করা আছে (${days > 0 ? `${days} দিনের জন্য` : 'মেয়াদ বৃদ্ধির জন্য'})। অ্যাডমিন অ্যাপ্রুভাল না দেওয়া পর্যন্ত অপেক্ষা করুন।`;
        }
        if (floatingMeta) {
            floatingMeta.textContent = `Extended Validity Requested: ${days > 0 ? `${days} Days` : 'Pending'} • Wait for Admin Approval`;
        }
        if (extendBtn) extendBtn.classList.add('hidden');
        if (screenExtendBtn) screenExtendBtn.classList.add('hidden');
    } else {
        if (floatingTitle) floatingTitle.textContent = 'Validity Expired';
        if (floatingDesc) {
            floatingDesc.textContent = 'আপনার ভ্যালিডিটি শেষ হয়ে গেছে। ভ্যালিডিটি রিকোয়েস্ট করতে নিচের Extend Validity বাটনে ক্লিক করুন।';
        }
        if (floatingMeta) {
            floatingMeta.textContent = 'Extended Validity Not Requested Yet • Extend Validity Required';
        }
        if (extendBtn) extendBtn.classList.remove('hidden');
        if (screenExtendBtn) screenExtendBtn.classList.remove('hidden');
    }

    if (floatingCard) {
        floatingCard.classList.remove('hidden');
        floatingCard.style.display = 'flex';
    }

    const screen = document.getElementById('waitForAdminApprovalScreen');
    const meta = document.getElementById('waitApprovalMetaText');
    if (screen) {
        screen.classList.remove('hidden');
        screen.style.display = 'flex';
    }
    if (meta) {
        meta.textContent = hasRequested
            ? `Extended Validity Requested: ${days > 0 ? `${days} Days` : 'Pending'} • Wait for Admin Approval`
            : 'Extended Validity Not Requested Yet';
    }
}

function hideWaitForAdminApprovalFullScreen() {
    isAwaitingValidityApproval = false;
    window.__SIGMA_LOCKED_BY_VALIDITY = false;

    const floatingCard = document.getElementById('floatingApprovalCard');
    if (floatingCard) {
        floatingCard.classList.add('hidden');
        floatingCard.style.display = 'none';
    }

    const screen = document.getElementById('waitForAdminApprovalScreen');
    if (screen) {
        screen.classList.add('hidden');
        screen.style.display = 'none';
    }
}

function enforceServerValidityLock(state = {}) {
    if (validityCountdownTimer) {
        clearInterval(validityCountdownTimer);
        validityCountdownTimer = null;
    }
    setSessionToken('', true);
    isValidityExpiredSession = true;

    const pendingDays = Math.max(0, Number(state.pending_validity_days || 0));
    const approvalStatus = String(state.validity_approval_status || 'NONE').trim();
    const awaitingApproval = Boolean(state.awaiting_validity_approval) || approvalStatus === 'Admin Approval' || pendingDays > 0;

    syncValidityPendingUI(pendingDays, approvalStatus);
    showWaitForAdminApprovalFullScreen(pendingDays, awaitingApproval ? 'Admin Approval' : approvalStatus);
}

async function handleMainSignIn(e) {
    if (e?.preventDefault) e.preventDefault();
    const uname = sanitizeTextInput(document.getElementById('mainUserName')?.value || '', 64);
    const pass = String(document.getElementById('mainUserPassword')?.value || '').trim();
    if (!uname || !pass || pass.length < 4) {
        showToast('সঠিক ইউজারনেম এবং পাসওয়ার্ড দিন।', 'warn');
        return;
    }

    const res = await callBackendApi('authenticate_user', { user_name: uname, password: pass });
    if (res?.success && res.user) {
        const user = res.user;
        const tokenToSave = res.session_token || res.renewal_token || '';
        const isExpired = Boolean(user.is_validity_expired);

        if (res.pricing_config) {
            activePricingConfig = res.pricing_config;
            populatePricingSelectsFromConfig(activePricingConfig);
        }

        currentUserName = sanitizeTextInput(user.user_name || uname, 64);
        currentUserId = sanitizeTextInput(user.user_id || '', 64);
        currentCompositeUserId = sanitizeSafeId(user.composite_user_id || '');
        currentWalletBalance = Number(user.wallet_balance || 0) || 0;
        const mobile = sanitizeTextInput(user.buyer_mobile || '', 20);
        const fixedCoupon = computeFixedCouponCode(currentUserId, mobile);

        try {
            if (currentCompositeUserId) {
                sessionStorage.setItem('composite_user_id', currentCompositeUserId);
                localStorage.setItem('composite_user_id', currentCompositeUserId);
            }
            if (currentUserId) {
                sessionStorage.setItem('user_id', currentUserId);
                localStorage.setItem('user_id', currentUserId);
            }
            sessionStorage.setItem('user_name', currentUserName);
            sessionStorage.setItem('buyer_email', sanitizeTextInput(user.buyer_email || '', 120));
        } catch (_) {}

        if (tokenToSave) {
            setSessionToken(tokenToSave, isExpired);
        }

        if (document.getElementById('currentLoggedInUser')) document.getElementById('currentLoggedInUser').textContent = currentUserName;
        if (currentCompositeUserId) syncCompositeIdToIframe(currentCompositeUserId);
        syncFixedCouponUI(fixedCoupon);
        syncAccountWidgetsUI();

        const awaitingApproval = Boolean(user.awaiting_validity_approval) || user.validity_approval_status === 'Admin Approval' || Number(user.pending_validity_days || 0) > 0;

        if (isExpired) {
            enforceServerValidityLock({
                pending_validity_days: user.pending_validity_days || 0,
                validity_approval_status: user.validity_approval_status || 'NONE',
                awaiting_validity_approval: awaitingApproval
            });
            return;
        }

        clearRenewalToken();
        hideWaitForAdminApprovalFullScreen();
        setFullScreenValidityModalMode(false);
        isValidityExpiredSession = false;
        window.__SIGMA_LOCKED_BY_VALIDITY = false;

        document.getElementById('page1')?.classList.add('hidden');
        document.getElementById('page2')?.classList.remove('hidden');

        if (user.validity_expires_at) {
            const ts = new Date(user.validity_expires_at).getTime();
            if (!Number.isNaN(ts)) {
                validityExpiryTime = ts;
                startValidityCountdown();
            }
        }
        syncValidityPendingUI(user.pending_validity_days || 0, user.validity_approval_status || 'NONE');

        await loadAllDatabaseRecords();
        notifyParentFrameHeight();
        showToast('স্বাগতম ' + currentUserName + '! সফলভাবে লগইন হয়েছে।');
    } else {
        showToast(res?.message || 'ভুল ইউজারনেম অথবা পাসওয়ার্ড!', 'error');
    }
}

function handleLogOut() {
    if (validityCountdownTimer) { clearInterval(validityCountdownTimer); validityCountdownTimer = null; }
    isValidityExpiredSession = false;
    isAwaitingValidityApproval = false;
    window.__SIGMA_LOCKED_BY_VALIDITY = false;
    validityExpiryTime = 0;
    currentUserName = '';
    currentUserId = '';
    currentCompositeUserId = '';
    currentFixedCouponCode = '';
    currentWalletBalance = 0;
    emailOtpChallengeToken = '';
    pendingEmailChangeTarget = '';
    activePrivatePartner = null;
    accountsMasterRecords = [];
    incomeExpenseRecords = [];
    loanGivenRecords = [];
    loanTakenRecords = [];
    marketExpenses = [];
    serverMonthlySummary = [];
    memoCart = [];
    currentMemoNumber = '';
    validityCart = [];
    latestLotSummary = null;
    latestValiditySummary = null;
    latestSingleSummary = null;
    latestVerifiedSmsPayment = null;
    universalMessages = [];
    privateMessagesMap = {};
    window.ACTIVE_COMPOSITE_USER_ID = '';

    setSessionToken('', false);
    clearRenewalToken();
    setFullScreenValidityModalMode(false);

    [
        'buyValidityModal',
        'buyLotModal',
        'sellLicenseModal',
        'balanceTransferModal',
        'addDeviceModal',
        'buyLicenseLandingModal',
        'modal-income-expense',
        'modal-loan-entry',
        'modal-daily-expense',
        'modal-receivable-settle',
        'modal-payable-settle',
        'modal-income-list',
        'modal-invest-list',
        'myChatModal',
        'cashMemoModal',
        'a4PdfPreviewModal',
        'settingsModal',
        'forgotPasswordModal',
        'emailChangeModal'
    ].forEach((mId) => {
        resetModalInputs(mId);
        closeModal(mId);
    });
    closeUserPassModal();
    hideWaitForAdminApprovalFullScreen();

    if (document.getElementById('currentLoggedInUser')) document.getElementById('currentLoggedInUser').textContent = '';
    if (document.getElementById('walletBalanceText')) document.getElementById('walletBalanceText').textContent = '';
    if (document.getElementById('userCouponCode')) document.getElementById('userCouponCode').textContent = '';
    if (document.getElementById('mainUserName')) document.getElementById('mainUserName').value = '';
    if (document.getElementById('mainUserPassword')) document.getElementById('mainUserPassword').value = '';

    try {
        localStorage.removeItem('sigma_session_token');
        localStorage.removeItem('sigma_renewal_token');
        localStorage.removeItem('composite_user_id');
        localStorage.removeItem('user_id');
        localStorage.removeItem('sigma_fixed_coupon_code');
        sessionStorage.clear();
    } catch (_) {}

    if (window.self !== window.top && window.parent) {
        try {
            window.parent.postMessage({
                channel: BRIDGE_CHANNEL,
                type: 'LOGOUT'
            }, TRUSTED_ORIGIN);
        } catch (_) {}
    }

    document.getElementById('page2')?.classList.add('hidden');
    document.getElementById('page1')?.classList.remove('hidden');
    showToast('সফলভাবে লগআউট করা হয়েছে।');
}

function syncValidityPendingUI(pendingDays = 0, approvalStatus = 'NONE') {
    const days = Math.max(0, Number(pendingDays || 0));
    const hasPending = days > 0 || String(approvalStatus || '').trim() === 'Admin Approval';
    const badge = document.getElementById('validityPendingBadge');
    if (badge) {
        badge.textContent = hasPending ? `Wait for Admin Approval (${days} Days Pending)` : '';
        badge.classList.toggle('hidden', !hasPending);
    }
    const notice = document.getElementById('validityModalPendingNotice');
    const details = document.getElementById('validityModalPendingDetails');
    if (notice) {
        notice.classList.toggle('hidden', !hasPending);
        if (details) details.textContent = hasPending ? `Pending Extension: ${days} Days • Status: Wait for Admin Approval` : '';
    }
}

function startValidityCountdown() {
    if (validityCountdownTimer) { clearInterval(validityCountdownTimer); validityCountdownTimer = null; }
    const tick = () => {
        if (!validityExpiryTime) return;
        const diff = validityExpiryTime - Date.now();
        if (diff <= 0) {
            clearInterval(validityCountdownTimer);
            validityCountdownTimer = null;
            ['countdownDays', 'countdownHours', 'countdownMins', 'countdownSecs'].forEach((id) => {
                if (document.getElementById(id)) document.getElementById(id).textContent = '00';
            });
            enforceServerValidityLock({
                pending_validity_days: isAwaitingValidityApproval ? 1 : 0,
                validity_approval_status: isAwaitingValidityApproval ? 'Admin Approval' : 'NONE',
                awaiting_validity_approval: isAwaitingValidityApproval
            });
            return;
        }
        const d = Math.floor(diff / 86400000);
        const h = Math.floor((diff % 86400000) / 3600000);
        const m = Math.floor((diff % 3600000) / 60000);
        const s = Math.floor((diff % 60000) / 1000);
        if (document.getElementById('countdownDays')) {
            document.getElementById('countdownDays').textContent = String(d).padStart(2, '0');
            document.getElementById('countdownHours').textContent = String(h).padStart(2, '0');
            document.getElementById('countdownMins').textContent = String(m).padStart(2, '0');
            document.getElementById('countdownSecs').textContent = String(s).padStart(2, '0');
        }
    };
    tick();
    validityCountdownTimer = setInterval(tick, 1000);
}

/* =========================================================================
 * DATA FETCH & TABLE RENDERERS
 * ========================================================================= */
async function loadAllDatabaseRecords() {
    if (window.__SIGMA_LOCKED_BY_VALIDITY) return;
    const activeCompId = resolveCompositeUserId();
    const res = await callBackendApi('fetch_dashboard_data', { composite_user_id: activeCompId });
    if (res?.success) {
        incomeExpenseRecords = res.income_expenses || [];
        loanGivenRecords = (res.loans_receivable || []).map((r) => ({
            ...r,
            loan_records_status: normalizeStatusLabel(r.loan_records_status ?? r.status, r.loan_records_settled_date),
            status: normalizeStatusLabel(r.loan_records_status ?? r.status, r.loan_records_settled_date)
        }));
        loanTakenRecords = (res.loans_payable || []).map((r) => ({
            ...r,
            loan_records_status: normalizeStatusLabel(r.loan_records_status ?? r.status, r.loan_records_settled_date),
            status: normalizeStatusLabel(r.loan_records_status ?? r.status, r.loan_records_settled_date)
        }));
        marketExpenses = res.daily_expenses || [];
        serverMonthlySummary = Array.isArray(res.monthly_summary) ? res.monthly_summary : [];
        accountsMasterRecords = res.accounts || [];
        universalMessages = res.public_chats || [];
        if (res.pricing_config) {
            activePricingConfig = res.pricing_config;
            populatePricingSelectsFromConfig(activePricingConfig);
        }

        const normCompId = String(activeCompId || '').trim().toLowerCase();
        const normUname = String(currentUserName || '').trim().toLowerCase();
        const normUid = String(currentUserId || '').trim().toLowerCase();

        const me = accountsMasterRecords.find((a) => {
            const accComp = String(a.composite_user_id || '').trim().toLowerCase();
            const accUname = String(a.user_name || '').trim().toLowerCase();
            const accUid = String(a.user_id || '').trim().toLowerCase();
            return (
                (normCompId && accComp === normCompId) ||
                (normUname && accUname === normUname) ||
                (normUid && accUid === normUid)
            );
        });

        if (me) {
            if (me.composite_user_id && !currentCompositeUserId) {
                currentCompositeUserId = sanitizeSafeId(me.composite_user_id);
                window.ACTIVE_COMPOSITE_USER_ID = currentCompositeUserId;
                try {
                    sessionStorage.setItem('composite_user_id', currentCompositeUserId);
                    localStorage.setItem('composite_user_id', currentCompositeUserId);
                } catch (_) {}
            }
            if (me.user_id) {
                currentUserId = sanitizeTextInput(me.user_id, 64);
                try {
                    sessionStorage.setItem('user_id', currentUserId);
                    localStorage.setItem('user_id', currentUserId);
                } catch (_) {}
            }
            if (me.user_name && document.getElementById('currentLoggedInUser')) {
                currentUserName = sanitizeTextInput(me.user_name, 64);
                document.getElementById('currentLoggedInUser').textContent = currentUserName;
            }
            if (me.buyer_email && isValidEmail(me.buyer_email)) {
                syncAccountEmailState(me.buyer_email);
            }
            currentWalletBalance = Number(me.wallet_balance ?? me.balance ?? 0) || 0;
            syncFixedCouponUI(computeFixedCouponCode(me.user_id || currentUserId, me.buyer_mobile || ''));
            syncAccountWidgetsUI();

            const myCompLower = String(me.composite_user_id || activeCompId || '').trim().toLowerCase();
            const activeSubUsers = accountsMasterRecords.filter((acc) => {
                const isActive = String(acc.status || '').trim().toLowerCase() === 'active';
                const accUpline = String(acc.upline_id || '').trim().toLowerCase();
                const isSelf = String(acc.id || '') === String(me.id || '');
                return isActive && !isSelf && myCompLower && accUpline === myCompLower;
            });

            if (document.getElementById('subUserCount')) {
                document.getElementById('subUserCount').textContent = String(activeSubUsers.length);
            }

            syncValidityPendingUI(me.pending_validity_days || 0, me.validity_approval_status || 'NONE');
            if (me.validity_expires_at) {
                const expTs = new Date(me.validity_expires_at).getTime();
                if (!Number.isNaN(expTs)) {
                    validityExpiryTime = expTs;
                    if (expTs > Date.now()) startValidityCountdown();
                }
            }
        } else if (currentUserId || currentFixedCouponCode) {
            syncFixedCouponUI(getCurrentFixedCouponCode());
            syncAccountWidgetsUI();
        }
    }
    renderMonthlySummaryTable();
    renderLoanTables();
    renderMarketExpensesTable();
    renderLotInventory();
    notifyParentFrameHeight();
}

function renderMonthlySummaryTable() {
    const tbody = document.getElementById('monthly-summary-body') || document.getElementById('monthlyRowsContainer');
    if (!tbody) return;

    let totalInc = 0, totalExp = 0, totalInv = 0;
    const yearGroups = {};

    const ensureBucket = (y, m) => {
        if (!yearGroups[y]) yearGroups[y] = { year: y, inc: 0, exp: 0, inv: 0, months: {} };
        if (!yearGroups[y].months[m]) yearGroups[y].months[m] = { inc: 0, exp: 0, inv: 0 };
    };

    const parseYM = (rawDate) => {
        const match = String(rawDate || '').trim().match(/^(\d{4})[-/](\d{1,2})/);
        if (match) return { year: match[1], month: String(parseInt(match[2], 10)).padStart(2, '0') };
        return { year: '2026', month: '12' };
    };

    if (Array.isArray(serverMonthlySummary) && serverMonthlySummary.length > 0) {
        serverMonthlySummary.forEach((row) => {
            const { year, month } = parseYM(row.period);
            ensureBucket(year, month);
            const inc = Number(row.total_income ?? 0) || 0;
            const exp = Number(row.total_expense ?? 0) || 0;
            const inv = Number(row.total_invest ?? 0) || 0;
            totalInc += inc;
            totalExp += exp;
            totalInv += inv;
            yearGroups[year].inc += inc;
            yearGroups[year].exp += exp;
            yearGroups[year].inv += inv;
            yearGroups[year].months[month].inc += inc;
            yearGroups[year].months[month].exp += exp;
            yearGroups[year].months[month].inv += inv;
        });
    } else {
        const seenExpenseIds = new Set();
        (incomeExpenseRecords || []).forEach((item) => {
            const type = String(item.income_expense_type || item.entry_type || 'Income').toLowerCase();
            const amt = Number(item.income_expense_amount ?? item.amount ?? 0) || 0;
            const st = String(item.income_expense_status || item.status || 'Paid').toLowerCase();
            const { year, month } = parseYM(item.income_expense_date || item.entry_date);

            if (type === 'income') {
                ensureBucket(year, month);
                totalInc += amt; yearGroups[year].inc += amt; yearGroups[year].months[month].inc += amt;
            } else if (type === 'incomededuction') {
                ensureBucket(year, month);
                totalInc -= amt; yearGroups[year].inc -= amt; yearGroups[year].months[month].inc -= amt;
            } else if (type === 'expense' && st === 'paid') {
                ensureBucket(year, month);
                if (item.id != null) seenExpenseIds.add(String(item.id));
                totalExp += amt; yearGroups[year].exp += amt; yearGroups[year].months[month].exp += amt;
            } else if (type === 'invest' || type === 'investment') {
                ensureBucket(year, month);
                totalInv += amt; yearGroups[year].inv += amt; yearGroups[year].months[month].inv += amt;
            }
        });

        (marketExpenses || []).forEach((m) => {
            if (m.id != null && seenExpenseIds.has(String(m.id))) return;
            if (String(m.income_expense_status || m.status || 'Paid').toLowerCase() === 'paid') {
                const { year, month } = parseYM(m.income_expense_date || m.expense_date);
                const amt = Number(m.income_expense_amount ?? m.amount ?? 0) || 0;
                ensureBucket(year, month);
                totalExp += amt; yearGroups[year].exp += amt; yearGroups[year].months[month].exp += amt;
            }
        });
    }

    const net = totalInc - totalExp + totalInv;
    const setTxt = (id, v) => { if (document.getElementById(id)) document.getElementById(id).textContent = formatMoney(v); };
    setTxt('totalIncomeAll', totalInc); setTxt('totalExpenseAll', totalExp); setTxt('totalInvestAll', totalInv); setTxt('totalSurplusAll', net);
    setTxt('memo-total-income', totalInc); setTxt('memo-total-expense', totalExp); setTxt('memo-total-invest', totalInv); setTxt('memo-net-surplus', net);

    const years = Object.keys(yearGroups).sort((a, b) => Number(b) - Number(a));
    if (!years.length) {
        tbody.innerHTML = '<tr><td colspan="5" class="py-4 text-center text-slate-400 text-xs">No summary records found yet.</td></tr>';
        return;
    }

    const rows = [];
    years.forEach((yr) => {
        const safeYr = sanitizeSafeId(yr);
        const grp = yearGroups[yr];
        const expanded = expandedSummaryYears[yr] !== false;
        const yrSurplus = grp.inc - grp.exp + (grp.inv || 0);
        rows.push(`
            <tr class="bg-navy-850/90 text-white border-y border-slate-700/70">
                <td class="py-2.5 pl-3 pr-2 font-mono text-xs sm:text-sm font-bold whitespace-nowrap">
                    <button type="button" data-toggle-year="${escapeHtml(safeYr)}" class="js-year-toggle inline-flex items-center justify-center w-5 h-5 mr-2 rounded bg-slate-700 hover:bg-emerald-500 hover:text-slate-950 text-white font-bold text-xs cursor-pointer">${expanded ? '−' : '+'}</button>
                    <span>${escapeHtml(yr)}</span>
                </td>
                <td class="py-2.5 px-2.5 font-bold text-emerald-400 whitespace-nowrap">${formatMoney(grp.inc)}</td>
                <td class="py-2.5 px-2.5 font-bold text-rose-400 whitespace-nowrap">${formatMoney(grp.exp)}</td>
                <td class="py-2.5 px-2.5 font-bold text-sky-400 whitespace-nowrap">${formatMoney(grp.inv || 0)}</td>
                <td class="py-2.5 px-3 text-right font-extrabold whitespace-nowrap ${yrSurplus >= 0 ? 'text-emerald-400' : 'text-rose-400'}">${formatMoney(yrSurplus)}</td>
            </tr>
        `);
        if (expanded) {
            Object.keys(grp.months).sort((a, b) => Number(b) - Number(a)).forEach((m) => {
                const mItem = grp.months[m];
                const mSurplus = mItem.inc - mItem.exp + (mItem.inv || 0);
                rows.push(`
                    <tr class="text-slate-200 hover:bg-navy-850/50">
                        <td class="py-2 pl-9 pr-2 font-mono text-xs sm:text-sm text-slate-300 whitespace-nowrap">${escapeHtml(formatMonthPeriodLabel(yr, m))}</td>
                        <td class="py-2 px-2.5 font-semibold text-emerald-400 whitespace-nowrap">${formatMoney(mItem.inc)}</td>
                        <td class="py-2 px-2.5 font-semibold text-rose-400 whitespace-nowrap">${formatMoney(mItem.exp)}</td>
                        <td class="py-2 px-2.5 font-semibold text-sky-400 whitespace-nowrap">${formatMoney(mItem.inv || 0)}</td>
                        <td class="py-2 px-3 text-right font-bold whitespace-nowrap ${mSurplus >= 0 ? 'text-emerald-400' : 'text-rose-400'}">${formatMoney(mSurplus)}</td>
                    </tr>
                `);
            });
        }
    });
    tbody.innerHTML = rows.join('');
    tbody.querySelectorAll('.js-year-toggle').forEach((btn) => {
        btn.addEventListener('click', () => toggleSummaryYearGroup(btn.dataset.toggleYear));
    });
}

function renderLoanTables() {
    const recBody = document.getElementById('receivable-list-body');
    const payBody = document.getElementById('payable-list-body');
    const extraOf = (l, amt) => {
        const direct = Number(l.loan_records_extra_amount ?? l.extra_amount ?? 0);
        if (!Number.isNaN(direct) && direct > 0) return direct;
        const settled = Number(l.loan_records_settled_amount ?? NaN);
        return (!Number.isNaN(settled) && settled > amt) ? (settled - amt) : 0;
    };

    const buildRows = (list, cat, amtColor, btnClass, btnLabel, actionType) => {
        let dueSum = 0, dueCnt = 0;
        const html = (list || []).map((l) => {
            const safeId = sanitizeSafeId(l.id || '');
            const name = escapeHtml(l.loan_records_description || l.person_name || l.description || 'Party');
            const rawSettled = l.loan_records_settled_date || l.settle_date || null;
            const eDate = escapeHtml(formatDisplayDate(l.loan_records_entry_date || l.entry_date || l.date));
            const sDateRaw = rawSettled ? formatDisplayDate(rawSettled) : '-';
            const sDate = escapeHtml(sDateRaw);
            const amt = Number(l.loan_records_amount ?? l.amount ?? 0) || 0;
            const extra = extraOf(l, amt);
            const st = normalizeStatusLabel(l.loan_records_status ?? l.status ?? 'Due', rawSettled);
            const settled = st === 'Paid' || st === 'Due Received';
            if (!settled) { dueSum += amt; dueCnt += 1; }
            return `
                <tr class="text-slate-200 hover:bg-navy-850/60">
                    <td class="py-2 pl-2.5 pr-1 row-select-cb"><input type="checkbox" class="loan-row-cb js-loan-cb accent-rose-500" data-cat="${escapeHtml(cat)}" value="${escapeHtml(safeId)}" /></td>
                    <td class="py-2 px-2 font-semibold break-words max-w-[130px] sm:max-w-none">${name}</td>
                    <td class="py-2 px-2 font-mono font-bold whitespace-nowrap ${amtColor}">${formatMoney(amt)}</td>
                    <td class="py-2 px-2 font-mono text-[11px] text-slate-400 whitespace-nowrap hidden sm:table-cell">${eDate}</td>
                    <td class="py-2 px-2 font-mono text-[11px] whitespace-nowrap hidden sm:table-cell ${sDateRaw !== '-' ? 'text-emerald-300 font-semibold' : 'text-slate-400'}">${sDate}</td>
                    <td class="py-2 px-2 font-mono text-[11px] whitespace-nowrap hidden sm:table-cell ${extra > 0 ? 'text-amber-300 font-bold' : 'text-slate-300'}">${formatMoney(extra)}</td>
                    <td class="py-2 pl-1.5 pr-2 text-right whitespace-nowrap">
                        ${!settled ? `<button type="button" data-loan-id="${escapeHtml(safeId)}" data-settle-type="${escapeHtml(actionType)}" class="js-settle-loan-btn ${btnClass} font-bold px-1.5 py-0.5 rounded text-[10px] sm:text-[11px] cursor-pointer">${escapeHtml(btnLabel)}</button>` : `<span class="text-emerald-400 font-semibold text-[10px] sm:text-[11px]">${escapeHtml(st)}</span>`}
                    </td>
                </tr>
            `;
        });
        return { html, dueSum, dueCnt };
    };

    const rec = buildRows(loanGivenRecords, 'receivable', 'text-emerald-400', 'bg-emerald-500 hover:bg-emerald-400 text-slate-950', 'Receive', 'receivable');
    if (recBody) {
        recBody.innerHTML = rec.html.length ? rec.html.join('') : '<tr><td colspan="7" class="py-4 text-center text-slate-400 text-xs">No Receivable records found.</td></tr>';
        recBody.querySelectorAll('.js-loan-cb').forEach((cb) => cb.addEventListener('change', () => updateDeleteCounter('btn-delete-receivable', 'count-del-receivable', ".loan-row-cb[data-cat='receivable']")));
        recBody.querySelectorAll('.js-settle-loan-btn').forEach((btn) => btn.addEventListener('click', () => openReceivableSettleModalById(btn.dataset.loanId)));
    }
    if (document.getElementById('receivable-total-display')) document.getElementById('receivable-total-display').textContent = 'Total Due: ' + formatMoney(rec.dueSum);
    if (document.getElementById('receivable-due-count-badge')) document.getElementById('receivable-due-count-badge').textContent = `${rec.dueCnt} Due`;

    const pay = buildRows(loanTakenRecords, 'payable', 'text-rose-400', 'bg-rose-500 hover:bg-rose-400 text-white', 'Pay', 'payable');
    if (payBody) {
        payBody.innerHTML = pay.html.length ? pay.html.join('') : '<tr><td colspan="7" class="py-4 text-center text-slate-400 text-xs">No Payable records found.</td></tr>';
        payBody.querySelectorAll('.js-loan-cb').forEach((cb) => cb.addEventListener('change', () => updateDeleteCounter('btn-delete-payable', 'count-del-payable', ".loan-row-cb[data-cat='payable']")));
        payBody.querySelectorAll('.js-settle-loan-btn').forEach((btn) => btn.addEventListener('click', () => openPayableSettleModalById(btn.dataset.loanId)));
    }
    if (document.getElementById('payable-total-display')) document.getElementById('payable-total-display').textContent = 'Total Due: ' + formatMoney(pay.dueSum);
    if (document.getElementById('payable-due-count-badge')) document.getElementById('payable-due-count-badge').textContent = `${pay.dueCnt} Due`;

    updateDeleteCounter('btn-delete-receivable', 'count-del-receivable', ".loan-row-cb[data-cat='receivable']");
    updateDeleteCounter('btn-delete-payable', 'count-del-payable', ".loan-row-cb[data-cat='payable']");
}

function renderMarketExpensesTable() {
    const tbody = document.getElementById('daily-expenses-body') || document.getElementById('marketExpenseList');
    if (!tbody) return;
    if (!marketExpenses?.length) {
        tbody.innerHTML = '<tr><td colspan="5" class="py-4 text-center text-slate-400 text-xs">No daily expenses recorded.</td></tr>';
        updateDeleteCounter('btn-delete-expenses', 'count-del-expenses', '.expense-row-cb');
        return;
    }
    tbody.innerHTML = marketExpenses.map((m) => {
        const safeId = sanitizeSafeId(m.id || '');
        const d = escapeHtml(formatDisplayDate(m.income_expense_date || m.expense_date || m.date));
        const desc = escapeHtml(m.income_expense_description || m.description || m.desc || '');
        const amt = Number(m.income_expense_amount ?? m.amount ?? 0) || 0;
        const st = normalizeStatusLabel(m.income_expense_status ?? m.status ?? 'Paid');
        return `
            <tr class="text-slate-200 hover:bg-navy-850/60">
                <td class="py-2 pl-2.5 pr-1 row-select-cb"><input type="checkbox" class="expense-row-cb js-exp-cb accent-rose-500" value="${escapeHtml(safeId)}" /></td>
                <td class="py-2 px-2 font-mono text-xs text-slate-400 whitespace-nowrap hidden sm:table-cell">${d}</td>
                <td class="py-2 px-2 font-semibold text-xs break-words max-w-[130px] sm:max-w-none">${desc}</td>
                <td class="py-2 px-2 font-mono text-xs text-rose-400 font-bold whitespace-nowrap">${formatMoney(amt)}</td>
                <td class="py-2 pl-1.5 pr-2 text-right whitespace-nowrap">
                    <button type="button" data-exp-id="${escapeHtml(safeId)}" class="js-toggle-exp-btn ${st === 'Paid' ? 'bg-emerald-950 text-emerald-400 border-emerald-700/50' : 'bg-amber-950 text-amber-400 border-amber-700/50'} border px-1.5 py-0.5 rounded text-[10px] sm:text-[11px] font-bold cursor-pointer">${escapeHtml(st)}</button>
                </td>
            </tr>
        `;
    }).join('');
    tbody.querySelectorAll('.js-exp-cb').forEach((cb) => cb.addEventListener('change', () => updateDeleteCounter('btn-delete-expenses', 'count-del-expenses', '.expense-row-cb')));
    tbody.querySelectorAll('.js-toggle-exp-btn').forEach((btn) => btn.addEventListener('click', () => toggleMarketStatus(btn.dataset.expId)));
    updateDeleteCounter('btn-delete-expenses', 'count-del-expenses', '.expense-row-cb');
}

/* =========================================================================
 * FORM SUBMIT & DELETE HANDLERS
 * ========================================================================= */
async function handleIncomeExpenseSubmit(e) {
    if (e?.preventDefault) e.preventDefault();
    const selectVal = document.getElementById('ie-type')?.value;
    const rawType = selectVal || document.getElementById('incomeEntryType')?.value || window.__currentIEModalType || 'income';
    const normalizedType = normalizeIEEntryType(rawType);
    const typeLabel = normalizedType === 'expense' ? 'Expense' : normalizedType === 'invest' ? 'Invest' : 'Income';

    const date = sanitizeDateInput(document.getElementById('ie-date')?.value);
    const amount = sanitizePositiveAmount(document.getElementById('ie-amount')?.value);
    const desc = sanitizeTextInput(document.getElementById('ie-description')?.value || '', 200);
    if (!desc || !amount) { showToast('সঠিক Amount এবং Description দিন।', 'warn'); return; }

    const res = await callBackendApi('save_income_expense', { type: normalizedType, date, desc, amount, status: 'Paid' });
    if (res?.success) {
        setIEModalType('income');
        await completeModalAndRefreshAll('modal-income-expense', {
            toastMessage: `${typeLabel} এন্ট্রি ডাটাবেজে সংরক্ষিত হয়েছে!`
        });
    } else showToast(res?.message || 'এন্ট্রি সংরক্ষণ ব্যর্থ হয়েছে।', 'error');
}

async function handleLoanEntrySubmit(e) {
    if (e?.preventDefault) e.preventDefault();
    const rawDir = (document.getElementById('loan-direction')?.value || 'receivable').toLowerCase();
    const direction = rawDir === 'payable' ? 'payable' : 'receivable';
    const status = document.getElementById('loan-status')?.value === 'Paid' ? 'Paid' : 'Due';
    const personName = sanitizeTextInput(document.getElementById('loan-description')?.value || '', 160);
    const amount = sanitizePositiveAmount(document.getElementById('loan-amount')?.value);
    const entryDate = sanitizeDateInput(document.getElementById('loan-date')?.value);
    if (!personName || !amount) { showToast('Description এবং সঠিক Amount দিন।', 'warn'); return; }

    const res = await callBackendApi('save_loan', { direction, status, person_name: personName, amount, entry_date: entryDate });
    if (res?.success) {
        await completeModalAndRefreshAll('modal-loan-entry', {
            toastMessage: 'লোন রেকর্ড ডাটাবেজে সংরক্ষিত হয়েছে!'
        });
    } else showToast(res?.message || 'লোন এন্ট্রি সংরক্ষণ ব্যর্থ হয়েছে।', 'error');
}

async function handleDailyExpenseSubmit(e) {
    if (e?.preventDefault) e.preventDefault();
    const date = sanitizeDateInput(document.getElementById('dexp-date')?.value);
    const amount = sanitizePositiveAmount(document.getElementById('dexp-amount')?.value);
    const desc = sanitizeTextInput(document.getElementById('dexp-description')?.value || '', 200);
    const status = normalizeStatusLabel(document.getElementById('dexp-status')?.value || 'Paid');
    if (!desc || !amount) { showToast('সঠিক Amount এবং Description দিন।', 'warn'); return; }

    const res = await callBackendApi('save_market_expense', { expense_date: date, description: desc, amount, status });
    if (res?.success) {
        await completeModalAndRefreshAll('modal-daily-expense', {
            toastMessage: status === 'Due' ? 'Due expense Payable লিস্টে যুক্ত হয়েছে।' : 'দৈনিক খরচ সংরক্ষিত হয়েছে!'
        });
    } else showToast(res?.message || 'খরচ সংরক্ষণ ব্যর্থ হয়েছে।', 'error');
}

function openReceivableSettleModalById(id) {
    const cleanId = sanitizeSafeId(id);
    const item = loanGivenRecords.find((x) => String(x.id) === cleanId);
    if (!item) return;
    resetModalInputs('modal-receivable-settle');
    if (document.getElementById('rec-settle-id')) document.getElementById('rec-settle-id').value = cleanId;
    if (document.getElementById('rec-settle-desc')) document.getElementById('rec-settle-desc').textContent = item.loan_records_description || item.person_name || 'Party';
    if (document.getElementById('rec-settle-principal')) document.getElementById('rec-settle-principal').textContent = formatMoney(item.loan_records_amount ?? item.amount ?? 0);
    if (document.getElementById('rec-settle-date')) document.getElementById('rec-settle-date').value = new Date().toISOString().split('T')[0];
    if (document.getElementById('rec-settle-extra')) document.getElementById('rec-settle-extra').value = '0';
    openModal('modal-receivable-settle');
}

function openPayableSettleModalById(id) {
    const cleanId = sanitizeSafeId(id);
    const item = loanTakenRecords.find((x) => String(x.id) === cleanId);
    if (!item) return;
    resetModalInputs('modal-payable-settle');
    if (document.getElementById('pay-settle-id')) document.getElementById('pay-settle-id').value = cleanId;
    if (document.getElementById('pay-settle-desc')) document.getElementById('pay-settle-desc').textContent = item.loan_records_description || item.person_name || 'Party';
    if (document.getElementById('pay-settle-principal')) document.getElementById('pay-settle-principal').textContent = formatMoney(item.loan_records_amount ?? item.amount ?? 0);
    if (document.getElementById('pay-settle-source')) document.getElementById('pay-settle-source').textContent = item.loan_records_source || 'Ledger';
    if (document.getElementById('pay-settle-date')) document.getElementById('pay-settle-date').value = new Date().toISOString().split('T')[0];
    if (document.getElementById('pay-settle-extra')) document.getElementById('pay-settle-extra').value = '0';
    openModal('modal-payable-settle');
}

async function handleReceivableSettleSubmit(e) {
    if (e?.preventDefault) e.preventDefault();
    const extra = sanitizeNonNegativeAmount(document.getElementById('rec-settle-extra')?.value ?? 0);
    if (extra === null) { showToast('সঠিক Extra Amount দিন।', 'warn'); return; }
    const res = await callBackendApi('settle_loan', {
        id: sanitizeSafeId(document.getElementById('rec-settle-id')?.value || ''),
        status: 'Paid',
        settled_date: sanitizeDateInput(document.getElementById('rec-settle-date')?.value),
        extra_amount: extra
    });
    if (res?.success) {
        await completeModalAndRefreshAll('modal-receivable-settle', {
            toastMessage: 'Receivable সেটেল সম্পন্ন হয়েছে!'
        });
    } else showToast(res?.message || 'সেটেলমেন্ট ব্যর্থ হয়েছে।', 'error');
}

async function handlePayableSettleSubmit(e) {
    if (e?.preventDefault) e.preventDefault();
    const extra = sanitizeNonNegativeAmount(document.getElementById('pay-settle-extra')?.value ?? 0);
    if (extra === null) { showToast('সঠিক Extra Amount দিন।', 'warn'); return; }
    const res = await callBackendApi('settle_loan', {
        id: sanitizeSafeId(document.getElementById('pay-settle-id')?.value || ''),
        status: 'Paid',
        settled_date: sanitizeDateInput(document.getElementById('pay-settle-date')?.value),
        extra_amount: extra
    });
    if (res?.success) {
        await completeModalAndRefreshAll('modal-payable-settle', {
            toastMessage: 'Payable সেটেল সম্পন্ন হয়েছে!'
        });
    } else showToast(res?.message || 'সেটেলমেন্ট ব্যর্থ হয়েছে।', 'error');
}

async function toggleMarketStatus(id) {
    const cleanId = sanitizeSafeId(id);
    if (!cleanId) return;
    const cur = marketExpenses.find((m) => String(m.id) === cleanId);
    const nextStatus = normalizeStatusLabel(cur?.income_expense_status ?? cur?.status ?? 'Due') === 'Paid' ? 'Due' : 'Paid';
    const res = await callBackendApi('update_income_expense_status', { id: cleanId, status: nextStatus });
    if (res?.success) {
        await completeModalAndRefreshAll(null, {
            toastMessage: `স্ট্যাটাস ${nextStatus} আপডেট হয়েছে!`
        });
    } else showToast(res?.message || 'স্ট্যাটাস আপডেট ব্যর্থ হয়েছে।', 'error');
}

async function deleteSelectedIncomes() {
    const ids = Array.from(document.querySelectorAll('.income-row-cb:checked')).map((cb) => sanitizeSafeId(cb.value)).filter(Boolean);
    if (!ids.length) return;
    const res = await callBackendApi('delete_income_entries', { ids });
    if (res?.success) {
        await loadAllDatabaseRecords();
        openIncomeListModal();
        broadcastDashboardSync();
        showToast('নির্বাচিত Income মুছে ফেলা হয়েছে।');
    } else {
        showToast(res?.message || 'Income মুছে ফেলতে সমস্যা হয়েছে।', 'error');
    }
}

async function deleteSelectedInvests() {
    const ids = Array.from(document.querySelectorAll('.invest-row-cb:checked')).map((cb) => sanitizeSafeId(cb.value)).filter(Boolean);
    if (!ids.length) return;
    const res = await callBackendApi('delete_invest_entries', { ids, type: 'invest' });
    if (res?.success) {
        await loadAllDatabaseRecords();
        openInvestListModal();
        broadcastDashboardSync();
        showToast('নির্বাচিত Invest মুছে ফেলা হয়েছে।');
    } else {
        showToast(res?.message || 'Invest মুছে ফেলতে সমস্যা হয়েছে।', 'error');
    }
}

async function deleteSelectedLoans(category) {
    const safeCat = category === 'payable' ? 'payable' : 'receivable';
    const ids = Array.from(document.querySelectorAll(`.loan-row-cb[data-cat="${safeCat}"]:checked`)).map((cb) => sanitizeSafeId(cb.value)).filter(Boolean);
    if (!ids.length) return;
    const res = await callBackendApi('delete_loan_entries', { category: safeCat, ids });
    if (res?.success) {
        await completeModalAndRefreshAll(null, {
            toastMessage: 'নির্বাচিত Loan মুছে ফেলা হয়েছে।'
        });
    } else {
        showToast(res?.message || 'Loan মুছে ফেলতে সমস্যা হয়েছে।', 'error');
    }
}

async function deleteSelectedExpenses() {
    const ids = Array.from(document.querySelectorAll('.expense-row-cb:checked')).map((cb) => sanitizeSafeId(cb.value)).filter(Boolean);
    if (!ids.length) return;
    const res = await callBackendApi('delete_market_expenses', { ids });
    if (res?.success) {
        await completeModalAndRefreshAll(null, {
            toastMessage: 'নির্বাচিত Expense মুছে ফেলা হয়েছে।'
        });
    } else {
        showToast(res?.message || 'Expense মুছে ফেলতে সমস্যা হয়েছে।', 'error');
    }
}

function openIncomeListModal() {
    const tbody = document.getElementById('income-list-modal-body');
    if (tbody) {
        const incomes = incomeExpenseRecords.filter((r) => String(r.income_expense_type || r.entry_type || 'Income').toLowerCase() === 'income');
        tbody.innerHTML = !incomes.length
            ? '<tr><td colspan="4" class="py-4 text-center text-slate-400">No income entries found.</td></tr>'
            : incomes.map((r) => {
                const safeId = sanitizeSafeId(r.id || '');
                return `
                    <tr>
                        <td class="py-2 pl-3 pr-1"><input type="checkbox" class="income-row-cb js-inc-cb accent-emerald-500" value="${escapeHtml(safeId)}" /></td>
                        <td class="py-2 px-2.5 font-mono text-xs whitespace-nowrap">${escapeHtml(formatDisplayDate(r.income_expense_date || r.entry_date))}</td>
                        <td class="py-2 px-2.5">${escapeHtml(r.income_expense_description || r.description || '')}</td>
                        <td class="py-2 pl-2.5 pr-3 text-right font-bold text-emerald-400 whitespace-nowrap">${formatMoney(r.income_expense_amount ?? r.amount ?? 0)}</td>
                    </tr>
                `;
            }).join('');
        tbody.querySelectorAll('.js-inc-cb').forEach((cb) => cb.addEventListener('change', () => updateDeleteCounter('btn-delete-incomes', 'count-del-incomes', '.income-row-cb')));
    }
    updateDeleteCounter('btn-delete-incomes', 'count-del-incomes', '.income-row-cb');
    openModal('modal-income-list');
}

function openInvestListModal() {
    const tbody = document.getElementById('invest-list-modal-body');
    if (tbody) {
        const invests = (incomeExpenseRecords || []).filter((r) => {
            const t = String(r.income_expense_type || r.entry_type || '').trim().toLowerCase();
            return t === 'invest' || t === 'investment';
        });
        tbody.innerHTML = !invests.length
            ? '<tr><td colspan="4" class="py-4 text-center text-slate-400">No invest entries found.</td></tr>'
            : invests.map((r) => {
                const safeId = sanitizeSafeId(r.id || '');
                return `
                    <tr>
                        <td class="py-2 pl-3 pr-1"><input type="checkbox" class="invest-row-cb js-inv-cb accent-rose-500 cursor-pointer" value="${escapeHtml(safeId)}" /></td>
                        <td class="py-2 px-2.5 font-mono text-xs whitespace-nowrap">${escapeHtml(formatDisplayDate(r.income_expense_date || r.entry_date || r.date))}</td>
                        <td class="py-2 px-2.5">${escapeHtml(r.income_expense_description || r.description || r.desc || '')}</td>
                        <td class="py-2 pl-2.5 pr-3 text-right font-bold text-sky-400 whitespace-nowrap">${formatMoney(r.income_expense_amount ?? r.amount ?? 0)}</td>
                    </tr>
                `;
            }).join('');
        tbody.querySelectorAll('.js-inv-cb').forEach((cb) => cb.addEventListener('change', updateInvestDeleteCounter));
    }
    updateInvestDeleteCounter();
    openModal('modal-invest-list');
}

/* =========================================================================
 * LOT (Mobile Banking SMS Modal), SELL & VALIDITY (Mobile Banking SMS Modal)
 * ========================================================================= */
function renderLotSummaryUI(summary) {
    const s = normalizePricingSummary(summary || {});
    latestLotSummary = s;
    if (document.getElementById('lotWalletBalanceText')) document.getElementById('lotWalletBalanceText').textContent = formatMoney(s.walletBalance);
    if (document.getElementById('lotSubTotalText')) document.getElementById('lotSubTotalText').textContent = formatMoney(s.baseTotal);
    if (document.getElementById('lotDiscountText')) document.getElementById('lotDiscountText').textContent = `- ${formatMoney(s.discountTotal)} (${s.discountPct}%)`;
    if (document.getElementById('lotSubtotalAfterDiscText')) document.getElementById('lotSubtotalAfterDiscText').textContent = formatMoney(s.subtotal);
    if (document.getElementById('lotWalletDeductText')) document.getElementById('lotWalletDeductText').textContent = '- ' + formatMoney(s.walletDeducted);
    if (document.getElementById('lotVatText')) document.getElementById('lotVatText').textContent = `+ ${formatMoney(s.vatAmount)} (${s.vatPct}%)`;
    if (document.getElementById('lotNetTotalText')) document.getElementById('lotNetTotalText').textContent = formatMoney(s.payableAmount);
}

function openBuyLotModal() {
    resetModalInputs('buyLotModal');
    latestLotSummary = null;
    populatePricingSelectsFromConfig(activePricingConfig);
    if (document.getElementById('generatedLotNumber')) document.getElementById('generatedLotNumber').textContent = 'LT-' + Math.floor(1000 + Math.random() * 9000);
    openModal('buyLotModal');
    calculateLotPrice();
}

function closeBuyLotModal() {
    resetModalInputs('buyLotModal');
    latestLotSummary = null;
    closeModal('buyLotModal');
}

async function calculateLotPrice() {
    const qty = Math.max(1, parseInt(document.getElementById('lotQuantitySelect')?.value, 10) || 10);
    const useWallet = Boolean(document.getElementById('useLotWalletCheckbox')?.checked);
    const res = await callBackendApi('preview_lot_purchase', { quantity: qty, use_coupon_wallet: useWallet });
    if (res?.success && res.summary) {
        if (res.pricing_config) {
            activePricingConfig = res.pricing_config;
            populatePricingSelectsFromConfig(activePricingConfig);
        }
        renderLotSummaryUI(res.summary);
    } else {
        renderLotSummaryUI(computeFallbackLotSummary(qty, useWallet));
    }
}

async function handleCashPayLot() {
    const lotNo = sanitizeSafeId(document.getElementById('generatedLotNumber')?.textContent || '');
    const qty = Math.max(1, parseInt(document.getElementById('lotQuantitySelect')?.value, 10) || 10);
    const useWallet = Boolean(document.getElementById('useLotWalletCheckbox')?.checked);
    if (!lotNo) { showToast('Lot ID পাওয়া যায়নি।', 'warn'); return; }

    await calculateLotPrice();
    const amount = roundClientMoney(latestLotSummary?.payableAmount ?? 0);

    return openMobileBankingFlowModal({
        contextType: 'BUY_LOT',
        netPayable: amount,
        meta: { lot_id: lotNo, quantity: qty },
        onSubmit: async (mfsPayload) => {
            showSmsSubmitBanner(
                'lotGatewayStatusBox',
                'মোবাইল ব্যাংকিং SMS তথ্য সাবমিট হয়েছে — লট প্রসেস হচ্ছে।',
                mfsPayload.trx_id
            );

            const res = await callBackendApi('buy_lot', {
                lot_id: lotNo,
                quantity: qty,
                use_coupon_wallet: useWallet,
                payment_method: SIGMA_MOBILE_BANKING_CONFIG.label,
                mobile_banking: true,
                sms_verified: true,
                mfs_channel: mfsPayload.mfs_channel,
                sender_mobile: mfsPayload.sender_mobile,
                sms_text: mfsPayload.sms_text,
                trx_id: mfsPayload.trx_id
            });
            if (res?.success) {
                const createdCount = Number(res.created_count ?? (Array.isArray(res.data) ? res.data.length : qty));
                await completeModalAndRefreshAll('buyLotModal', {
                    resetCart: true,
                    toastMessage: `${SIGMA_MOBILE_BANKING_CONFIG.label} — ${lotNo} লটের ${createdCount}টি আইডি যুক্ত হয়েছে!`
                });
            } else {
                showToast(res?.message || 'লট ক্রয় ব্যর্থ হয়েছে।', 'error');
            }
            return res;
        }
    });
}

function setLotPasswordDisplay(passwordValue = '') {
    const pwEl = document.getElementById('lotPassword');
    if (!pwEl) return;
    const cleanPw = String(passwordValue ?? '');
    if ('value' in pwEl) {
        if (pwEl.type === 'password') pwEl.type = 'text';
        pwEl.value = cleanPw;
    } else {
        pwEl.textContent = cleanPw || 'Password will show here';
    }
}

function renderLotInventory() {
    const compId = String(resolveCompositeUserId() || '').trim().toLowerCase();
    const inStock = accountsMasterRecords.filter((a) => {
        const ownerLower = String(a.owner_id || '').trim().toLowerCase();
        return (compId ? ownerLower === compId : true) &&
            String(a.status || '').toLowerCase() === 'in_stock';
    });
    if (document.getElementById('availableLotIdsCount')) document.getElementById('availableLotIdsCount').textContent = String(inStock.length);
    const listEl = document.getElementById('lotInventorySummaryList');
    const selectEl = document.getElementById('sellLotIdSelect');
    if (!inStock.length) {
        if (listEl) listEl.innerHTML = '<p class="text-slate-500">No In_Stock IDs available.</p>';
        if (selectEl) selectEl.innerHTML = '<option value="">No Stock Available</option>';
        setLotPasswordDisplay('');
        return;
    }
    if (listEl) listEl.innerHTML = inStock.map((i) => `<div class="flex justify-between items-center bg-[#131822] px-2 py-1 rounded border border-slate-800"><span class="text-amber-400 font-mono">${escapeHtml(i.lot_id)} • ${escapeHtml(i.user_name || i.user_id)}</span><span class="text-emerald-400 font-bold">In_Stock</span></div>`).join('');
    if (selectEl) {
        const applySelectedLotPassword = () => {
            const selectedId = sanitizeSafeId(selectEl.value || '');
            const opt = selectEl.options[selectEl.selectedIndex];
            const matchedRecord = inStock.find((rec) => String(rec.id) === selectedId);
            const pw = matchedRecord?.password ?? opt?.dataset?.password ?? '';
            setLotPasswordDisplay(pw);
        };

        selectEl.innerHTML = inStock.map((i) => `<option value="${escapeHtml(sanitizeSafeId(i.id))}" data-password="${escapeHtml(i.password || '')}">${escapeHtml(i.lot_id)} - ${escapeHtml(i.user_name || i.user_id)}</option>`).join('');
        if (!selectEl.value && inStock[0]) {
            selectEl.value = sanitizeSafeId(inStock[0].id);
        }
        selectEl.onchange = applySelectedLotPassword;
        applySelectedLotPassword();
    }
}

function openSellLicenseModal() {
    resetModalInputs('sellLicenseModal');
    renderLotInventory();
    syncFixedCouponUI(getCurrentFixedCouponCode());
    openModal('sellLicenseModal');
}

function closeSellLicenseModal() {
    resetModalInputs('sellLicenseModal');
    closeModal('sellLicenseModal');
}

async function handleSellNewIdSubmit(e) {
    if (e?.preventDefault) e.preventDefault();
    const soldId = sanitizeSafeId(document.getElementById('sellLotIdSelect')?.value || '');
    const buyerName = sanitizeTextInput(document.getElementById('sellBuyerName')?.value || '', 120);
    const buyerMobile = sanitizeTextInput(document.getElementById('sellBuyerMobile')?.value || '', 25);
    const buyerEmail = sanitizeTextInput(document.getElementById('sellBuyerEmail')?.value || '', 150);
    const couponCode = sanitizeTextInput(getCurrentFixedCouponCode() || document.getElementById('sellCouponCodeInput')?.value || '', 32);

    if (!soldId || !buyerName || !isValidPhone(buyerMobile) || !isValidEmail(buyerEmail)) {
        showToast('সব তথ্য সঠিকভাবে দিন (সঠিক মোবাইল ও ইমেইল আবশ্যক)।', 'warn');
        return;
    }

    const res = await callBackendApi('process_id_sale_cashback', {
        sold_item_id: soldId,
        coupon_code: couponCode,
        buyer_name: buyerName,
        buyer_mobile: buyerMobile,
        buyer_email: buyerEmail
    });
    if (res?.success) {
        await completeModalAndRefreshAll('sellLicenseModal', {
            toastMessage: res.message || 'আইডি বিক্রি ও ক্যাশব্যাক সফল হয়েছে!'
        });
    } else showToast(res?.message || 'আইডি বিক্রি ব্যর্থ হয়েছে।', 'error');
}

function openBuyValidityModal() {
    populatePricingSelectsFromConfig(activePricingConfig);
    setFullScreenValidityModalMode(isValidityExpiredSession);
    openModal('buyValidityModal');
    refreshValiditySummaryDisplay(validityCart);
}

function closeBuyValidityModal() {
    if (isValidityExpiredSession || window.__SIGMA_LOCKED_BY_VALIDITY) return;
    resetModalInputs('buyValidityModal');
    closeModal('buyValidityModal');
}

function addValidityToCart() {
    const rawVal = document.getElementById('validityPlanDropdown')?.value || '30';
    const parsedNum = Math.max(1, parseInt(rawVal, 10) || 30);
    const days = parsedNum >= 30 ? parsedNum : parsedNum * 30;
    const months = Math.max(1, Math.round(days / 30));

    const found = validityCart.find((i) => i.days === days);
    if (found) found.qty += 1;
    else validityCart.push({ months, days, qty: 1 });
    refreshValiditySummaryDisplay(validityCart);
}

function removeValidityCartItem(idx) {
    validityCart.splice(idx, 1);
    refreshValiditySummaryDisplay(validityCart);
}

async function refreshValiditySummaryDisplay(items = validityCart) {
    const box = document.getElementById('validityCartItems');
    const useWallet = Boolean(document.getElementById('useCouponWalletCheckbox')?.checked);
    const res = await callBackendApi('preview_validity_cart', { items: items || [], use_coupon_wallet: useWallet });
    if (!res?.success) {
        if (!res?.expired) showToast(res?.message || 'হিসাব লোড করা যায়নি।', 'error');
        return null;
    }

    if (res.pricing_config) {
        activePricingConfig = res.pricing_config;
        populatePricingSelectsFromConfig(activePricingConfig);
    }

    const s = normalizePricingSummary(res.summary || {});
    latestValiditySummary = s;
    if (document.getElementById('validityWalletBalanceText')) document.getElementById('validityWalletBalanceText').textContent = formatMoney(s.walletBalance);

    if (!items?.length) {
        if (box) box.innerHTML = `<p class="text-slate-500 text-center py-2">Cart is empty. Select a plan &amp; click Add.</p>`;
        ['validityBasePriceText', 'validityDiscountText', 'validitySubtotalText', 'validityWalletDeductText', 'validityVatText', 'validityPayableText'].forEach((id) => {
            if (document.getElementById(id)) document.getElementById(id).textContent = (id.includes('Discount') || id.includes('Deduct') ? '- ' : '') + formatMoney(0);
        });
        if (document.getElementById('validityTotalDaysText')) document.getElementById('validityTotalDaysText').textContent = '0 Days';
        return s;
    }

    if (box && Array.isArray(s.items)) {
        box.innerHTML = s.items.map((it, idx) => `
            <div class="flex items-center justify-between bg-[#0f172a] border border-slate-800 rounded-lg px-2.5 py-1.5">
                <div><span class="font-semibold text-white">${escapeHtml(it.days)} Days</span><span class="text-slate-400"> × ${escapeHtml(it.qty)}</span>${it.discountPct > 0 ? `<span class="ml-1 text-[11px] text-emerald-400">(-${escapeHtml(it.discountPct)}%)</span>` : ''}</div>
                <div class="flex items-center gap-2"><span class="font-mono text-slate-200">${formatMoney(it.subtotal)}</span><button type="button" data-cart-idx="${idx}" class="js-rm-validity-btn text-rose-400 font-bold cursor-pointer">×</button></div>
            </div>
        `).join('');
        box.querySelectorAll('.js-rm-validity-btn').forEach((btn) => btn.addEventListener('click', () => removeValidityCartItem(Number(btn.dataset.cartIdx))));
    }

    if (document.getElementById('validityTotalDaysText')) document.getElementById('validityTotalDaysText').textContent = `${s.totalDays || 0} Days`;
    if (document.getElementById('validityBasePriceText')) document.getElementById('validityBasePriceText').textContent = formatMoney(s.baseTotal);
    if (document.getElementById('validityDiscountText')) document.getElementById('validityDiscountText').textContent = '- ' + formatMoney(s.discountTotal);
    if (document.getElementById('validitySubtotalText')) document.getElementById('validitySubtotalText').textContent = formatMoney(s.subtotal);
    if (document.getElementById('validityWalletDeductText')) document.getElementById('validityWalletDeductText').textContent = '- ' + formatMoney(s.walletDeducted);
    if (document.getElementById('validityVatText')) document.getElementById('validityVatText').textContent = `+ ${formatMoney(s.vatAmount)} (${s.vatPct}%)`;
    if (document.getElementById('validityPayableText')) document.getElementById('validityPayableText').textContent = formatMoney(s.payableAmount);
    syncValidityPendingUI(s.pendingDays || 0, s.approvalStatus || 'NONE');
    return s;
}

async function handleCashPayValidity() {
    if (!validityCart.length) { showToast('কার্টে অন্তত একটি প্ল্যান যোগ করুন।', 'warn'); return; }

    const latest = await refreshValiditySummaryDisplay(validityCart);
    const payableNum = roundClientMoney(latest?.payableAmount ?? latestValiditySummary?.payableAmount ?? 0);
    const useWallet = Boolean(document.getElementById('useCouponWalletCheckbox')?.checked);

    return openMobileBankingFlowModal({
        contextType: 'BUY_VALIDITY',
        netPayable: payableNum,
        meta: { items: validityCart },
        onSubmit: async (mfsPayload) => {
            showSmsSubmitBanner(
                'validityGatewayStatusBox',
                'মোবাইল ব্যাংকিং SMS তথ্য সাবমিট হয়েছে — ভ্যালিডিটি রিকোয়েস্ট পাঠানো হচ্ছে।',
                mfsPayload.trx_id
            );

            const res = await callBackendApi('buy_validity', {
                items: validityCart,
                use_coupon_wallet: useWallet,
                mobile_banking: true,
                sms_verified: true,
                mfs_channel: mfsPayload.mfs_channel,
                sender_mobile: mfsPayload.sender_mobile,
                sms_text: mfsPayload.sms_text,
                trx_id: mfsPayload.trx_id,
                payment_method: SIGMA_MOBILE_BANKING_CONFIG.label
            });
            if (res?.success) {
                validityCart = [];
                latestValiditySummary = null;
                const pendingDays = Number(res.summary?.pendingDays || res.request?.days_requested || 0);
                const approvalStatus = res.summary?.approvalStatus || 'Admin Approval';
                syncValidityPendingUI(pendingDays, approvalStatus);

                if (isValidityExpiredSession || res.awaiting_validity_approval) {
                    showWaitForAdminApprovalFullScreen(pendingDays, approvalStatus);
                } else {
                    await completeModalAndRefreshAll('buyValidityModal', { resetCart: true });
                }
                showToast(`${SIGMA_MOBILE_BANKING_CONFIG.label} — Wait for Admin Approval।`, 'warn');
            } else {
                showToast(res?.message || 'Validity extension failed.', 'error');
            }
            return res;
        }
    });
}

function openBalanceTransferModal() {
    resetModalInputs('balanceTransferModal');
    openModal('balanceTransferModal');
}

function closeBalanceTransferModal() {
    resetModalInputs('balanceTransferModal');
    closeModal('balanceTransferModal');
}

async function handleBalanceTransferSubmit(e) {
    if (e?.preventDefault) e.preventDefault();
    const recipientId = sanitizeTextInput(document.getElementById('transferRecipientId')?.value || '', 64);
    const amount = sanitizePositiveAmount(document.getElementById('transferAmount')?.value, 10000000);
    if (!recipientId || !amount) { showToast('সঠিক Recipient ID এবং Amount দিন।', 'warn'); return; }

    const res = await callBackendApi('balance_transfer', {
        recipient_id: recipientId,
        amount
    });
    if (res?.success) {
        await completeModalAndRefreshAll('balanceTransferModal', {
            toastMessage: res.message || 'ব্যালেন্স ট্রান্সফার সফল হয়েছে!'
        });
    } else showToast(res?.message || 'ব্যালেন্স ট্রান্সফার ব্যর্থ হয়েছে।', 'error');
}

async function refreshSingleLicensePreview() {
    const res = await callBackendApi('preview_single_license', {});
    if (res?.pricing_config) {
        activePricingConfig = res.pricing_config;
    }
    const s = normalizePricingSummary(res?.summary || {
        baseTotal: 100,
        discountTotal: 0,
        discountPct: 0,
        subtotal: 100,
        vatAmount: 0,
        vatPct: 0,
        payableAmount: 100
    }, 0);
    latestSingleSummary = s;
    if (document.getElementById('singleBasePriceText')) document.getElementById('singleBasePriceText').textContent = formatMoney(s.baseTotal);
    if (document.getElementById('singleDiscountText')) document.getElementById('singleDiscountText').textContent = `- ${formatMoney(s.discountTotal)} (${s.discountPct}%)`;
    if (document.getElementById('singleSubtotalText')) document.getElementById('singleSubtotalText').textContent = formatMoney(s.subtotal);
    if (document.getElementById('singleVatText')) document.getElementById('singleVatText').textContent = `+ ${formatMoney(s.vatAmount)} (${s.vatPct}%)`;
    if (document.getElementById('singlePayableText')) document.getElementById('singlePayableText').textContent = formatMoney(s.payableAmount);
    return s;
}

function openBuyLicenseLandingModal() {
    resetModalInputs('buyLicenseLandingModal');
    openModal('buyLicenseLandingModal');
    refreshSingleLicensePreview();
}

function closeBuyLicenseLandingModal() {
    resetModalInputs('buyLicenseLandingModal');
    closeModal('buyLicenseLandingModal');
}

async function handleLandingBuySubmit(e) {
    if (e?.preventDefault) e.preventDefault();
    const name = sanitizeTextInput(document.getElementById('landingBuyerName')?.value || '', 120);
    const mobile = sanitizeTextInput(document.getElementById('landingBuyerMobile')?.value || '', 25);
    const email = sanitizeTextInput(document.getElementById('landingBuyerEmail')?.value || '', 150);

    if (!name || !isValidPhone(mobile) || !isValidEmail(email)) {
        showToast('নাম, মোবাইল এবং ইমেইল সঠিকভাবে দিন।', 'warn');
        return;
    }

    const preview = await refreshSingleLicensePreview();
    const result = await handleNewLicenseSmsPayment({
        source: 'mobile_banking_new_license',
        buyer_name: name,
        buyer_mobile: mobile,
        buyer_email: email,
        amount: preview.payableAmount
    });

    if (result?.cancelled) return;

    if (result?.success && result?.accounts_master_created !== false && result?.user_id) {
        await completeModalAndRefreshAll('buyLicenseLandingModal', {
            reloadData: false,
            toastMessage: `${SIGMA_MOBILE_BANKING_CONFIG.label} — নতুন সিঙ্গেল লাইসেন্স (${result.user_id}) রিকোয়েস্ট জমা হয়েছে!`
        });
    } else {
        showToast(result?.message || 'নতুন সিঙ্গেল লাইসেন্স তৈরি করা যায়নি।', 'error');
    }
}

function openAddDeviceModal() {
    resetModalInputs('addDeviceModal');
    openModal('addDeviceModal');
}

function closeAddDeviceModal() {
    resetModalInputs('addDeviceModal');
    closeModal('addDeviceModal');
}

async function handleAddDeviceSubmit(e) {
    if (e?.preventDefault) e.preventDefault();
    const devName = sanitizeTextInput(document.getElementById('deviceNameInput')?.value || '', 80);
    if (!devName) { showToast('ডিভাইসের নাম দিন।', 'warn'); return; }
    if (activeDevices < 2) {
        activeDevices++;
        if (document.getElementById('activeDeviceCount')) document.getElementById('activeDeviceCount').textContent = String(activeDevices);
        await completeModalAndRefreshAll('addDeviceModal', {
            reloadData: false,
            toastMessage: 'নতুন ডিভাইস যুক্ত হয়েছে!'
        });
    } else showToast('সর্বোচ্চ ২টি ডিভাইস যুক্ত করা যাবে!', 'warn');
}

/* =========================================================================
 * CHAT & CASH MEMO (FRONTEND CALCULATOR MODE)
 * ========================================================================= */
function openMyChatModal() {
    exitIndividualChat();
    const searchInput = document.getElementById('chatUserSearchInput');
    if (searchInput) searchInput.value = '';
    const resultsBox = document.getElementById('chatSearchResultsContainer');
    if (resultsBox) {
        resultsBox.innerHTML = '';
        resultsBox.classList.add('hidden');
    }
    renderUniversalMessages();
    openModal('myChatModal');
}

function handleChatUserSearch() {
    const input = document.getElementById('chatUserSearchInput');
    const resultsBox = document.getElementById('chatSearchResultsContainer');
    if (!input || !resultsBox) return;

    const query = sanitizeTextInput(input.value || '', 64).toLowerCase();
    if (!query) {
        resultsBox.innerHTML = '';
        resultsBox.classList.add('hidden');
        return;
    }

    const matched = accountsMasterRecords.filter((u) => {
        const uname = String(u.user_name || '').toLowerCase();
        const uid = String(u.user_id || '').toLowerCase();
        const isSelf = (u.user_name || u.user_id) === currentUserName;
        return !isSelf && (uname.includes(query) || uid.includes(query));
    });

    resultsBox.classList.remove('hidden');
    if (!matched.length) {
        resultsBox.innerHTML = '<span class="text-[11px] text-slate-400 px-1">কোনো ম্যাচিং ID পাওয়া যায়নি।</span>';
        return;
    }

    resultsBox.innerHTML = matched.slice(0, 12).map((u) => {
        const targetId = sanitizeTextInput(u.user_name || u.user_id || '', 64);
        return `
            <button type="button" data-partner="${escapeHtml(targetId)}" class="js-open-dm-btn bg-[#131822] hover:bg-indigo-950/70 border border-indigo-500/40 rounded-lg px-2.5 py-1 flex items-center space-x-1.5 cursor-pointer">
                <span class="w-2 h-2 bg-emerald-400 rounded-full"></span>
                <span class="text-xs font-bold text-slate-100">${escapeHtml(targetId)}</span>
            </button>
        `;
    }).join('');

    resultsBox.querySelectorAll('.js-open-dm-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            openIndividualChat(btn.dataset.partner);
            input.value = '';
            resultsBox.innerHTML = '';
            resultsBox.classList.add('hidden');
        });
    });
}

function renderUniversalMessages() {
    const box = document.getElementById('universalChatBox');
    if (!box) return;
    box.innerHTML = universalMessages.map((m) => {
        const isMe = m.user_name === currentUserName || m.user_id === currentUserName;
        const sender = escapeHtml(m.user_name || m.user_id || 'User');
        const msg = escapeHtml(m.message);
        return `<div class="flex flex-col ${isMe ? 'items-end' : 'items-start'}"><span class="text-[10px] text-slate-400 mb-0.5 font-semibold">${isMe ? 'You (' + sender + ')' : sender}</span><div class="${isMe ? 'bg-emerald-600 text-slate-950 font-semibold' : 'bg-[#131822] text-slate-200 border border-slate-800'} px-3 py-2 rounded-2xl max-w-[82%] break-words">${msg}</div></div>`;
    }).join('');
    box.scrollTop = box.scrollHeight;
}

async function sendUniversalMessage(e) {
    if (e?.preventDefault) e.preventDefault();
    const input = document.getElementById('universalMsgInput');
    const text = sanitizeTextInput(input?.value || '', 1000);
    if (!text) return;
    const res = await callBackendApi('send_chat', { channel: 'Public_Forum', message: text });
    if (res?.success) {
        universalMessages.push({ user_name: currentUserName, message: text });
        if (input) input.value = '';
        renderUniversalMessages();
    } else {
        showToast(res?.message || 'মেসেজ পাঠানো যায়নি।', 'error');
    }
}

async function openIndividualChat(partnerName) {
    const cleanPartner = sanitizeTextInput(partnerName || '', 64);
    if (!cleanPartner) return;
    activePrivatePartner = cleanPartner;
    document.getElementById('universalChatView')?.classList.add('hidden');
    document.getElementById('individualChatView')?.classList.remove('hidden');
    document.getElementById('chatBackBtn')?.classList.remove('hidden');
    if (document.getElementById('activeChatPartnerName')) document.getElementById('activeChatPartnerName').textContent = cleanPartner;

    const channel = 'Support_Forum';
    const res = await callBackendApi('fetch_chats', { channel });
    if (res?.success && Array.isArray(res.messages)) {
        privateMessagesMap[cleanPartner] = res.messages;
    }
    renderIndividualMessages();
}

function exitIndividualChat() {
    activePrivatePartner = null;
    document.getElementById('individualChatView')?.classList.add('hidden');
    document.getElementById('universalChatView')?.classList.remove('hidden');
    document.getElementById('chatBackBtn')?.classList.add('hidden');
}

function renderIndividualMessages() {
    if (!activePrivatePartner) return;
    const box = document.getElementById('individualChatBox');
    if (!box) return;
    const msgs = privateMessagesMap[activePrivatePartner] || [];
    box.innerHTML = msgs.map((m) => {
        const isMe = m.user_name === currentUserName || m.user_id === currentUserName;
        const sender = escapeHtml(m.user_name || m.user_id);
        const msg = escapeHtml(m.message);
        return `<div class="flex flex-col ${isMe ? 'items-end' : 'items-start'}"><span class="text-[10px] text-slate-400 mb-0.5 font-semibold">${isMe ? 'You' : sender}</span><div class="${isMe ? 'bg-indigo-600 text-white font-medium' : 'bg-[#131822] text-slate-200 border border-slate-800'} px-3 py-2 rounded-2xl max-w-[82%] break-words">${msg}</div></div>`;
    }).join('');
    box.scrollTop = box.scrollHeight;
}

async function sendIndividualMessage(e) {
    if (e?.preventDefault) e.preventDefault();
    if (!activePrivatePartner) return;
    const input = document.getElementById('individualMsgInput');
    const text = sanitizeTextInput(input?.value || '', 1000);
    if (!text) return;
    const channel = 'Support_Forum';
    const res = await callBackendApi('send_chat', { channel, message: `[To: ${activePrivatePartner}] ${text}` });
    if (res?.success) {
        if (!privateMessagesMap[activePrivatePartner]) privateMessagesMap[activePrivatePartner] = [];
        privateMessagesMap[activePrivatePartner].push({ user_name: currentUserName, message: `[To: ${activePrivatePartner}] ${text}` });
        if (input) input.value = '';
        renderIndividualMessages();
    } else {
        showToast(res?.message || 'মেসেজ পাঠানো যায়নি।', 'error');
    }
}

function openCashMemoModal() {
    currentMemoNumber = '';
    openModal('cashMemoModal');
}

function openSettingsModal() { openModal('settingsModal'); }

function toggleAccountsSection() {
    const c = document.getElementById('accountsSectionContainer');
    if (!c) return;
    c.classList.toggle('hidden');
    if (document.getElementById('accountsToggleText')) document.getElementById('accountsToggleText').textContent = c.classList.contains('hidden') ? 'Show Accounts' : 'Hide Accounts';
    notifyParentFrameHeight();
}

function copyCouponCode() {
    const code = getCurrentFixedCouponCode() || document.getElementById('userCouponCode')?.textContent || '';
    if (code && navigator.clipboard) navigator.clipboard.writeText(code);
    showToast('Coupon Copied!');
}

function lockBusinessSetup() {
    document.getElementById('memoHeaderConfig')?.setAttribute('readonly', true);
    document.getElementById('memoFooterConfig')?.setAttribute('readonly', true);
    showToast('বিজনেস সেটআপ লক করা হয়েছে!');
}

function addProductToMemoCart() {
    const desc = sanitizeTextInput(document.getElementById('memoProdDesc')?.value || '', 140);
    const qty = parseInt(document.getElementById('memoProdQty')?.value, 10);
    const rate = sanitizeNonNegativeAmount(document.getElementById('memoProdRate')?.value ?? 0);
    if (!desc || !Number.isFinite(qty) || qty < 1 || qty > 100000 || rate === null) {
        showToast('সঠিক Item Description, Qty এবং Rate দিন।', 'warn');
        return;
    }
    currentMemoNumber = '';
    memoCart.push({ desc, qty, rate, total: Math.round(qty * rate * 100) / 100 });
    renderMemoCart();
}

function renderMemoCart() {
    const tbody = document.getElementById('memoCartTableBody');
    if (!tbody) return;
    let grand = 0;
    tbody.innerHTML = memoCart.map((item, idx) => {
        grand += item.total;
        return `<tr><td class="py-1.5 px-2 text-slate-300">${escapeHtml(item.desc)}</td><td class="py-1.5 px-1 text-center">${escapeHtml(item.qty)}</td><td class="py-1.5 px-1 text-right whitespace-nowrap">৳ ${escapeHtml(item.rate)}</td><td class="py-1.5 px-2 text-right text-emerald-400 font-bold whitespace-nowrap">৳ ${escapeHtml(item.total)}</td><td class="py-1.5 px-1 text-center text-rose-400 cursor-pointer js-rm-memo-item" data-idx="${idx}">×</td></tr>`;
    }).join('');
    tbody.querySelectorAll('.js-rm-memo-item').forEach((cell) => {
        cell.addEventListener('click', () => {
            memoCart.splice(Number(cell.dataset.idx), 1);
            currentMemoNumber = '';
            renderMemoCart();
        });
    });
    if (document.getElementById('memoCartGrandTotal')) document.getElementById('memoCartGrandTotal').textContent = formatMoney(grand);
}

function buildMemoSnapshotHtml() {
    const headerRaw = sanitizeTextInput(document.getElementById('memoHeaderConfig')?.value || 'Sigma PhD™', 160);
    const footerRaw = sanitizeTextInput(document.getElementById('memoFooterConfig')?.value || '', 160);
    const custNameRaw = sanitizeTextInput(document.getElementById('memoCustomerName')?.value || '', 100);
    const custMobRaw = sanitizeTextInput(document.getElementById('memoCustomerMobile')?.value || '', 20);
    const memoDateIso = new Date().toISOString().split('T')[0];

    if (!currentMemoNumber) {
        currentMemoNumber = generateCalculatorMemoNumber(headerRaw || 'SIGMAPHD', memoDateIso);
    }

    const header = escapeHtml(headerRaw || 'Sigma PhD™');
    const footer = escapeHtml(footerRaw);
    const custName = escapeHtml(custNameRaw);
    const custMob = escapeHtml(custMobRaw);
    const memoNoEsc = escapeHtml(currentMemoNumber);
    const grand = memoCart.reduce((acc, i) => acc + i.total, 0);

    return {
        memoNo: currentMemoNumber,
        grandTotal: grand,
        html: `
            <div style="text-align:center;border-bottom:2px solid #333;padding-bottom:10px;margin-bottom:15px;">
                <h2 style="margin:0;font-size:20px;font-weight:bold;">${header}</h2>
                <h3 style="margin:8px 0 0;font-size:14px;background:#eee;display:inline-block;padding:2px 20px;border-radius:4px;">CASH MEMO</h3>
                <div style="margin-top:6px;font-size:12px;font-family:monospace;font-weight:bold;">Memo No: ${memoNoEsc}</div>
            </div>
            <div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:15px;">
                <div><strong>Customer:</strong> ${custName || '-'}<br><strong>Mobile:</strong> ${custMob || '-'}</div>
                <div style="text-align:right;"><strong>Memo No:</strong> ${memoNoEsc}<br><strong>Date:</strong> ${escapeHtml(formatDisplayDate(memoDateIso))}</div>
            </div>
            <table style="width:100%;border-collapse:collapse;font-size:13px;margin-bottom:20px;">
                <thead>
                    <tr style="background:#f1f5f9;border-bottom:1px solid #cbd5e1;">
                        <th style="padding:8px;text-align:left;">Item</th>
                        <th style="padding:8px;text-align:center;">Qty</th>
                        <th style="padding:8px;text-align:right;">Rate</th>
                        <th style="padding:8px;text-align:right;">Total</th>
                    </tr>
                </thead>
                <tbody>${memoCart.map((i) => `<tr style="border-bottom:1px solid #e2e8f0;"><td style="padding:8px;">${escapeHtml(i.desc)}</td><td style="padding:8px;text-align:center;">${escapeHtml(i.qty)}</td><td style="padding:8px;text-align:right;">৳ ${escapeHtml(i.rate)}</td><td style="padding:8px;text-align:right;font-weight:bold;">৳ ${escapeHtml(i.total)}</td></tr>`).join('')}</tbody>
            </table>
            <div style="text-align:right;font-size:15px;font-weight:bold;margin-bottom:30px;">Grand Total: ৳ ${grand.toFixed(2)}</div>
            <div style="text-align:center;font-size:11px;color:#64748b;border-top:1px dashed #cbd5e1;padding-top:8px;">${footer}</div>
        `
    };
}

function openA4PdfPreview() {
    const snap = buildMemoSnapshotHtml();
    const box = document.getElementById('a4PdfContentBox');
    if (box) {
        box.innerHTML = snap.html;
    }
    closeModal('cashMemoModal');
    openModal('a4PdfPreviewModal');
}

function saveMemoToDevice() {
    const snap = buildMemoSnapshotHtml();
    const safeFileName = String(snap.memoNo || 'cash-memo').replace(/[^a-zA-Z0-9_-]+/g, '-') + '.html';

    const fullHtmlDocument = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Cash Memo - ${escapeHtml(snap.memoNo)}</title>
  <style>
    body { font-family: Arial, sans-serif; padding: 24px; color: #0f172a; background: #ffffff; max-width: 780px; margin: 0 auto; }
    @media print { body { padding: 0; } }
  </style>
</head>
<body>
  ${snap.html}
  <script>window.onload = function () { setTimeout(() => window.print(), 250); };<\/script>
</body>
</html>`;

    try {
        const blob = new Blob([fullHtmlDocument], { type: 'text/html;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = safeFileName;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1500);
    } catch (_) {}

    memoCart = [];
    currentMemoNumber = '';
    renderMemoCart();
    resetModalInputs('cashMemoModal');
    showToast(`ক্যাশ মেমো (${snap.memoNo}) ডিভাইসে সেভ/ডাউনলোড হয়েছে!`);
    closeModal('a4PdfPreviewModal');
}

function printMemoPdf() {
    const snap = buildMemoSnapshotHtml();
    const area = document.getElementById('a4MemoPrintArea');
    const box = document.getElementById('a4PdfContentBox');
    if (box && !box.innerHTML.trim()) {
        box.innerHTML = snap.html;
    }
    if (area) {
        area.innerHTML = (box && box.innerHTML.trim()) ? box.innerHTML : snap.html;
        area.classList.remove('hidden');
    }
    closeModal('a4PdfPreviewModal');
    window.print();
    if (area) area.classList.add('hidden');
    currentMemoNumber = '';
}

/* =========================================================================
 * PASSWORD CHANGE & LISTENERS
 * ========================================================================= */
function openUserPassModal() {
    resetModalInputs('userPassModal');
    if (document.getElementById('modalAutoEmail')) document.getElementById('modalAutoEmail').textContent = sessionStorage.getItem('buyer_email') || 'N/A';
    if (document.getElementById('newUsernameInput')) document.getElementById('newUsernameInput').value = sessionStorage.getItem('user_name') || currentUserName || '';
    if (document.getElementById('userPassModal')) document.getElementById('userPassModal').style.display = 'flex';
}

function closeUserPassModal() {
    resetModalInputs('userPassModal');
    if (document.getElementById('userPassModal')) document.getElementById('userPassModal').style.display = 'none';
}

async function submitUserPasswordChange() {
    const newUsername = sanitizeTextInput(document.getElementById('newUsernameInput')?.value || '', 64);
    const oldPassword = String(document.getElementById('oldPasswordInput')?.value || '').trim();
    const newPassword = String(document.getElementById('newPasswordInput')?.value || '').trim();
    const confirmPassword = String(document.getElementById('confirmPasswordInput')?.value || '').trim();
    if (!oldPassword || !newPassword || newPassword.length < 6 || newPassword !== confirmPassword) {
        alert('পাসওয়ার্ড যাচাই করে আবার দিন (কমপক্ষে ৬ অক্ষর এবং মিল থাকতে হবে)।');
        return;
    }

    const res = await callBackendApi('user_password_change', { new_username: newUsername, old_password: oldPassword, new_password: newPassword });
    if (res?.success) {
        alert(res.message);
        handleLogOut();
    } else alert(res?.message || 'পরিবর্তন ব্যর্থ হয়েছে!');
}

function wireEmailOtpDomEvents() {
    const sendBtn = document.getElementById('sendEmailOtpBtn') || document.getElementById('requestEmailOtpBtn');
    const verifyBtn = document.getElementById('verifyEmailOtpBtn') || document.getElementById('confirmEmailOtpBtn');
    const openEmailBtn = document.getElementById('openEmailChangeModalBtn') || document.getElementById('changeEmailBtn');

    if (sendBtn && !sendBtn.dataset.otpBound) {
        sendBtn.dataset.otpBound = '1';
        sendBtn.addEventListener('click', () => requestEmailChangeOtp());
    }
    if (verifyBtn && !verifyBtn.dataset.otpBound) {
        verifyBtn.dataset.otpBound = '1';
        verifyBtn.addEventListener('click', () => verifyEmailChangeOtp());
    }
    if (openEmailBtn && !openEmailBtn.dataset.otpBound) {
        openEmailBtn.dataset.otpBound = '1';
        openEmailBtn.addEventListener('click', () => openEmailChangeModal());
    }
}

window.addEventListener('message', (event) => {
    if (!event.origin || event.origin !== TRUSTED_ORIGIN) return;
    const data = event.data;
    if (!data || data.channel !== BRIDGE_CHANNEL) return;
    if (data.type === 'SET_USER_SCOPE') {
        const nextId = sanitizeSafeId(data.payload?.composite_user_id || data.compositeUserId || '');
        const nextUser = sanitizeTextInput(data.payload?.user_name || '', 64);
        const nextBal = data.payload?.wallet_balance;
        const nextEmail = sanitizeTextInput(data.payload?.buyer_email || '', 150);

        if (nextUser) {
            currentUserName = nextUser;
            if (document.getElementById('currentLoggedInUser')) {
                document.getElementById('currentLoggedInUser').textContent = nextUser;
            }
        }
        if (nextEmail && isValidEmail(nextEmail)) {
            syncAccountEmailState(nextEmail);
        }
        if (nextBal !== undefined && nextBal !== null && Number.isFinite(Number(nextBal))) {
            currentWalletBalance = Number(nextBal);
            syncAccountWidgetsUI();
        }
        if (nextId) {
            syncCompositeIdToIframe(nextId);
            if (
                document.getElementById('monthly-summary-body') ||
                document.getElementById('monthlyRowsContainer') ||
                document.getElementById('receivable-list-body') ||
                document.getElementById('daily-expenses-body') ||
                document.getElementById('walletBalanceText')
            ) {
                loadAllDatabaseRecords();
            }
        }
    } else if (data.type === 'REQUEST_USER_SCOPE') {
        const activeId = resolveCompositeUserId();
        if (activeId) syncCompositeIdToIframe(activeId);
    } else if (data.type === 'TOAST' && data.message) {
        showToast(data.message, data.variant || 'success');
    } else if (data.type === 'LOGOUT') {
        handleLogOut();
    }
});

window.addEventListener('DOMContentLoaded', () => {
    wireEmailOtpDomEvents();
    const today = new Date().toISOString().split('T')[0];
    ['incomeDate', 'loanDate', 'marketDate', 'settleDate', 'ie-date', 'loan-date', 'dexp-date', 'smsSendingDateInput'].forEach((id) => {
        const el = document.getElementById(id);
        if (el && !el.value) el.value = today;
    });

    try {
        currentUserId = sanitizeTextInput(sessionStorage.getItem('user_id') || localStorage.getItem('user_id') || '', 64);
        const cachedCoupon = sanitizeTextInput(
            sessionStorage.getItem('sigma_fixed_coupon_code') || localStorage.getItem('sigma_fixed_coupon_code') || '',
            32
        );
        if (cachedCoupon || currentUserId) {
            syncFixedCouponUI(cachedCoupon || computeFixedCouponCode(currentUserId));
        }
    } catch (_) {}

    const initialCompId = resolveCompositeUserId();
    if (initialCompId && getSessionToken()) {
        syncCompositeIdToIframe(initialCompId);
        if (document.getElementById('monthly-summary-body') || document.getElementById('receivable-list-body') || document.getElementById('daily-expenses-body')) {
            loadAllDatabaseRecords();
        }
    }
    renderMemoCart();
    notifyParentFrameHeight();
});
