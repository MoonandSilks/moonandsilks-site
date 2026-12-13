import { createHash } from 'node:crypto';
import type { APIContext } from 'astro';
import { sql } from 'drizzle-orm';
import { getDb } from './db/client';

export type RateResult = { ok: boolean; retryAfter: number };

/** Best-effort client IP. On Vercel this comes from the platform-set forwarding headers. */
export function clientIp(ctx: Pick<APIContext, 'request' | 'clientAddress'>): string {
  try {
    if (ctx.clientAddress) return ctx.clientAddress;
  } catch {
    // clientAddress throws when the adapter cannot tell; fall back to headers.
  }
  const h = ctx.request.headers;
  return h.get('x-real-ip') ?? h.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown';
}

/**
 * Fixed-window rate limit stored in Postgres, so it holds across Vercel's serverless instances.
 * The caller id (usually an IP) is hashed, never stored raw. Fails open (allows the request) if the
 * database is unreachable, so a database blip never locks people out; the error is logged.
 */
export async function rateLimit(bucket: string, id: string, limit: number, windowSeconds: number): Promise<RateResult> {
  const key = `${bucket}:${createHash('sha256').update(id).digest('base64url').slice(0, 32)}`;
  const win = sql`make_interval(secs => cast(${windowSeconds} as double precision))`;
  try {
    const db = getDb();
    const rows = await db.execute<{ count: number; retry_after: number }>(sql`
      insert into rate_limits (key, window_start, count) values (${key}, now(), 1)
      on conflict (key) do update set
        count = case when rate_limits.window_start <= now() - ${win} then 1 else rate_limits.count + 1 end,
        window_start = case when rate_limits.window_start <= now() - ${win} then now() else rate_limits.window_start end
      returning count, greatest(1, ceil(extract(epoch from (window_start + ${win} - now()))))::int as retry_after`);
    // Occasionally sweep old rows so the table stays tiny.
    if (Math.random() < 0.02) await db.execute(sql`delete from rate_limits where window_start < now() - interval '1 day'`);
    const row = rows[0];
    return { ok: Number(row.count) <= limit, retryAfter: Number(row.retry_after) };
  } catch (e) {
    console.error('Rate limit check failed (allowing request):', e instanceof Error ? e.message : 'unknown error');
    return { ok: true, retryAfter: 0 };
  }
}

/** Limits used by the site's public endpoints. */
export const LIMITS = {
  /** Admin login attempts per IP. */
  adminLogin: { limit: 10, windowSeconds: 15 * 60 },
  /** Booking (checkout) attempts per IP. Generous enough for a family fixing form errors. */
  book: { limit: 15, windowSeconds: 10 * 60 },
  /** Confirmation-page status polls per IP. */
  orderStatus: { limit: 120, windowSeconds: 60 },
} as const;
