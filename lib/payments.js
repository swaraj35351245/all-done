const { Pool } = require('pg');
const razorpay = require('./razorpay');
const youpi = require('./youpi');

// Payments live in their own PostgreSQL database (PAYMENTS_DATABASE_URL), separate
// from the website's JSON database. A registration is copied into the website
// database only after the payment provider confirms the full amount was paid.
const LINK_LIFETIME_SECONDS = 20 * 60;

let pool = null;
let schemaReady = null;
const finalizing = new Map();

// PAYMENT_PROVIDER=youpi|razorpay. Without it, YouPI is used when configured.
function provider() {
  const chosen = String(process.env.PAYMENT_PROVIDER || '').toLowerCase();
  if (chosen === 'youpi' || chosen === 'razorpay') return chosen;
  return youpi.configured() ? 'youpi' : 'razorpay';
}

function providerLabel(name = provider()) {
  return name === 'youpi' ? 'YouPI UPI' : 'Razorpay';
}

function configured() {
  if (!process.env.PAYMENTS_DATABASE_URL) return false;
  return provider() === 'youpi' ? youpi.configured() : razorpay.configured();
}

function db() {
  if (!process.env.PAYMENTS_DATABASE_URL) throw new Error('PAYMENTS_DATABASE_URL is not configured.');
  if (!pool) {
    pool = new Pool({ connectionString: process.env.PAYMENTS_DATABASE_URL, max: 5, idleTimeoutMillis: 30000 });
    pool.on('error', err => console.error('[payments] PostgreSQL pool error:', err.message));
  }
  return pool;
}

function ensureSchema() {
  if (!schemaReady) {
    schemaReady = db().query(`
      CREATE TABLE IF NOT EXISTS payment_orders (
        id uuid PRIMARY KEY,
        reference_id text NOT NULL UNIQUE,
        event_id text NOT NULL,
        event_title text NOT NULL,
        email text NOT NULL,
        phone_norm text NOT NULL,
        amount_paise integer NOT NULL CHECK (amount_paise > 0),
        currency text NOT NULL DEFAULT 'INR',
        status text NOT NULL DEFAULT 'created',
        registration jsonb NOT NULL,
        razorpay_link_id text UNIQUE,
        razorpay_payment_id text UNIQUE,
        short_url text,
        note text,
        registration_saved boolean NOT NULL DEFAULT false,
        sheet_synced boolean NOT NULL DEFAULT false,
        expires_at timestamptz NOT NULL,
        paid_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'razorpay';
      ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS youpi_payment_id text UNIQUE;
      ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS youpi_utr text;
      CREATE UNIQUE INDEX IF NOT EXISTS payment_orders_one_open_per_email
        ON payment_orders (event_id, lower(email)) WHERE status = 'created';
      CREATE INDEX IF NOT EXISTS payment_orders_event_phone ON payment_orders (event_id, phone_norm);
      CREATE TABLE IF NOT EXISTS payment_audit (
        id bigserial PRIMARY KEY,
        order_id uuid,
        source text NOT NULL,
        detail jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
      );
    `).catch(err => { schemaReady = null; throw err; });
  }
  return schemaReady;
}

function normPhone(value) {
  return String(value || '').replace(/\D/g, '').slice(-10);
}

async function audit(orderId, source, detail) {
  try {
    await db().query('INSERT INTO payment_audit (order_id, source, detail) VALUES ($1, $2, $3)', [orderId, source, JSON.stringify(detail || {})]);
  } catch (err) {
    console.error('[payments] Audit write failed:', err.message);
  }
}

async function housekeeping() {
  await db().query(`UPDATE payment_orders SET status = 'expired', updated_at = now() WHERE status = 'created' AND expires_at < now()`);
  // Drop the pending form answers of abandoned payments. YouPI payments can be
  // reconciled from a bank statement days later, so their answers are kept longer.
  await db().query(`UPDATE payment_orders SET registration = '{}'::jsonb, updated_at = now()
    WHERE status IN ('expired', 'cancelled', 'failed') AND registration <> '{}'::jsonb
      AND expires_at < now() - CASE WHEN provider = 'youpi' THEN interval '14 days' ELSE interval '1 day' END`);
}

// Postgres advisory lock shared by every server instance. With wait=false a busy
// lock returns `busyValue` instead of waiting.
async function withLock(name, wait, busyValue, fn) {
  const client = await db().connect();
  try {
    if (wait) {
      await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [name]);
    } else {
      const { rows } = await client.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok', [name]);
      if (!rows[0].ok) return busyValue;
    }
    try {
      return await fn();
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [name]).catch(() => {});
    }
  } finally {
    client.release();
  }
}

// The order ID is the browser's idempotency key, so a repeated request finds its
// earlier attempt here and gets the same answer instead of a second payment.
async function existingAttempt(id) {
  const { rows } = await db().query('SELECT status, short_url, expires_at FROM payment_orders WHERE id = $1', [id]);
  const row = rows[0];
  if (!row) return null;
  if (row.status === 'paid' || row.status === 'refund_required') return { alreadyPaid: true };
  if (row.status === 'created' && row.short_url && new Date(row.expires_at) > new Date()) return { paymentUrl: row.short_url, replayed: true };
  if (row.status === 'created') return { status: 409, error: 'Your payment is already being prepared. Please wait a moment.' };
  return { status: 409, error: 'This payment attempt has ended. Please submit the form again.' };
}

// Creates a hosted payment page for a validated registration and returns its URL.
// Nothing is written to the website database here.
async function startCheckout({ record, callbackUrl, youpiReturnUrl }) {
  await ensureSchema();
  return withLock(`checkout:${record.id}`, true, null, async () => {
    const replay = await existingAttempt(record.id);
    if (replay) return replay;
    return createCheckout({ record, callbackUrl, youpiReturnUrl });
  });
}

// Returns true when an earlier open attempt might already have been paid.
async function retireOpenAttempt(row) {
  if (row.provider === 'youpi') {
    if (row.youpi_payment_id) {
      const payment = await youpi.fetchPayment(row.youpi_payment_id).catch(() => null);
      if (!payment || ['PROCESSING', 'OBSERVED_SUCCESS', 'RECONCILED', 'MANUAL_REVIEW', 'SUCCESS'].includes(payment.internalStatus || payment.status)) return true;
    }
  } else if (row.razorpay_link_id) {
    try {
      await razorpay.cancelPaymentLink(row.razorpay_link_id);
    } catch (err) {
      const link = await razorpay.fetchPaymentLink(row.razorpay_link_id).catch(() => null);
      if (!link || link.status === 'paid' || link.status === 'partially_paid') return true;
    }
  }
  await db().query(`UPDATE payment_orders SET status = 'cancelled', note = 'Replaced by a newer attempt', updated_at = now() WHERE id = $1 AND status = 'created'`, [row.id]);
  return false;
}

async function createCheckout({ record, callbackUrl, youpiReturnUrl }) {
  await housekeeping();
  const activeProvider = provider();
  const phone = normPhone(record.phone);
  const amountPaise = Math.round(Number(record.amount) * 100);

  const paid = await db().query(
    `SELECT 1 FROM payment_orders WHERE event_id = $1 AND status IN ('paid', 'refund_required')
       AND (lower(email) = lower($2) OR (phone_norm <> '' AND phone_norm = $3)) LIMIT 1`,
    [record.eventId, record.email, phone],
  );
  if (paid.rowCount) return { status: 409, error: 'A payment for this event has already been completed with this email or phone number.' };

  // Replace any open attempt for the same person so only the latest form details can be paid for.
  const open = await db().query(
    `SELECT id, provider, razorpay_link_id, youpi_payment_id FROM payment_orders WHERE event_id = $1 AND lower(email) = lower($2) AND status = 'created'`,
    [record.eventId, record.email],
  );
  for (const row of open.rows) {
    if (await retireOpenAttempt(row)) {
      return { status: 409, error: 'Your previous payment is still being confirmed. Please wait a few minutes and refresh.' };
    }
  }

  const id = record.id;
  const referenceId = id.replace(/-/g, '');
  const expireBy = Math.floor(Date.now() / 1000) + LINK_LIFETIME_SECONDS;
  try {
    await db().query(
      `INSERT INTO payment_orders (id, reference_id, event_id, event_title, email, phone_norm, amount_paise, registration, expires_at, provider)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, to_timestamp($9), $10)`,
      [id, referenceId, record.eventId, record.eventTitle, record.email, phone, amountPaise, JSON.stringify(record), expireBy, activeProvider],
    );
  } catch (err) {
    if (err.code === '23505') return (await existingAttempt(id)) || { status: 409, error: 'A payment is already being started for this email. Please try again in a moment.' };
    throw err;
  }

  if (activeProvider === 'youpi') return createYoupiCheckout({ id, referenceId, record, amountPaise, returnUrl: youpiReturnUrl });
  return createRazorpayCheckout({ id, referenceId, record, amountPaise, callbackUrl, expireBy });
}

async function failOrder(id, note) {
  await db().query(`UPDATE payment_orders SET status = 'failed', note = $2, updated_at = now() WHERE id = $1`, [id, String(note).slice(0, 300)]);
}

async function createYoupiCheckout({ id, referenceId, record, amountPaise, returnUrl }) {
  let payment;
  try {
    payment = await youpi.createPayment({
      orderId: referenceId,
      amountPaise,
      returnUrl,
      customer: { name: record.name, email: record.email, phone: record.phone },
      description: `${record.eventTitle} registration`,
      idempotencyKey: id,
    });
  } catch (err) {
    await failOrder(id, err.message);
    console.error('[payments] YouPI payment creation failed:', err.status || '', err.code || '', err.message);
    if (err.status === 401 || err.status === 403) {
      return { status: 502, contactOrganiser: true, error: 'The UPI payment gateway rejected the organiser’s merchant credentials, so the payment could not be started. No money has been taken.' };
    }
    if (err.code === 'OBSERVERS_UNHEALTHY') {
      return { status: 503, contactOrganiser: true, error: 'UPI payments are paused because the organiser’s payment-confirmation phone is offline. Please try again later. No money has been taken.' };
    }
    if (err.status === 400 || err.status === 409 || err.status === 500) {
      return { status: 502, contactOrganiser: true, error: 'The UPI payment gateway could not create this payment. The organiser’s gateway settings may need attention. No money has been taken.' };
    }
    return { status: 502, error: 'The UPI payment gateway is not responding right now. Please wait a minute and press the button again. No money has been taken.' };
  }

  if (String(payment.orderId) !== referenceId || Number(payment.amountPaise) !== amountPaise || !payment.paymentId || !youpi.safeCheckoutUrl(payment.checkoutUrl)) {
    await failOrder(id, 'Unexpected YouPI payment response');
    return { status: 502, contactOrganiser: true, error: 'The payment gateway returned an unexpected response, so the payment was not started. No money has been taken.' };
  }
  await db().query(`UPDATE payment_orders SET youpi_payment_id = $2, short_url = $3, updated_at = now() WHERE id = $1`, [id, payment.paymentId, payment.checkoutUrl]);
  await audit(id, 'checkout_created', { provider: 'youpi', paymentId: payment.paymentId, amountPaise });
  return { paymentUrl: payment.checkoutUrl };
}

async function createRazorpayCheckout({ id, referenceId, record, amountPaise, callbackUrl, expireBy }) {
  let link;
  try {
    link = await razorpay.createPaymentLink({
      amountPaise,
      referenceId,
      description: `${record.eventTitle} registration`,
      customer: { name: record.name, email: record.email, phone: record.phone },
      callbackUrl,
      expireBy,
    });
  } catch (err) {
    await failOrder(id, err.message);
    console.error('[payments] Payment link creation failed:', err.status || '', err.message);
    if (err.status === 401 || err.status === 403) {
      return { status: 502, contactOrganiser: true, error: 'The payment gateway (Razorpay) rejected the organiser’s account credentials, so the payment could not be started. No money has been taken.' };
    }
    if (err.status === 400) {
      const detail = /phone|contact/i.test(err.message) ? ' Please check that your contact number is a valid 10-digit mobile number.' : /email/i.test(err.message) ? ' Please check that your email address is correct.' : '';
      return { status: 400, contactOrganiser: !detail, error: `Razorpay could not create the payment with these details.${detail || ' The organiser’s payment settings may need attention.'} No money has been taken.` };
    }
    return { status: 502, error: 'The payment gateway (Razorpay) is not responding right now. Please wait a minute and press the button again. No money has been taken.' };
  }

  if (link.amount !== amountPaise || link.reference_id !== referenceId || !/^https:\/\//.test(String(link.short_url || ''))) {
    await failOrder(id, 'Unexpected payment link response');
    return { status: 502, contactOrganiser: true, error: 'The payment gateway returned an unexpected response, so the payment was not started. No money has been taken.' };
  }
  await db().query(`UPDATE payment_orders SET razorpay_link_id = $2, short_url = $3, updated_at = now() WHERE id = $1`, [id, link.id, link.short_url]);
  await audit(id, 'checkout_created', { provider: 'razorpay', linkId: link.id, amountPaise });
  return { paymentUrl: link.short_url };
}

// Confirms a payment against the provider's API (never trusting the browser or the
// webhook body alone), then hands the stored registration to `commit` exactly once.
// Look up by `linkId` (Razorpay), `youpiPaymentId` (YouPI webhook) or `orderId` (YouPI return).
async function confirmPayment({ linkId, youpiPaymentId, orderId, source }, commit) {
  await ensureSchema();
  let found;
  if (linkId) found = await db().query('SELECT * FROM payment_orders WHERE razorpay_link_id = $1', [linkId]);
  else if (youpiPaymentId) found = await db().query(`SELECT * FROM payment_orders WHERE youpi_payment_id = $1 AND provider = 'youpi'`, [youpiPaymentId]);
  else if (orderId) found = await db().query(`SELECT * FROM payment_orders WHERE id = $1 AND provider = 'youpi'`, [orderId]);
  const order = found?.rows[0];
  if (!order) return { state: 'unknown' };
  if (order.provider === 'youpi' && !order.youpi_payment_id) return { state: 'failed', eventId: order.event_id };

  if (!finalizing.has(order.id)) {
    // In-process map joins duplicate callbacks; the advisory lock blocks a second server instance.
    const run = withLock(`finalize:${order.id}`, false, 'pending', () => finalize(order, source, commit));
    finalizing.set(order.id, run.finally(() => finalizing.delete(order.id)));
  }
  const state = await finalizing.get(order.id);
  return { state, eventId: order.event_id };
}

// Returns { paid, failed, paymentId, detail } from the provider's authoritative record.
async function providerVerdict(order) {
  if (order.provider === 'youpi') {
    const payment = await youpi.fetchPayment(order.youpi_payment_id);
    const status = String(payment.internalStatus || payment.status || '');
    const paid = youpi.acceptedStatuses().has(status)
      && String(payment.paymentId) === order.youpi_payment_id
      && String(payment.orderId) === order.reference_id
      && String(payment.currency || 'INR').toUpperCase() === order.currency
      && Number(payment.amountPaise) === Number(order.amount_paise)
      && ['UPI', 'MANUAL_UPI'].includes(String(payment.method));
    return {
      paid,
      failed: ['FAILED', 'EXPIRED', 'CANCELLED'].includes(status) ? status.toLowerCase() : null,
      paymentId: order.youpi_payment_id,
      detail: { provider: 'youpi', status, settlementState: payment.settlementState, amountPaise: payment.amountPaise },
    };
  }
  const link = await razorpay.fetchPaymentLink(order.razorpay_link_id);
  const paid = link.status === 'paid'
    && link.id === order.razorpay_link_id
    && link.reference_id === order.reference_id
    && link.currency === order.currency
    && Number(link.amount_paid) === Number(order.amount_paise);
  const captured = (link.payments || []).find(p => p && p.status === 'captured') || (link.payments || [])[0];
  return {
    paid,
    failed: ['cancelled', 'expired'].includes(link.status) ? link.status : null,
    paymentId: captured?.payment_id || null,
    detail: { provider: 'razorpay', linkStatus: link.status, amountPaid: link.amount_paid },
  };
}

async function finalize(order, source, commit) {
  const verdict = await providerVerdict(order);
  await audit(order.id, source, verdict.detail);

  if (!verdict.paid) {
    if (verdict.failed) {
      await db().query(`UPDATE payment_orders SET status = $2, updated_at = now() WHERE id = $1 AND status = 'created'`, [order.id, verdict.failed]);
      return 'failed';
    }
    return 'pending';
  }

  await db().query(
    `UPDATE payment_orders SET status = 'paid', razorpay_payment_id = COALESCE(razorpay_payment_id, $2), paid_at = COALESCE(paid_at, now()), updated_at = now()
     WHERE id = $1 AND status IN ('created', 'expired', 'cancelled', 'failed')`,
    [order.id, order.provider === 'razorpay' ? verdict.paymentId : null],
  );

  const current = (await db().query('SELECT * FROM payment_orders WHERE id = $1', [order.id])).rows[0];
  if (current.status === 'refund_required') return 'refund_required';
  if (current.status !== 'paid') return 'pending';
  if (current.registration_saved) return 'success';
  if (!current.registration || !current.registration.id) {
    await db().query(`UPDATE payment_orders SET status = 'refund_required', note = 'Registration details expired before payment was confirmed', updated_at = now() WHERE id = $1`, [order.id]);
    return 'refund_required';
  }

  const record = {
    ...current.registration,
    paymentStatus: 'Paid',
    paymentProvider: providerLabel(current.provider),
    paymentId: (current.provider === 'youpi' ? current.youpi_payment_id : current.razorpay_payment_id) || '',
    paymentLinkId: current.razorpay_link_id || '',
    paidAt: new Date(current.paid_at || Date.now()).toISOString(),
  };
  const outcome = await commit(record);
  if (outcome.saved) {
    await db().query(`UPDATE payment_orders SET registration_saved = true, sheet_synced = $2, updated_at = now() WHERE id = $1`, [order.id, Boolean(outcome.sheetSynced)]);
    return 'success';
  }
  await db().query(`UPDATE payment_orders SET status = 'refund_required', note = $2, updated_at = now() WHERE id = $1`, [order.id, outcome.reason || 'Registration could not be saved']);
  console.error(`[payments] Order ${order.id} paid but not registered (${outcome.reason}). Refund required.`);
  return 'refund_required';
}

module.exports = { configured, provider, providerLabel, startCheckout, confirmPayment };
