/**
 * SMS service layer (Kavenegar) — official REST API v1.
 *
 * Documentation (kavenegar.com/rest.html):
 *   text message : POST {base}/{API-KEY}/sms/send.json          params: receptor, sender, message
 *   verify/lookup: POST {base}/{API-KEY}/verify/lookup.json     params: receptor, token, token2, token3, template
 *   account info : GET  {base}/{API-KEY}/account/info.json
 *   base         : https://api.kavenegar.com/v1
 *
 * Response envelope: { "return": { "status": 200, "message": "..." }, "entries": [...] }
 * The REAL kavenegar status/message is surfaced verbatim to the panel (prefixed with
 * the status code) plus a short Persian hint — the API key itself is NEVER included
 * in errors, logs or API responses (only a 4-char masked prefix for diagnostics).
 *
 * Everything is configured from the admin panel (SMS panel / Settings), no restart needed:
 *   sms_enabled            فعال | غیرفعال      master switch (off = nothing is sent)
 *   sms_api_key            Kavenegar API key (letters/digits only — auto-extracted if pasted as a URL)
 *   sms_sender             sender line number (plain-text messages)
 *   sms_otp_template       verify/lookup template name for the login code (token = code)
 *   sms_order_new_enabled  customer SMS after an order is placed
 *   sms_order_new_template lookup template  (token = order number, token2 = payable amount)
 *   sms_order_new_text     plain-text alternative, placeholders: {name} {order_number} {total} {shop}
 *   sms_order_admin_enabled / sms_admin_phone / sms_order_admin_text   notify the shop owner
 *   sms_status_enabled     customer SMS when an order status / payment status changes
 *   sms_status_template    lookup template  (token = order number, token2 = status)
 *   sms_status_text        plain-text alternative, placeholders: {name} {order_number} {status} {shop}
 */
import db from '../db/index.js';
import { getSetting } from './helpers.js';

const API = (process.env.SMS_API_BASE || 'https://api.kavenegar.com/v1').replace(/\/+$/, '');
const MASK = '••••';

export const SMS_MASK = MASK;

export function smsEnabled() {
    return getSetting('sms_enabled', 'غیرفعال') === 'فعال' && !!String(getSetting('sms_api_key', '')).trim();
}

/**
 * Validate / normalise a Kavenegar API key.
 * A common mistake is pasting the whole endpoint URL (https://api.kavenegar.com/v1/XXXX/…)
 * — the encoded slashes split the URL route and Kavenegar answers 404 «متد نامشخص است»
 * instead of an auth error. Here the real key is extracted from such values and the
 * format (letters/digits, no spaces) is enforced BEFORE any request is sent.
 */
export function extractApiKey(raw) {
    let v = String(raw ?? '').trim();
    if (!v) return { ok: false, message: 'کلید API کاوه‌نگار تنظیم نشده است — از پنل کاوه‌نگار (تنظیمات حساب ← API) کلید را کپی کنید' };
    if (v.includes('://') || v.includes('/')) {
        // keep the last path segment (works for full endpoint URLs and trailing slashes)
        v = v.split('/').filter(Boolean).pop() || '';
        v = v.trim();
        if (!v) return { ok: false, message: 'کلید API از آدرس کپی‌شده قابل استخراج نیست — فقط خودِ کلید را وارد کنید' };
    }
    v = v.replace(/^["']|["']$/g, '').trim();
    if (!/^[A-Za-z0-9_-]{8,}$/.test(v))
        return { ok: false, message: 'کلید API نامعتبر است — کلید کاوه‌نگار فقط حروف و اعداد است؛ آن را کامل و بدون فاصله یا آدرس کامل کپی کنید' };
    return { ok: true, key: v };
}

/** Masked key for diagnostics — never exposes the real value. */
function maskedKey(key) {
    return key.length > 4 ? `${key.slice(0, 4)}****` : '****';
}

/** Full endpoint URL with the key masked (for logs, never sent to the browser raw). */
function maskedEndpoint(key, path) {
    return `${API}/${maskedKey(key)}/${path}.json`;
}

/**
 * Official kavenegar return.status codes → precise Persian description.
 * Source: kavenegar.com/rest.html «خطاهای احتمالی».
 */
const KAVENEGAR_STATUS_FA = {
    401: 'کلید API نامعتبر است — کلید را از پنل کاوه‌نگار دوباره بررسی و کپی کنید',
    402: 'حساب کاوه‌نگار شما غیرفعال است',
    403: 'کلید شناسایی معتبر نیست یا دسترسی/اعتبار حساب کافی نیست',
    404: 'آدرس متد اشتباه است — معمولاً به این معنی که کلید ذخیره‌شده آدرس کامل کپی شده یا نویسهٔ اضافه دارد',
    405: 'پارامترهای ارسالی نامعتبر است',
    406: 'امکان ارسال از خط موردنظر نیست',
    407: 'خط ارسال‌کننده (sender) نامعتبر است یا متعلق به حساب شما نیست',
    409: 'خط ارسال به حساب شما تعلق ندارد',
    411: 'شمارهٔ گیرنده (receptor) نامعتبر است',
    412: 'حجم متن پیام بیش از حد مجاز است',
    413: 'تعداد گیرنده‌ها بیش از حد مجاز است',
    414: 'نام قالب (template) نامعتبر است',
    416: 'قالب فعال نیست — در پنل کاوه‌نگار تایید/فعال کنید',
    417: 'توکن‌های قالب ناقص یا نامعتبر است',
    418: 'ارسال در این لحظه برای حساب شما امکان‌پذیر نیست',
    419: 'ساختار پارامترها نامعتبر است',
    422: 'IP سرور در لیست مجاز حساب کاوه‌نگار نیست (IP Restriction)',
    426: 'ارسال از این خط برای حساب شما مجاز نیست'
};

function toApiPhone(p) {
    // Kavenegar accepts 09xxxxxxxxx directly.
    return String(p || '').replace(/[^0-9]/g, '');
}

function cleanToken(v) {
    // Lookup tokens must not contain spaces / newlines.
    return String(v == null ? '' : v).replace(/\s+/g, '_').slice(0, 100);
}

function fill(tpl, vars) {
    return String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? String(vars[k]) : m));
}

function writeLog(phone, event, kind, status, response) {
    try {
        db.prepare(`INSERT INTO sms_logs (phone, event, kind, status, response) VALUES (?, ?, ?, ?, ?)`)
            .run(phone, event, kind, status, String(response || '').slice(0, 500));
    } catch (e) { /* logging must never break the request */ }
}

async function callKavenegar(path, params) {
    // 2026-11-28: normalise + validate the key BEFORE calling (a URL-pasted key used
    // to split the route and produce kavenegar 404 «متد نامشخص است»).
    const keyCheck = extractApiKey(getSetting('sms_api_key', ''));
    if (!keyCheck.ok) {
        writeLog('-', 'custom', 'text', 'config_error', keyCheck.message);
        return { ok: false, status: 0, message: keyCheck.message };
    }
    const key = keyCheck.key;
    const endpoint = `${API}/${key}/${path}.json`;
    const body = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') body.append(k, String(v)); });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
        const res = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
            signal: ctrl.signal
        });
        let json = null;
        try { json = await res.json(); } catch (e) { /* non-JSON answer */ }
        if (json && json.return) {
            const status = json.return.status;
            const kmsg = String(json.return.message || '');
            const hint = KAVENEGAR_STATUS_FA[status];
            // Real kavenegar answer first, then a precise hint — but never the API key itself.
            const message = `کاوه‌نگار ${status}: ${kmsg}${hint && hint !== kmsg ? ` (${hint})` : ''}`;
            return { ok: status === 200, status, message, entries: json.entries, endpoint: maskedEndpoint(key, path) };
        }
        // Non-JSON / unexpected answer (proxy, gateway error, …)
        const message = `پاسخ نامعتبر از سرور پیامک — HTTP ${res.status} (مسیر: ${maskedEndpoint(key, path)})`;
        return { ok: false, status: res.status, message, entries: null };
    } catch (e) {
        const message = e && e.name === 'AbortError'
            ? `عدم پاسخ سرور کاوه‌نگار در ۱۲ ثانیه (timeout) — مسیر: ${maskedEndpoint(key, path)}`
            : `خطای شبکه در اتصال به کاوه‌نگار: ${(e && e.message) || 'network error'}`;
        return { ok: false, status: 0, message };
    } finally {
        clearTimeout(timer);
    }
}

/** Plain text through the sender line — POST {base}/{key}/sms/send.json */
export async function sendText(phone, message, event = 'custom') {
    const receptor = toApiPhone(phone);
    if (!/^09\d{9}$/.test(receptor))
        return { ok: false, message: `شماره گیرنده نامعتبر است: «${phone}» — شماره باید با 09 شروع شود` };
    if (!smsEnabled()) { writeLog(receptor, event, 'text', 'skipped', 'sms disabled'); return { ok: false, skipped: true, message: 'سرویس پیامک غیرفعال است' }; }
    const sender = String(getSetting('sms_sender', '')).trim();
    const r = await callKavenegar('sms/send', { receptor, sender, message });
    writeLog(receptor, event, 'text', r.ok ? 'sent' : 'failed', r.message);
    return r;
}

/** Template based message — POST {base}/{key}/verify/lookup.json */
export async function sendTemplate(phone, template, tokens, event = 'custom') {
    const receptor = toApiPhone(phone);
    if (!/^09\d{9}$/.test(receptor))
        return { ok: false, message: `شماره گیرنده نامعتبر است: «${phone}» — شماره باید با 09 شروع شود` };
    if (!smsEnabled()) { writeLog(receptor, event, 'template', 'skipped', 'sms disabled'); return { ok: false, skipped: true, message: 'سرویس پیامک غیرفعال است' }; }
    const tpl = String(template || '').trim();
    if (!tpl) return { ok: false, message: 'نام قالب (template) تنظیم نشده است' };
    const p = { receptor, template: tpl };
    ['token', 'token2', 'token3'].forEach((k, i) => { if (tokens && tokens[i] !== undefined) p[k] = cleanToken(tokens[i]); });
    const r = await callKavenegar('verify/lookup', p);
    writeLog(receptor, event, 'template', r.ok ? 'sent' : 'failed', r.message);
    return r;
}

/** Login code. Returns { ok, message }. */
export async function sendOtp(phone, code) {
    const tpl = String(getSetting('sms_otp_template', '')).trim();
    if (tpl) return sendTemplate(phone, tpl, [code], 'otp');
    const shop = getSetting('site_name', 'فروشگاه');
    return sendText(phone, `${shop}\nکد تایید شما: ${code}`, 'otp');
}

const STATUS_FA = {
    pending: 'در انتظار بررسی', confirmed: 'تایید شده', shipping: 'در حال ارسال', delivered: 'تحویل شده', cancelled: 'لغو شده',
    paid: 'پرداخت شده', failed: 'ناموفق', refunded: 'بازگشت وجه', awaiting_review: 'در انتظار تایید پرداخت'
};
export const statusLabel = (s) => STATUS_FA[s] || s;

function amount(n) { return String(Math.round(Number(n) || 0)); }

/** Fire-and-forget notification after an order is created. */
export function notifyOrderCreated(order) {
    (async () => {
        try {
            if (!smsEnabled()) return;
            const shop = getSetting('site_name', 'فروشگاه');
            const vars = { name: order.customer_name || '', order_number: order.order_number, total: amount(order.total), shop };
            if (getSetting('sms_order_new_enabled', 'غیرفعال') === 'فعال' && order.customer_phone) {
                const tpl = String(getSetting('sms_order_new_template', '')).trim();
                if (tpl) await sendTemplate(order.customer_phone, tpl, [order.order_number, amount(order.total)], 'order_new');
                else await sendText(order.customer_phone,
                    fill(getSetting('sms_order_new_text', '{name} عزیز، سفارش {order_number} با مبلغ {total} تومان در {shop} ثبت شد.'), vars), 'order_new');
            }
            const admin = String(getSetting('sms_admin_phone', '')).trim();
            if (getSetting('sms_order_admin_enabled', 'غیرفعال') === 'فعال' && admin) {
                await sendText(admin, fill(getSetting('sms_order_admin_text', 'سفارش جدید {order_number} از {name} به مبلغ {total} تومان ثبت شد.'), vars), 'order_admin');
            }
        } catch (e) { console.error('[sms] order notify error:', e && e.message); }
    })();
}

/** Fire-and-forget notification when an order's status (or payment status) changes. */
export function notifyOrderStatus(orderId, statusKey) {
    (async () => {
        try {
            if (!smsEnabled() || getSetting('sms_status_enabled', 'غیرفعال') !== 'فعال') return;
            const o = db.prepare(`SELECT order_number, customer_name, customer_phone FROM orders WHERE id = ?`).get(orderId);
            if (!o || !o.customer_phone) return;
            const label = statusLabel(statusKey);
            const shop = getSetting('site_name', 'فروشگاه');
            const tpl = String(getSetting('sms_status_template', '')).trim();
            if (tpl) await sendTemplate(o.customer_phone, tpl, [o.order_number, label], 'order_status');
            else await sendText(o.customer_phone,
                fill(getSetting('sms_status_text', '{name} عزیز، وضعیت سفارش {order_number}: {status} ({shop})'),
                    { name: o.customer_name || '', order_number: o.order_number, status: label, shop }), 'order_status');
        } catch (e) { console.error('[sms] status notify error:', e && e.message); }
    })();
}

/** Remaining credit (Kavenegar account/info). */
export async function accountInfo() {
    if (!String(getSetting('sms_api_key', '')).trim()) return { ok: false, message: 'کلید API وارد نشده است' };
    return callKavenegar('account/info', {});
}
