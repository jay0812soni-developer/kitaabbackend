import Redis from 'ioredis';
import { config } from './config.js';

let redisClient = null;
let redisReady = false;

if (config.redisUrl) {
  const useTls = config.redisUrl.startsWith('rediss://') || config.redisUrl.includes('.upstash.io');
  redisClient = new Redis(config.redisUrl, {
    tls: useTls ? {} : undefined,
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    retryStrategy(times) {
      return Math.min(times * 500, 5000);
    },
  });
  redisClient.on('ready', () => {
    redisReady = true;
    console.log('Redis connected');
  });
  redisClient.on('error', (err) => {
    redisReady = false;
    console.warn('Redis error (using memory fallback):', err.message);
  });
  redisClient.on('close', () => {
    redisReady = false;
  });
}

// Bounded in-memory fallback cache when REDIS_URL is unset or Redis is temporarily offline
const memCache = new Map();
const MAX_MEM_ENTRIES = 500;

function memGet(key) {
  const entry = memCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.exp) {
    memCache.delete(key);
    return null;
  }
  return entry.val;
}

function memSet(key, val, ttlSec) {
  if (memCache.size >= MAX_MEM_ENTRIES) {
    const oldest = memCache.keys().next().value;
    if (oldest !== undefined) memCache.delete(oldest);
  }
  memCache.set(key, { val, exp: Date.now() + ttlSec * 1000 });
}

export function getRedisClient() {
  return redisClient;
}

export function isRedisReady() {
  return Boolean(redisClient && redisReady);
}

export async function redisPing() {
  if (!redisClient) return { configured: false, connected: false };
  const t0 = Date.now();
  try {
    await redisClient.ping();
    return { configured: true, connected: true, latency_ms: Date.now() - t0 };
  } catch {
    return { configured: true, connected: false, latency_ms: Date.now() - t0 };
  }
}

export async function cacheGet(key) {
  if (isRedisReady()) {
    try {
      const raw = await redisClient.get(key);
      return raw ? JSON.parse(raw) : null;
    } catch {
      /* fallback */
    }
  }
  return memGet(key);
}

export async function cacheSet(key, value, ttlSec = 60) {
  memSet(key, value, ttlSec);
  if (isRedisReady()) {
    try {
      await redisClient.set(key, JSON.stringify(value), 'EX', ttlSec);
    } catch {
      /* fallback */
    }
  }
}

export async function cacheDel(key) {
  memCache.delete(key);
  if (isRedisReady()) {
    try {
      await redisClient.del(key);
    } catch {
      /* ignore */
    }
  }
}

export async function cacheDelPrefix(prefix) {
  for (const k of memCache.keys()) {
    if (k.startsWith(prefix)) memCache.delete(k);
  }
  if (isRedisReady()) {
    try {
      let cursor = '0';
      do {
        const [next, keys] = await redisClient.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 100);
        cursor = next;
        if (keys.length) await redisClient.del(...keys);
      } while (cursor !== '0');
    } catch {
      /* ignore */
    }
  }
}
