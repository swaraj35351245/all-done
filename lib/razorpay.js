const crypto = require('crypto');

// Server-only Razorpay client. Keys are read from environment variables and are
// never sent to the browser: participants pay on Razorpay's hosted Payment Link page.
const API_BASE = 'https://api.razorpay.com/v1';

function configured() {
  return Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
}

async function request(method, path, body) {
  if (!configured()) throw new Error('Razorpay is not configured.');
  const auth = Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64');
  const response = await fetch(API_BASE + path, {
    method,
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data?.error?.description || `Razorpay request failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function createPaymentLink({ amountPaise, referenceId, description, customer, callbackUrl, expireBy }) {
  const contact = String(customer.phone || '').replace(/[\s()-]/g, '');
  return request('POST', '/payment_links', {
    amount: amountPaise,
    currency: 'INR',
    accept_partial: false,
    reference_id: referenceId,
    description: description.slice(0, 2000),
    expire_by: expireBy,
    customer: {
      name: String(customer.name || '').slice(0, 100),
      email: String(customer.email || '').slice(0, 160),
      ...(/^\+?\d{10,15}$/.test(contact) ? { contact } : {}),
    },
    notify: { sms: false, email: false },
    reminder_enable: false,
    notes: { reference_id: referenceId },
    callback_url: callbackUrl,
    callback_method: 'get',
  });
}

function fetchPaymentLink(linkId) {
  return request('GET', `/payment_links/${encodeURIComponent(linkId)}`);
}

function cancelPaymentLink(linkId) {
  return request('POST', `/payment_links/${encodeURIComponent(linkId)}/cancel`);
}

function safeEqualHex(expected, supplied) {
  const a = Buffer.from(String(expected), 'utf8');
  const b = Buffer.from(String(supplied || ''), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function verifyLinkSignature({ linkId, referenceId, status, paymentId, signature }) {
  if (!configured() || !linkId || !referenceId || !status || !paymentId || !signature) return false;
  const expected = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${linkId}|${referenceId}|${status}|${paymentId}`)
    .digest('hex');
  return safeEqualHex(expected, signature);
}

function verifyWebhookSignature(rawBody, signature) {
  if (!process.env.RAZORPAY_WEBHOOK_SECRET || !signature) return false;
  const expected = crypto.createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(rawBody).digest('hex');
  return safeEqualHex(expected, signature);
}

module.exports = {
  configured,
  createPaymentLink,
  fetchPaymentLink,
  cancelPaymentLink,
  verifyLinkSignature,
  verifyWebhookSignature,
};
