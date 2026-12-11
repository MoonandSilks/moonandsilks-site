import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { getDb, schema } from '../../lib/db/client';
import { clientIp, LIMITS, rateLimit } from '../../lib/ratelimit';

export const prerender = false;

/** Lets the confirmation page poll until the webhook lands. Returns status only. */
export const GET: APIRoute = async (ctx) => {
  const { url } = ctx;
  const rl = await rateLimit('order-status', clientIp(ctx), LIMITS.orderStatus.limit, LIMITS.orderStatus.windowSeconds);
  if (!rl.ok)
    return new Response(JSON.stringify({ status: 'unknown' }), {
      status: 429,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': String(rl.retryAfter) },
    });
  const token = url.searchParams.get('o') ?? '';
  const [order] = token
    ? await getDb().select({ status: schema.orders.status }).from(schema.orders).where(eq(schema.orders.publicToken, token))
    : [];
  return new Response(JSON.stringify({ status: order?.status ?? 'unknown' }), {
    status: order ? 200 : 404,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
};
