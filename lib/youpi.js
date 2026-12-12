const crypto = require('crypto');

// Server-only client for a self-hosted YouPI PG gateway (direct UPI, no gateway fee).
// The merchant key and webhook secret never leave the server; participants pay on the
// gateway's hosted checkout page.
const PAID_METHODS = new Set(['UPI', 'MANUAL_UPI']);

function apiBase() {
  return String(process.env.YOUPI_API_URL || '').replace(/\/+$/, '');
}

function configured() {
  return Boolean(apiBase() && process.env.YOUPI_MERCHANT_ID && process.env.YOUPI_MERCHANT_KEY && process.env.YOUPI_WEBHOOK_SECRET);
}

function paymentMethod() {
  const method = String(process.env.YOUPI_PAYMENT_METHOD || 'UPI').toUpperCase();
  return PAID_METHODS.has(method) ? method : 'UPI';
}

// OBSERVED_SUCCESS = the bank alert for this exact amount was seen by the gateway's
// SMS/Gmail observer. RECONCILED = it was also matched against the bank statement.
function acceptedStatuses() {
  return process.env.YOUPI_ACCEPT_OBSERVED === 'true' ? new Set(['RECONCILED', 'OBSERVED_SUCCESS']) : new Set(['RECONCILED']);
}

async function request(method, path, body, headers = {}) {
  if (!configured()) throw new Error('YouPI is not configured.');
  const response = await fetch(apiBase() + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Merchant-Id': process.env.YOUPI_MERCHANT_ID,
      'X-Merchant-Key': process.env.YOUPI_MERCHANT_KEY,
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data?.message || data?.error || `YouPI request failed (${response.status}).`);
    error.status = response.status;
    error.code = data?.code;
    throw error;
  }
  return data;
}

function createPayment({ orderId, amountPaise, returnUrl, customer, description, idempotencyKey }) {
  return request('POST', '/api/v1/payments', {
    orderId,
    amount: (amountPaise / 100).toFixed(2),
    currency: 'INR',
    method: paymentMethod(),
    returnUrl,
    customer: {
      name: String(customer.name || '').slice(0, 100),
      email: String(customer.email || '').slice(0, 160),
      mobileNumber: String(customer.phone || '').replace(/\D/g, '').slice(-10),
    },
    metadata: { description: String(description || '').slice(0, 200), orderId },
  }, { 'Idempotency-Key': idempotencyKey });
}

function fetchPayment(paymentId) {
  return request('GET', `/api/v1/payments/${encodeURIComponent(paymentId)}`);
}

function safeCheckoutUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  } catch {
    return false;
  }
}

function safeEqual(expected, supplied) {
  const a = Buffer.from(String(expected), 'utf8');
  const b = Buffer.from(String(supplied || ''), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Prefers the timestamped V2 signature; falls back to V1 for older gateway builds.
// Replays are harmless because every webhook is re-confirmed against the API.
function verifyWebhookSignature(rawBody, headers) {
  const secret = process.env.YOUPI_WEBHOOK_SECRET;
  if (!secret) return false;
  const v2 = headers['x-gateway-signature-v2'];
  const timestamp = headers['x-gateway-timestamp'];
  if (v2 && timestamp) {
    const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
    return safeEqual(expected, v2);
  }
  const v1 = headers['x-gateway-signature'];
  if (!v1) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return safeEqual(expected, v1);
}

module.exports = {
  configured,
  paymentMethod,
  acceptedStatuses,
  createPayment,
  fetchPayment,
  safeCheckoutUrl,
  verifyWebhookSignature,
};
