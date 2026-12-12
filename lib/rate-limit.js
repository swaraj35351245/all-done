const crypto = require('crypto');
const { createClient } = require('redis');

// Fixed-window counter. INCR + EXPIRE run atomically inside Redis so concurrent
// requests (and multiple server instances) share one accurate count.
const HIT_SCRIPT = "local c=redis.call('INCR',KEYS[1]) if c==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end return {c,redis.call('TTL',KEYS[1])}";

let client = null;
let warnedFallback = false;
const memory = new Map();

if (process.env.REDIS_URL) {
  client = createClient({
    url: process.env.REDIS_URL,
    socket: { connectTimeout: 5000, reconnectStrategy: retries => Math.min(retries * 250, 5000) },
  });
  client.on('error', err => console.error('[rate-limit] Redis error:', err.message));
  client.connect().catch(err => console.error('[rate-limit] Redis connection failed:', err.message));
}

function keyFor(bucket, identifier) {
  // Identifiers such as emails are hashed so Redis never stores personal data.
  const digest = crypto.createHash('sha256').update(String(identifier).toLowerCase()).digest('hex').slice(0, 32);
  return `galaxia:rl:${bucket}:${digest}`;
}

function memoryHit(key, windowSeconds) {
  const now = Date.now();
  let entry = memory.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + windowSeconds * 1000 };
    memory.set(key, entry);
  }
  entry.count += 1;
  if (memory.size > 50000) {
    for (const [k, v] of memory) if (v.resetAt <= now) memory.delete(k);
  }
  return { count: entry.count, ttl: Math.ceil((entry.resetAt - now) / 1000) };
}

async function hit(bucket, identifier, limit, windowSeconds) {
  const key = keyFor(bucket, identifier);
  let count, ttl;
  if (client && client.isReady) {
    try {
      const result = await client.eval(HIT_SCRIPT, { keys: [key], arguments: [String(windowSeconds)] });
      count = Number(result[0]);
      ttl = Number(result[1]);
    } catch (err) {
      console.error('[rate-limit] Redis command failed, using in-memory fallback:', err.message);
    }
  }
  if (count === undefined) {
    if (!warnedFallback) {
      warnedFallback = true;
      console.warn('[rate-limit] REDIS_URL not connected; using per-process in-memory limits.');
    }
    ({ count, ttl } = memoryHit(key, windowSeconds));
  }
  return { allowed: count <= limit, remaining: Math.max(0, limit - count), retryAfter: Math.max(1, ttl > 0 ? ttl : windowSeconds) };
}

async function reset(bucket, identifier) {
  const key = keyFor(bucket, identifier);
  memory.delete(key);
  if (client && client.isReady) {
    try { await client.del(key); } catch (err) { console.error('[rate-limit] Redis reset failed:', err.message); }
  }
}

module.exports = { hit, reset };
