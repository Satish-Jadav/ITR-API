import crypto from 'node:crypto';
import type { Context, Next } from 'hono';
import { env } from '../config/env.js';
import { queryDb } from '../config/supabase.js';
import { logger } from '../config/logger.js';

/**
 * Fixed-window rate limiting for login and OTP endpoints.
 *
 * On Vercel each serverless instance has its own memory, so the count is kept in
 * Postgres (table auth_rate_limits) where every instance sees it. If the database
 * can't be reached, the limiter falls back to a per-instance in-memory count
 * rather than letting every request through.
 *
 * Keys are SHA-256 hashed with the bucket name, so no raw IP address or PAN is stored.
 */

export interface RateLimitStore {
  /** Adds one hit and returns the count for the current window. */
  hit(bucket: string, keyHash: string, windowStartMs: number, windowMs: number): Promise<number>;
}

export class MemoryRateLimitStore implements RateLimitStore {
  private counts = new Map<string, { count: number; expiresAt: number }>();

  async hit(bucket: string, keyHash: string, windowStartMs: number, windowMs: number): Promise<number> {
    const now = Date.now();
    if (this.counts.size > 50_000) {
      for (const [k, v] of this.counts) {
        if (v.expiresAt <= now) this.counts.delete(k);
      }
      // Still too big: drop the oldest half instead of growing without bound.
      if (this.counts.size > 50_000) {
        let i = 0;
        const half = this.counts.size / 2;
        for (const k of this.counts.keys()) {
          if (i++ > half) break;
          this.counts.delete(k);
        }
      }
    }
    const id = `${bucket}:${keyHash}:${windowStartMs}`;
    const entry = this.counts.get(id);
    if (entry && entry.expiresAt > now) {
      entry.count += 1;
      return entry.count;
    }
    this.counts.set(id, { count: 1, expiresAt: windowStartMs + windowMs });
    return 1;
  }
}

export class PostgresRateLimitStore implements RateLimitStore {
  async hit(bucket: string, keyHash: string, windowStartMs: number, windowMs: number): Promise<number> {
    const rows = await queryDb<{ hits: number }>(
      `INSERT INTO auth_rate_limits (bucket, key_hash, window_start, expires_at, hits)
       VALUES ($1, $2, to_timestamp($3 / 1000.0), to_timestamp($4 / 1000.0), 1)
       ON CONFLICT (bucket, key_hash, window_start)
       DO UPDATE SET hits = auth_rate_limits.hits + 1
       RETURNING hits`,
      [bucket, keyHash, windowStartMs, windowStartMs + windowMs]
    );
    // Housekeeping: now and then remove expired windows.
    if (Math.random() < 0.01) {
      queryDb(`DELETE FROM auth_rate_limits WHERE expires_at < now() - interval '1 hour'`).catch(() => undefined);
    }
    return Number(rows[0]?.hits ?? 1);
  }
}

const memoryFallback = new MemoryRateLimitStore();
let defaultStore: RateLimitStore =
  process.env.NODE_ENV === 'test' || env.NODE_ENV === 'test' ? memoryFallback : new PostgresRateLimitStore();

/** For tests: swap the store used by limiters created without an explicit one. */
export function setDefaultRateLimitStore(store: RateLimitStore) {
  defaultStore = store;
}

export function hashRateLimitKey(bucket: string, key: string): string {
  return crypto.createHash('sha256').update(`${bucket}\u0000${key}`).digest('hex');
}

export interface RateLimitOptions {
  bucket: string;
  limit: number;
  windowMs: number;
  /** Returns the key to count by, or null to skip this limiter for the request. */
  key: (c: Context) => string | null | Promise<string | null>;
  store?: RateLimitStore;
  message?: string;
}

export function clientIpOf(c: Context): string {
  return (c.get('clientIp') as string | undefined) || 'unknown';
}

export function rateLimit(opts: RateLimitOptions) {
  return async (c: Context, next: Next) => {
    const key = await opts.key(c);
    if (key === null || key === '') return next();

    const now = Date.now();
    const windowStart = now - (now % opts.windowMs);
    const keyHash = hashRateLimitKey(opts.bucket, key);
    const store = opts.store ?? defaultStore;

    let count: number;
    try {
      count = await store.hit(opts.bucket, keyHash, windowStart, opts.windowMs);
    } catch (err) {
      logger.warn(`[RATE LIMIT] store unavailable for ${opts.bucket}, using in-memory count`);
      count = await memoryFallback.hit(opts.bucket, keyHash, windowStart, opts.windowMs);
    }

    const retryAfterSec = Math.max(1, Math.ceil((windowStart + opts.windowMs - now) / 1000));
    c.header('RateLimit-Limit', String(opts.limit));
    c.header('RateLimit-Remaining', String(Math.max(0, opts.limit - count)));
    c.header('RateLimit-Reset', String(retryAfterSec));

    if (count > opts.limit) {
      c.header('Retry-After', String(retryAfterSec));
      return c.json(
        {
          success: false,
          errorCode: 'RATE_LIMITED',
          message: opts.message || 'Too many attempts. Please wait and try again.',
          retryAfterSeconds: retryAfterSec,
        },
        429
      );
    }
    return next();
  };
}

/** Reads one string field from a JSON body without consuming it for later validators. */
export async function jsonField(c: Context, field: string): Promise<string | null> {
  try {
    const body = (await c.req.raw.clone().json()) as Record<string, unknown>;
    const value = body?.[field];
    return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value.trim().toUpperCase() : null;
  } catch {
    return null;
  }
}
