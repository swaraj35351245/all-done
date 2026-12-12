const { Pool } = require('pg');
const razorpay = require('./razorpay');

// Payments live in their own PostgreSQL database (PAYMENTS_DATABASE_URL), separate
// from the website's JSON database. A registration is copied into the website
// database only after Razorpay confirms the full amount was paid.
const LINK_LIFETIME_SECONDS = 20 * 60;

let pool = null;
let schemaReady = null;
const finalizing = new Map();

function configured() {
  return Boolean(process.env.PAYMENTS_DATABASE_URL) && razorpay.configured();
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
  // Drop the pending form answers of abandoned payments after a day.
  await db().query(`UPDATE payment_orders SET registration = '{}'::jsonb, updated_at = now()
    WHERE status IN ('expired', 'cancelled', 'failed') AND expires_at < now() - interval '1 day' AND registration <> '{}'::jsonb`);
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

// Creates a Razorpay Payment Link for a validated registration and returns the
// hosted payment URL. Nothing is written to the website database here.
async function startCheckout({ record, callbackUrl }) {
  await ensureSchema();
  return withLock(`checkout:${record.id}`, true, null, async () => {
    const replay = await existingAttempt(record.id);
    if (replay) return replay;
    return createCheckout({ record, callbackUrl });
  });
}

async function createCheckout({ record, callbackUrl }) {
  await housekeeping();
  const phone = normPhone(record.phone);
  const amountPaise = Math.round(Number(record.amount) * 100);

  const paid = await db().query(
    `SELECT 1 FROM payment_orders WHERE event_id = $1 AND status IN ('paid', 'refund_required')
       AND (lower(email) = lower($2) OR (phone_norm <> '' AND phone_norm = $3)) LIMIT 1`,
    [record.eventId, record.email, phone],
  );
  if (paid.rowCount) return { status: 409, error: 'A payment for this event has already been completed with this email or phone number.' };

  // Replace any open link for the same person so only the latest form details can be paid for.
  const open = await db().query(
    `SELECT id, razorpay_link_id FROM payment_orders WHERE event_id = $1 AND lower(email) = lower($2) AND status = 'created'`,
    [record.eventId, record.email],
  );
  for (const row of open.rows) {
    if (row.razorpay_link_id) {
      try {
        await razorpay.cancelPaymentLink(row.razorpay_link_id);
      } catch (err) {
        const link = await razorpay.fetchPaymentLink(row.razorpay_link_id).catch(() => null);
        if (!link || link.status === 'paid' || link.status === 'partially_paid') {
          return { status: 409, error: 'Your previous payment is still being confirmed. Please wait a minute and refresh.' };
        }
      }
    }
    await db().query(`UPDATE payment_orders SET status = 'cancelled', note = 'Replaced by a newer attempt', updated_at = now() WHERE id = $1 AND status = 'created'`, [row.id]);
  }

  const id = record.id;
  const referenceId = id.replace(/-/g, '');
  const expireBy = Math.floor(Date.now() / 1000) + LINK_LIFETIME_SECONDS;
  try {
    await db().query(
      `INSERT INTO payment_orders (id, reference_id, event_id, event_title, email, phone_norm, amount_paise, registration, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, to_timestamp($9))`,
      [id, referenceId, record.eventId, record.eventTitle, record.email, phone, amountPaise, JSON.stringify(record), expireBy],
    );
  } catch (err) {
    if (err.code === '23505') return (await existingAttempt(id)) || { status: 409, error: 'A payment is already being started for this email. Please try again in a moment.' };
    throw err;
  }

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
    await db().query(`UPDATE payment_orders SET status = 'failed', note = $2, updated_at = now() WHERE id = $1`, [id, String(err.message).slice(0, 300)]);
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
    await db().query(`UPDATE payment_orders SET status = 'failed', note = 'Unexpected payment link response', updated_at = now() WHERE id = $1`, [id]);
    return { status: 502, contactOrganiser: true, error: 'The payment gateway returned an unexpected response, so the payment was not started. No money has been taken.' };
  }
  await db().query(`UPDATE payment_orders SET razorpay_link_id = $2, short_url = $3, updated_at = now() WHERE id = $1`, [id, link.id, link.short_url]);
  await audit(id, 'checkout_created', { linkId: link.id, amountPaise });
  return { paymentUrl: link.short_url };
}

// Confirms a payment against Razorpay's API (never trusting the browser alone),
// then hands the stored registration to `commit` exactly once.
async function confirmPayment({ linkId, source }, commit) {
  await ensureSchema();
  const found = await db().query('SELECT * FROM payment_orders WHERE razorpay_link_id = $1', [linkId]);
  const order = found.rows[0];
  if (!order) return { state: 'unknown' };

  if (!finalizing.has(order.id)) {
    // In-process map joins duplicate callbacks; the advisory lock blocks a second server instance.
    const run = withLock(`finalize:${order.id}`, false, 'pending', () => finalize(order, source, commit));
    finalizing.set(order.id, run.finally(() => finalizing.delete(order.id)));
  }
  const state = await finalizing.get(order.id);
  return { state, eventId: order.event_id };
}

async function finalize(order, source, commit) {
  const link = await razorpay.fetchPaymentLink(order.razorpay_link_id);
  await audit(order.id, source, { linkStatus: link.status, amountPaid: link.amount_paid });

  const fullyPaid = link.status === 'paid'
    && link.id === order.razorpay_link_id
    && link.reference_id === order.reference_id
    && link.currency === order.currency
    && Number(link.amount_paid) === Number(order.amount_paise);
  if (!fullyPaid) {
    if (['cancelled', 'expired'].includes(link.status)) {
      await db().query(`UPDATE payment_orders SET status = $2, updated_at = now() WHERE id = $1 AND status = 'created'`, [order.id, link.status]);
      return 'failed';
    }
    return 'pending';
  }

  const captured = (link.payments || []).find(p => p && p.status === 'captured') || (link.payments || [])[0];
  await db().query(
    `UPDATE payment_orders SET status = 'paid', razorpay_payment_id = COALESCE(razorpay_payment_id, $2), paid_at = COALESCE(paid_at, now()), updated_at = now()
     WHERE id = $1 AND status IN ('created', 'expired', 'cancelled', 'failed')`,
    [order.id, captured?.payment_id || null],
  );

  const current = (await db().query('SELECT * FROM payment_orders WHERE id = $1', [order.id])).rows[0];
  if (current.status === 'refund_required') return 'refund_required';
  if (current.status !== 'paid') return 'pending';
  if (current.registration_saved) return 'success';

  const record = {
    ...current.registration,
    paymentStatus: 'Paid',
    paymentId: current.razorpay_payment_id || '',
    paymentLinkId: current.razorpay_link_id,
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

module.exports = { configured, startCheckout, confirmPayment };
