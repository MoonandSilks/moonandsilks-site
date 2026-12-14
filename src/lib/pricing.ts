// Session pricing. Pure and shared: the server uses it for what is charged, the browser only to preview it.

/** Share taken off every Summer Holiday session after a person's first (most expensive) one. */
export const MULTI_SESSION_DISCOUNT_PERCENT = 30;

/** Session kinds. Only `summer` takes part in the multi-session discount. */
export type SessionKind = 'class' | 'summer' | 'term';

export type PriceInput = { sessionId: number; kind: string; priceCents: number };
export type PriceLine = { sessionId: number; listCents: number; unitCents: number; discounted: boolean };

/**
 * Prices one person's chosen sessions.
 * Summer Holiday sessions: the most expensive is full price, every other one is 30% off
 * (rounded to the nearest cent; ties on price go to the lowest session id so the result is stable).
 * Everything else (weekly classes, Term 1 blocks) is always full price.
 * Result keeps the input order.
 */
export function priceSessions(items: PriceInput[]): PriceLine[] {
  const summer = items.filter((i) => i.kind === 'summer').sort((a, b) => b.priceCents - a.priceCents || a.sessionId - b.sessionId);
  const fullPriceId = summer[0]?.sessionId;
  return items.map((i) => {
    const discounted = i.kind === 'summer' && i.sessionId !== fullPriceId;
    const unitCents = discounted ? Math.round((i.priceCents * (100 - MULTI_SESSION_DISCOUNT_PERCENT)) / 100) : i.priceCents;
    return { sessionId: i.sessionId, listCents: i.priceCents, unitCents, discounted };
  });
}

export const totalCents = (lines: PriceLine[]) => lines.reduce((sum, l) => sum + l.unitCents, 0);
