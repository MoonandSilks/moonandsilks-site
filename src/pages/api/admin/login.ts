import type { APIRoute } from 'astro';
import { checkPassword, issueSession } from '../../../lib/auth';
import { clientIp, LIMITS, rateLimit } from '../../../lib/ratelimit';
export const prerender = false;

export const POST: APIRoute = async (ctx) => {
  const { request, cookies, redirect, url } = ctx;
  // Every attempt counts, so password guessing from one address stops after a handful of tries.
  const rl = await rateLimit('admin-login', clientIp(ctx), LIMITS.adminLogin.limit, LIMITS.adminLogin.windowSeconds);
  if (!rl.ok) return redirect('/admin/login?locked', 303);
  const form = await request.formData().catch(() => null);
  const password = String(form?.get('password') ?? '');
  if (!password || !checkPassword(password)) {
    await new Promise((r) => setTimeout(r, 800)); // slow down guessing
    return redirect('/admin/login?failed', 303);
  }
  issueSession(cookies, url.protocol === 'https:');
  return redirect('/admin', 303);
};
