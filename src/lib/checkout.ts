import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { lockAndCheckCapacity, newToken, releaseExpiredHolds, releaseOrder } from './booking';
import { formatDayShort, formatTime, perthDate, perthStamp } from './dates';
import { getDb, schema } from './db/client';
import { env, HOLD_MINUTES } from './env';
import { cardSurchargeCents } from './money';
import { MULTI_SESSION_DISCOUNT_PERCENT, priceSessions, totalCents } from './pricing';
import { expireCheckoutSessions, getStripe } from './stripe';
import { isMinorForSessions, type BookingInput } from './validate';
import { WAIVER_TEXT, WAIVER_VERSION } from './waiver-text';

const { orders, participants, waivers, bookings, classSessions } = schema;
const WAIVER_SHA = createHash('sha256').update(WAIVER_TEXT).digest('hex');

export async function sessionDateMap() {
  const rows = await getDb().select().from(classSessions);
  return { rows, dates: new Map(rows.map((r) => [r.id, perthDate(r.startsAt)])) };
}

export class StaleWaiverError extends Error {}

/**
 * Creates a pending order. Spots are held for HOLD_MINUTES while Stripe Checkout is open;
 * they are confirmed (and shown as booked) only by the payment webhook.
 */
export async function createWebBooking(input: BookingInput, opts: { ip: string | null; origin: string }) {
  if (input.waiverVersion !== WAIVER_VERSION) throw new StaleWaiverError('The waiver has been updated. Please reload the page.');
  await expireCheckoutSessions(await releaseExpiredHolds());

  const { rows: sessions, dates } = await sessionDateMap();
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const requested = new Map<number, number>();
  // The server alone decides what is charged: each person's Summer sessions get the multi-session discount.
  const priced = input.participants.map((p) =>
    priceSessions(p.sessionIds.map((id) => ({ sessionId: id, kind: byId.get(id)!.kind, priceCents: byId.get(id)!.priceCents }))),
  );
  let netCents = 0;
  input.participants.forEach((p, i) => {
    for (const id of p.sessionIds) requested.set(id, (requested.get(id) ?? 0) + 1);
    netCents += totalCents(priced[i]);
  });
  const surchargeCents = cardSurchargeCents(netCents, env.feePercent, env.feeFixedCents);
  const now = new Date();
  const holdExpiresAt = new Date(now.getTime() + HOLD_MINUTES * 60_000);
  const token = newToken();

  const orderId = await getDb().transaction(async (tx) => {
    await lockAndCheckCapacity(tx, requested, { web: true });
    const [order] = await tx
      .insert(orders)
      .values({
        publicToken: token,
        bookerName: input.booker.name,
        bookerEmail: input.booker.email,
        bookerPhone: input.booker.phone,
        paymentMethod: 'card',
        status: 'pending',
        netCents,
        surchargeCents,
        totalCents: netCents + surchargeCents,
        holdExpiresAt,
        confirmedAt: null,
      })
      .returning({ id: orders.id });

    for (const [pi, p] of input.participants.entries()) {
      const unitBySession = new Map(priced[pi].map((l) => [l.sessionId, l.unitCents]));
      const under18 = isMinorForSessions(p.dateOfBirth, p.sessionIds, dates);
      const [person] = await tx
        .insert(participants)
        .values({
          fullName: p.fullName,
          dateOfBirth: p.dateOfBirth,
          phone: p.phone,
          email: p.email,
          emergencyName: p.emergencyName,
          emergencyPhone: p.emergencyPhone,
          healthNotes: p.healthNone ? null : p.healthNotes,
          healthNone: p.healthNone,
          guardianName: under18 ? p.guardianName : null,
          guardianRelationship: under18 ? p.guardianRelationship : null,
        })
        .returning({ id: participants.id });
      const [waiver] = await tx
        .insert(waivers)
        .values({
          participantId: person.id,
          orderId: order.id,
          waiverVersion: WAIVER_VERSION,
          waiverSha256: WAIVER_SHA,
          fields: {
            fullName: p.fullName,
            dateOfBirth: p.dateOfBirth,
            phone: p.phone,
            email: p.email,
            emergencyName: p.emergencyName,
            emergencyPhone: p.emergencyPhone,
            healthNotes: p.healthNone ? null : p.healthNotes,
            healthNone: p.healthNone,
            photoConsent: p.photoConsent,
          },
          acknowledgements: p.acknowledgements,
          participantSignature: p.signature,
          under18,
          guardianName: under18 ? p.guardianName : null,
          guardianRelationship: under18 ? p.guardianRelationship : null,
          guardianSignature: under18 ? p.guardianSignature : null,
          signedAtUtc: now,
          signedAtPerth: perthStamp(now),
          ipAddress: opts.ip,
        })
        .returning({ id: waivers.id });
      await tx.insert(bookings).values(
        p.sessionIds.map((sessionId) => ({
          sessionId,
          participantId: person.id,
          orderId: order.id,
          waiverId: waiver.id,
          status: 'held',
          paymentStatus: 'pending',
          waiverStatus: 'online',
          holdExpiresAt,
          source: 'web',
          priceCents: unitBySession.get(sessionId)!,
          photoConsent: p.photoConsent,
          bookerName: input.booker.name,
          bookerEmail: input.booker.email,
          bookerPhone: input.booker.phone,
        })),
      );
    }
    return order.id;
  });

  // Hold is in place; now open hosted Checkout. Card details never touch this site.
  try {
    // One line per session and unit price, so a discounted Summer session shows as its own line.
    const groups = new Map<string, { id: number; unitCents: number; discounted: boolean; names: string[] }>();
    input.participants.forEach((p, i) => {
      for (const l of priced[i]) {
        const key = `${l.sessionId}:${l.unitCents}`;
        const g = groups.get(key) ?? { id: l.sessionId, unitCents: l.unitCents, discounted: l.discounted, names: [] };
        g.names.push(p.fullName);
        groups.set(key, g);
      }
    });
    const lineItems = [...groups.values()].map((g) => {
      const s = byId.get(g.id)!;
      const when = s.kind === 'term' ? `Term 1 2027 6-week block, ${s.detail}` : `${formatDayShort(s.startsAt)}, ${formatTime(s.startsAt)}`;
      return {
        quantity: g.names.length,
        price_data: {
          currency: 'aud',
          unit_amount: g.unitCents,
          product_data: {
            name: `${when} — ${s.ageGroup}${g.discounted ? ` (${MULTI_SESSION_DISCOUNT_PERCENT}% multi-session discount)` : ''}`.slice(0, 250),
            description: `Aerial & circus class at NDHS, Bishop Street, Nannup. ${g.names.join(', ')}`.slice(0, 500),
          },
        },
      };
    });
    if (surchargeCents > 0)
      lineItems.push({
        quantity: 1,
        price_data: {
          currency: 'aud',
          unit_amount: surchargeCents,
          product_data: { name: 'Card surcharge', description: 'Covers the card processing fee at cost.' },
        },
      });
    const session = await getStripe().checkout.sessions.create({
      mode: 'payment',
      // No payment_method_types: dynamic payment methods (cards, Apple/Google Pay, Link) are managed in the Dashboard.
      line_items: lineItems,
      customer_email: input.booker.email,
      client_reference_id: orderId,
      metadata: { order_id: orderId },
      payment_intent_data: { metadata: { order_id: orderId } },
      // Same deadline as the database hold (Stripe's minimum is 30 minutes).
      expires_at: Math.floor(holdExpiresAt.getTime() / 1000),
      success_url: `${opts.origin}/book/confirmation?o=${token}`,
      cancel_url: `${opts.origin}/book/cancelled?o=${token}`,
      locale: 'en',
    }, { idempotencyKey: `checkout-${orderId}` });
    await getDb().update(orders).set({ stripeSessionId: session.id }).where(eq(orders.id, orderId));
    return { token, redirect: session.url! };
  } catch (e) {
    await releaseOrder({ orderId });
    throw e;
  }
}
