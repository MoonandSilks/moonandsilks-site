// Integration tests. Run against a throwaway Postgres: TEST_DATABASE_URL=postgres://... npm test
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Set TEST_DATABASE_URL to a throwaway database');
process.env.DATABASE_URL = url;
process.env.DB_POOL_MAX = '12';
process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
process.env.STRIPE_FEE_PERCENT = '1.65';
process.env.STRIPE_FEE_FIXED = '0.30';

const { sql, eq } = await import('drizzle-orm');
const { migrate } = await import('drizzle-orm/postgres-js/migrator');
const { getDb, closeDb, schema } = await import('../src/lib/db/client');
const { SEED_SESSIONS } = await import('../src/lib/sessions-seed');
const { createWebBooking } = await import('../src/lib/checkout');
const { confirmCardOrder, getOrderSummary, getSchedule, releaseExpiredHolds, releaseOrder, SoldOutError, newToken } = await import('../src/lib/booking');
const { getStripe } = await import('../src/lib/stripe');
const { cardSurchargeCents } = await import('../src/lib/money');
const { parseBooking } = await import('../src/lib/validate');
const { importCsv } = await import('../src/lib/importer');
const { addConfirmedBooking, cancelBooking, roster, rosterCsv, sessionsOverview, setSessionClosed } = await import('../src/lib/admin');
const { waiverPdf } = await import('../src/lib/pdf');
const { rateLimit } = await import('../src/lib/ratelimit');
const { perthDate, perthTime24 } = await import('../src/lib/dates');
const { SUMMER_SESSIONS, TERM1_SESSIONS } = await import('../src/lib/sessions-extra');
const { WAIVER_TEXT, WAIVER_VERSION } = await import('../src/lib/waiver-text');
const { createHash } = await import('node:crypto');
const { readFileSync } = await import('node:fs');

const db = getDb();
let ids: number[] = [];
/** Perth date of the first seeded class (after the seeds are moved into the future). */
let firstDate = '2026-11-28';

const acks = {
  read_understood: true, asked_questions: true, understand_risks: true, voluntary: true,
  accept_responsibility: true, follow_instructions: true, statutory_rights: true,
};
const person = (name: string, dob: string, sessionIds: number[], extra: Record<string, unknown> = {}) => ({
  fullName: name, dateOfBirth: dob, phone: '0400 000 000', email: 'parent@example.com', emergencyName: 'Sam Example',
  emergencyPhone: '0400 111 111', healthNotes: '', healthNone: true, acknowledgements: acks, signature: name,
  guardianName: 'Pat Example', guardianRelationship: 'Parent', guardianSignature: 'Pat Example', photoConsent: false, sessionIds, ...extra,
});
const booker = { name: 'Pat Example', email: 'pat@example.com', phone: '0400 222 222' };
// Stripe is stubbed: Checkout sessions are fake, and payment is simulated by confirming via the webhook path.
let nSessions = 0;
getStripe().checkout.sessions.create = (async () => {
  const id = `cs_fake_${++nSessions}`;
  return { id, url: `https://checkout.stripe.test/${id}` };
}) as never;
const startBooking = (participants: ReturnType<typeof person>[]) =>
  createWebBooking({ participants, booker, waiverVersion: WAIVER_VERSION }, { ip: '203.0.113.5', origin: 'http://localhost' });
/** A booking that has been paid: checkout started, then confirmed by the webhook logic. */
const cash = async (participants: ReturnType<typeof person>[]) => {
  const r = await startBooking(participants);
  const sid = r.redirect.split('/').pop()!;
  await confirmCardOrder(sid, `pi_${sid}`);
  return r;
};

before(async () => {
  await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
  await migrate(db, { migrationsFolder: './drizzle' });
  // The seed dates are real 2026 classes, which are now in the past and so (correctly) refuse web bookings.
  // Move them forward by whole weeks so the tests keep working; slugs and weekdays stay the same.
  const WEEK = 7 * 86_400_000;
  const earliest = Math.min(...SEED_SESSIONS.map((s) => s.startsAt.getTime()));
  const shift = earliest > Date.now() + 86_400_000 ? 0 : Math.ceil((Date.now() - earliest) / WEEK + 1) * WEEK;
  for (const s of SEED_SESSIONS) await db.insert(schema.classSessions).values({ ...s, startsAt: new Date(s.startsAt.getTime() + shift) });
  firstDate = perthDate(new Date(SEED_SESSIONS[0].startsAt.getTime() + shift));
  await db.insert(schema.waiverVersions).values({ version: WAIVER_VERSION, text: WAIVER_TEXT, sha256: createHash('sha256').update(WAIVER_TEXT).digest('hex') });
  ids = (await db.select().from(schema.classSessions).orderBy(schema.classSessions.startsAt)).map((s) => s.id);
});
beforeEach(async () => {
  await db.execute(sql`truncate bookings, waivers, participants, orders restart identity cascade`);
});
after(closeDb);

describe('schedule', () => {
  test('nine sessions, 10 spots each, three age groups', async () => {
    const s = await getSchedule();
    assert.equal(s.length, 9);
    assert.ok(s.every((r) => r.capacity === 10 && r.priceCents === 2000 && r.spotsLeft === 10));
    assert.deepEqual([...new Set(s.map((r) => r.ageGroup))], ['Ages 4–7', 'Ages 8–12', 'Teens & adults']);
  });
});

describe('surcharge', () => {
  test('passes the fee through at cost, rounded up by under a cent', () => {
    for (const net of [2000, 4000, 6000, 18000]) {
      const s = cardSurchargeCents(net, 1.65, 30);
      const gross = net + s;
      const kept = gross - gross * 0.0165 - 30;
      assert.ok(kept >= net - 1e-9, `net ${net}: keeps ${kept}`);
      assert.ok(kept < net + 1, `net ${net}: not more than a cent over`);
    }
    assert.equal(cardSurchargeCents(6000, 1.65, 30), 132); // 3 × $20 → $1.32, one fixed fee per payment
    assert.equal(cardSurchargeCents(0, 1.65, 30), 0);
  });
});

describe('capacity', () => {
  test('concurrent bookings for the last spot: exactly one wins', async () => {
    for (let i = 0; i < 9; i++) await cash([person(`Kid ${i}`, '2019-01-01', [ids[0]])]);
    const racers = Array.from({ length: 10 }, (_, i) => cash([person(`Racer ${i}`, '2019-01-01', [ids[0]])]));
    const results = await Promise.allSettled(racers);
    const won = results.filter((r) => r.status === 'fulfilled').length;
    const soldOut = results.filter((r) => r.status === 'rejected' && r.reason instanceof SoldOutError).length;
    assert.equal(won, 1);
    assert.equal(soldOut, 9);
    const [{ n }] = await db.execute<{ n: number }>(sql`select count(*)::int n from bookings where session_id = ${ids[0]} and status = 'confirmed'`);
    assert.equal(n, 10);
  });

  test('family cart: two children, several Saturdays, one order', async () => {
    await cash([person('Ari', '2019-03-01', [ids[0], ids[3]]), person('Bo', '2016-05-05', [ids[1], ids[4], ids[7]])]);
    const [{ n, orders }] = await db.execute<{ n: number; orders: number }>(sql`select count(*)::int n, count(distinct order_id)::int orders from bookings`);
    assert.equal(n, 5);
    assert.equal(orders, 1);
    const [{ w }] = await db.execute<{ w: number }>(sql`select count(*)::int w from waivers`);
    assert.equal(w, 2, 'one waiver per participant');
    const sched = await getSchedule();
    assert.equal(sched.find((r) => r.id === ids[0])!.spotsLeft, 9);
    assert.equal(sched.find((r) => r.id === ids[2])!.spotsLeft, 10);
  });

  test('a cart larger than the spots left is rejected whole', async () => {
    for (let i = 0; i < 9; i++) await cash([person(`Kid ${i}`, '2019-01-01', [ids[2]])]);
    await assert.rejects(cash([person('A', '2000-01-01', [ids[2]]), person('B', '2000-01-02', [ids[2]])]), SoldOutError);
  });

  test('held card spots count until they lapse, then free up', async () => {
    const [order] = await db.insert(schema.orders).values({
      publicToken: newToken(), bookerName: 'X', bookerEmail: 'x@example.com', paymentMethod: 'card', status: 'pending',
      netCents: 20000, totalCents: 20000, stripeSessionId: 'cs_test_hold', holdExpiresAt: new Date(Date.now() + 60_000),
    }).returning();
    for (let i = 0; i < 10; i++) {
      const [p] = await db.insert(schema.participants).values({ fullName: `H${i}` }).returning();
      await db.insert(schema.bookings).values({ sessionId: ids[5], participantId: p.id, orderId: order.id, status: 'held', paymentStatus: 'pending', waiverStatus: 'online', source: 'web', holdExpiresAt: order.holdExpiresAt });
    }
    await assert.rejects(cash([person('Late', '2000-01-01', [ids[5]])]), SoldOutError);
    await db.execute(sql`update bookings set hold_expires_at = now() - interval '1 minute'`);
    const lapsed = await releaseExpiredHolds();
    assert.deepEqual(lapsed, ['cs_test_hold']);
    await cash([person('Late', '2000-01-01', [ids[5]])]);
  });
});

describe('card confirmation (webhook logic)', () => {
  async function heldOrder(sessionId: number, n: number, sid: string, minutes = 31) {
    const exp = new Date(Date.now() + minutes * 60_000);
    const [order] = await db.insert(schema.orders).values({
      publicToken: newToken(), bookerName: 'X', bookerEmail: 'x@example.com', paymentMethod: 'card', status: 'pending',
      netCents: 2000 * n, surchargeCents: 65, totalCents: 2000 * n + 65, stripeSessionId: sid, holdExpiresAt: exp,
    }).returning();
    for (let i = 0; i < n; i++) {
      const [p] = await db.insert(schema.participants).values({ fullName: `${sid}-${i}` }).returning();
      await db.insert(schema.bookings).values({ sessionId, participantId: p.id, orderId: order.id, status: 'held', paymentStatus: 'pending', waiverStatus: 'online', source: 'web', holdExpiresAt: exp });
    }
    return order;
  }

  test('confirms only on webhook, idempotently', async () => {
    const o = await heldOrder(ids[6], 2, 'cs_a');
    assert.equal((await confirmCardOrder('cs_a', 'pi_a')).outcome, 'confirmed');
    assert.equal((await confirmCardOrder('cs_a', 'pi_a')).outcome, 'already');
    const rows = await db.select().from(schema.bookings).where(eq(schema.bookings.orderId, o.id));
    assert.ok(rows.every((b) => b.status === 'confirmed' && b.paymentStatus === 'paid_card'));
  });

  test('abandoned checkout releases the hold', async () => {
    const o = await heldOrder(ids[6], 3, 'cs_b');
    await releaseOrder({ stripeSessionId: 'cs_b' });
    const rows = await db.select().from(schema.bookings).where(eq(schema.bookings.orderId, o.id));
    assert.ok(rows.every((b) => b.status === 'expired'));
  });

  test('late payment after the class filled → refund needed, no oversell', async () => {
    await heldOrder(ids[7], 1, 'cs_late', -1); // hold already lapsed
    await releaseExpiredHolds();
    for (let i = 0; i < 10; i++) await cash([person(`F${i}`, '2000-01-01', [ids[7]])]);
    assert.equal((await confirmCardOrder('cs_late', 'pi_late')).outcome, 'no_capacity');
    const [{ n }] = await db.execute<{ n: number }>(sql`select count(*)::int n from bookings where session_id = ${ids[7]} and status = 'confirmed'`);
    assert.equal(n, 10);
  });

  test('late payment with room left still confirms', async () => {
    await heldOrder(ids[8], 1, 'cs_late2', -1);
    await releaseExpiredHolds();
    assert.equal((await confirmCardOrder('cs_late2', 'pi_late2')).outcome, 'confirmed');
  });
});

describe('waiver validation', () => {
  const dates = new Map([[1, '2026-11-28']]);
  const body = (p: Record<string, unknown>) => ({ participants: [p], booker, waiverVersion: WAIVER_VERSION });

  test('under 18 on the class date needs guardian; adult does not', () => {
    const kid = parseBooking(body(person('Kid', '2010-01-01', [1], { guardianName: '', guardianRelationship: '', guardianSignature: '' })), dates, '2026-11-16');
    assert.ok(kid.errors['p0.guardianName'] && kid.errors['p0.guardianRelationship'] && kid.errors['p0.guardianSignature']);
    // Turns 18 the day after class → still a minor
    const almost = parseBooking(body(person('Almost', '2008-11-29', [1], { guardianName: '' })), dates, '2026-11-16');
    assert.ok(almost.errors['p0.guardianName']);
    const adult = parseBooking(body(person('Adult', '2008-11-28', [1], { guardianName: '', guardianRelationship: '', guardianSignature: '' })), dates, '2026-11-16');
    assert.deepEqual(adult.errors, {});
  });

  test('health needs a description or None; None clears leftover text', () => {
    assert.ok(parseBooking(body(person('A', '1990-01-01', [1], { healthNone: false, healthNotes: '' })), dates, '2026-11-16').errors['p0.health']);
    const none = parseBooking(body(person('A', '1990-01-01', [1], { healthNone: true, healthNotes: 'leftover' })), dates, '2026-11-16');
    assert.equal(none.value!.participants[0].healthNotes, '');
    assert.ok(!parseBooking(body(person('A', '1990-01-01', [1], { healthNone: false, healthNotes: 'Asthma' })), dates, '2026-11-16').errors['p0.health']);
  });

  test('every acknowledgement and the signature are required', () => {
    const r = parseBooking(body(person('A', '1990-01-01', [1], { acknowledgements: { ...acks, voluntary: false }, signature: '' })), dates, '2026-11-16');
    assert.ok(r.errors['p0.acks'] && r.errors['p0.signature']);
  });

  test('signed waiver stores version, hash, timestamps and IP; PDF renders', async () => {
    await cash([person('Wren', '2015-06-01', [ids[1]], { healthNone: false, healthNotes: 'Peanut allergy' })]);
    const [w] = await db.select().from(schema.waivers);
    assert.equal(w.waiverVersion, WAIVER_VERSION);
    assert.equal(w.ipAddress, '203.0.113.5');
    assert.ok(w.signedAtPerth.includes('AWST'));
    assert.equal(w.under18, true);
    assert.equal(w.guardianSignature, 'Pat Example');
    const pdf = await waiverPdf(w.id);
    assert.ok(pdf && pdf.bytes.length > 2000);
  });
});

describe('admin', () => {
  test('unpaid booking is not shown as booked; paid one is', async () => {
    const r = await startBooking([person('Unpaid', '2018-02-02', [ids[0]], { healthNone: false, healthNotes: 'Asthma' })]);
    let o = (await sessionsOverview()).find((s) => s.id === ids[0])!;
    assert.equal(o.confirmed, 0);
    assert.equal(o.health, 0);
    await confirmCardOrder(r.redirect.split('/').pop()!, 'pi_x');
    o = (await sessionsOverview()).find((s) => s.id === ids[0])!;
    assert.equal(o.confirmed, 1);
    assert.equal(o.health, 1);
  });

  test('cancel frees capacity and keeps the waiver, CSV includes health', async () => {
    await cash([person('Lee', '2018-02-02', [ids[0]], { healthNone: false, healthNotes: 'Asthma' })]);
    const [r] = await roster(ids[0]);
    assert.equal(r.paymentStatus, 'paid_card');
    const csv = await rosterCsv(ids[0]);
    assert.match(csv, /Asthma/);
    await cancelBooking(r.bookingId);
    assert.equal((await roster(ids[0])).length, 0);
    const [{ w }] = await db.execute<{ w: number }>(sql`select count(*)::int w from waivers`);
    assert.equal(w, 1);
  });

  test('manual add respects capacity', async () => {
    for (let i = 0; i < 10; i++) await cash([person(`M${i}`, '2000-01-01', [ids[3]])]);
    await assert.rejects(
      addConfirmedBooking({ sessionId: ids[3], fullName: 'Walk In', dateOfBirth: null, phone: null, email: null, emergencyName: null, emergencyPhone: null, healthNotes: null, bookerEmail: null, paymentStatus: 'paid_card', waiverStatus: 'missing', notes: null, source: 'admin' }),
      SoldOutError,
    );
  });
});

describe('CSV import', () => {
  const header = 'session_date,session_time,participant_full_name,date_of_birth,phone,email,emergency_contact_name,emergency_contact_phone,health_notes,waiver_status,payment_status,booker_email,guardian_name,guardian_relationship,notes';
  const row = (name: string, time = '09:00', extra = 'signed,paid_card') =>
    `${firstDate},${time},${name},2019-01-01,0400000000,a@example.com,Em,0400000001,,${extra},b@example.com,Pat,Parent,`;

  test('imports, reports duplicates and invalid rows, never oversells', async () => {
    const lines = [header, ...Array.from({ length: 11 }, (_, i) => row(`Imp ${i}`)), row('Imp 0'), row('Bad', '08:00'), row('Odd', '10:00', 'maybe,paid_card')];
    const report = await importCsv(lines.join('\n'));
    assert.equal(report.imported, 10);
    const outcomes = report.results.map((r) => r.outcome);
    assert.equal(outcomes.filter((o) => o === 'full').length, 2); // 11th row and the duplicate both hit a full session
    assert.equal(outcomes.filter((o) => o === 'invalid').length, 2);
    const [{ n }] = await db.execute<{ n: number }>(sql`select count(*)::int n from bookings where session_id = ${ids[0]} and status = 'confirmed'`);
    assert.equal(n, 10);
    const [first] = await roster(ids[0]);
    assert.equal(first.waiverStatus, 'paper');
  });

  test('duplicate in a session with room is skipped, not double-booked', async () => {
    const report = await importCsv([header, row('Dup'), row('Dup')].join('\n'));
    assert.deepEqual(report.results.map((r) => r.outcome), ['imported', 'duplicate']);
  });

  test('missing columns are reported', async () => {
    const report = await importCsv('session_date,participant_full_name\n2026-11-28,X');
    assert.equal(report.results[0].outcome, 'invalid');
  });
});

describe('closed sessions', () => {
  const walkIn = (sessionId: number) => addConfirmedBooking({ sessionId, fullName: 'Group Member', dateOfBirth: null, phone: null, email: null, emergencyName: null, emergencyPhone: null, healthNotes: null, bookerEmail: null, paymentStatus: 'paid_card', waiverStatus: 'missing', notes: null, source: 'admin' });
  const reopenAll = () => db.update(schema.classSessions).set({ closed: false });
  beforeEach(reopenAll);
  after(reopenAll);

  test('migration closes only Sat 12 Dec 11:00 and keeps its booking', async () => {
    const existing = await cash([person('Already Booked', '2000-01-01', [ids[8]])]);
    const before = await db.select().from(schema.bookings).where(eq(schema.bookings.sessionId, ids[8]));
    // Re-apply the migration SQL against the seeded sessions, as a production deploy would.
    const migration = readFileSync('drizzle/0002_session_closed.sql', 'utf8');
    for (const stmt of migration.split('--> statement-breakpoint')) await db.execute(sql.raw(stmt));
    const s = await getSchedule();
    assert.deepEqual(s.filter((r) => r.closed).map((r) => r.slug), ['2026-12-12-1100']);
    const day = s.filter((r) => r.slug.startsWith('2026-12-12'));
    assert.deepEqual(day.map((r) => [r.slug, r.spotsLeft, r.taken]), [['2026-12-12-0900', 10, 0], ['2026-12-12-1000', 10, 0], ['2026-12-12-1100', 0, 1]]);
    assert.deepEqual(await db.select().from(schema.bookings).where(eq(schema.bookings.sessionId, ids[8])), before);
    assert.equal((await getOrderSummary(existing.token))?.status, 'confirmed');
  });

  test('closed session refuses web bookings; other sessions still book', async () => {
    await setSessionClosed(ids[8], true);
    await assert.rejects(startBooking([person('New Teen', '2000-01-01', [ids[8]])]), SoldOutError);
    await assert.rejects(startBooking([person('Mixed Cart', '2000-01-01', [ids[5], ids[8]])]), SoldOutError);
    const [{ n }] = await db.execute<{ n: number }>(sql`select count(*)::int n from bookings`);
    assert.equal(n, 0);
    for (const id of [ids[5], ids[6], ids[7]]) await cash([person(`Open ${id}`, '2000-01-01', [id])]);
    const open = await db.execute<{ n: number }>(sql`select count(*)::int n from bookings where status = 'confirmed'`);
    assert.equal(open[0].n, 3);
  });

  test('late payment for a session closed meanwhile is refunded, not booked', async () => {
    const r = await startBooking([person('Slow Payer', '2000-01-01', [ids[8]])]);
    await db.update(schema.bookings).set({ holdExpiresAt: new Date(Date.now() - 60_000) });
    await releaseExpiredHolds();
    await setSessionClosed(ids[8], true);
    assert.equal((await confirmCardOrder(r.redirect.split('/').pop()!, 'pi_slow')).outcome, 'no_capacity');
  });

  test('admin can still add to a closed session; reopen allows web bookings again', async () => {
    await cash([person('Kept', '2000-01-01', [ids[8]])]);
    await setSessionClosed(ids[8], true);
    await walkIn(ids[8]);
    assert.equal((await roster(ids[8])).length, 2);
    assert.equal((await sessionsOverview()).find((s) => s.id === ids[8])?.closed, true);
    await setSessionClosed(ids[8], false);
    assert.equal((await getSchedule()).find((s) => s.id === ids[8])?.spotsLeft, 8);
    await cash([person('After Reopen', '2000-01-01', [ids[8]])]);
    assert.equal((await roster(ids[8])).filter((b) => b.status === 'confirmed').length, 3);
  });
});

describe('classes that have already started', () => {
  let original: Date;
  before(async () => {
    [{ startsAt: original }] = await db.select().from(schema.classSessions).where(eq(schema.classSessions.id, ids[0]));
  });
  const startNow = () => db.update(schema.classSessions).set({ startsAt: new Date(Date.now() - 60_000) }).where(eq(schema.classSessions.id, ids[0]));
  afterEach(() => db.update(schema.classSessions).set({ startsAt: original }).where(eq(schema.classSessions.id, ids[0])));

  test('a started class refuses web bookings, even from a page loaded earlier; other classes still book', async () => {
    await startNow();
    await assert.rejects(startBooking([person('Too Late', '2019-01-01', [ids[0]])]), SoldOutError);
    await assert.rejects(startBooking([person('Mixed', '2019-01-01', [ids[0], ids[3]])]), SoldOutError);
    const [{ n }] = await db.execute<{ n: number }>(sql`select count(*)::int n from bookings`);
    assert.equal(n, 0);
    await cash([person('Next Week', '2019-01-01', [ids[3]])]);
  });

  test('late payment after the class started is refunded, not booked', async () => {
    const r = await startBooking([person('Slow Payer', '2019-01-01', [ids[0]])]);
    await db.update(schema.bookings).set({ holdExpiresAt: new Date(Date.now() - 60_000) });
    await releaseExpiredHolds();
    await startNow();
    assert.equal((await confirmCardOrder(r.redirect.split('/').pop()!, 'pi_late')).outcome, 'no_capacity');
  });

  test('admin can still add a walk-in to a started class', async () => {
    await startNow();
    await addConfirmedBooking({ sessionId: ids[0], fullName: 'Walk In', dateOfBirth: null, phone: null, email: null, emergencyName: null, emergencyPhone: null, healthNotes: null, bookerEmail: null, paymentStatus: 'paid_card', waiverStatus: 'paper', notes: null, source: 'admin' });
    assert.equal((await roster(ids[0])).length, 1);
  });
});

describe('rate limiting', () => {
  beforeEach(() => db.execute(sql`truncate rate_limits`));

  test('allows up to the limit per caller, then blocks with a retry time', async () => {
    for (let i = 0; i < 5; i++) assert.equal((await rateLimit('t', '198.51.100.1', 5, 600)).ok, true);
    const blocked = await rateLimit('t', '198.51.100.1', 5, 600);
    assert.equal(blocked.ok, false);
    assert.ok(blocked.retryAfter > 0 && blocked.retryAfter <= 600);
    assert.equal((await rateLimit('t', '198.51.100.2', 5, 600)).ok, true, 'other callers are unaffected');
    assert.equal((await rateLimit('other', '198.51.100.1', 5, 600)).ok, true, 'buckets are separate');
  });

  test('the window resets, and IPs are stored hashed', async () => {
    for (let i = 0; i < 3; i++) await rateLimit('t', '198.51.100.9', 2, 60);
    assert.equal((await rateLimit('t', '198.51.100.9', 2, 60)).ok, false);
    await db.execute(sql`update rate_limits set window_start = now() - interval '61 seconds'`);
    assert.equal((await rateLimit('t', '198.51.100.9', 2, 60)).ok, true);
    const rows = await db.execute<{ key: string }>(sql`select key from rate_limits`);
    assert.ok(rows.every((r) => !r.key.includes('198.51.100')));
  });

  test('concurrent hits are counted exactly', async () => {
    const results = await Promise.all(Array.from({ length: 12 }, () => rateLimit('t', '198.51.100.7', 10, 600)));
    assert.equal(results.filter((r) => r.ok).length, 10);
  });
});

describe('Summer Holiday sessions and Term 1 2027 blocks', () => {
  const sid = new Map<string, number>();
  type Params = { line_items: { quantity: number; price_data: { unit_amount: number; product_data: { name: string } } }[] };
  const stripeCalls: Params[] = [];
  const stubbed = getStripe().checkout.sessions.create;
  const summerId = (date: string, time: string) => sid.get(`summer-${date}-${time}`)!;
  const [TT_AM, LL_AM, MM_AM, TT_PM] = ['0900', '0945', '1100', '1400'];

  before(async () => {
    // Real dates may be past by the time this runs; shift whole weeks so the sessions are bookable.
    const all = [...SUMMER_SESSIONS, ...TERM1_SESSIONS];
    const earliest = Math.min(...all.map((s) => s.startsAt.getTime()));
    const WEEK = 7 * 86_400_000;
    const shift = earliest > Date.now() + 86_400_000 ? 0 : Math.ceil((Date.now() - earliest) / WEEK + 1) * WEEK;
    for (const s of all) await db.insert(schema.classSessions).values({ ...s, startsAt: new Date(s.startsAt.getTime() + shift) });
    for (const r of await db.select().from(schema.classSessions)) sid.set(r.slug, r.id);
    getStripe().checkout.sessions.create = (async (params: Params) => {
      stripeCalls.push(params);
      return (stubbed as unknown as (p: Params) => Promise<unknown>)(params);
    }) as never;
  });
  beforeEach(() => {
    stripeCalls.length = 0;
  });
  after(async () => {
    getStripe().checkout.sessions.create = stubbed;
    await db.execute(sql`truncate bookings, waivers, participants, orders restart identity cascade`);
    await db.execute(sql`delete from class_sessions where kind <> 'class'`);
  });

  test('the sessions match the flyer and the schedule', () => {
    assert.equal(SUMMER_SESSIONS.length, 18);
    assert.ok(SUMMER_SESSIONS.every((s) => s.capacity === 12 && s.kind === 'summer'));
    assert.deepEqual([...new Set(SUMMER_SESSIONS.map((s) => perthDate(s.startsAt)))], ['2026-12-21', '2027-01-22', '2027-01-23']);
    // Natascha's updated times, in order: Tiny Tamarins, Little Lemurs, Mighty Monkeys, then the afternoon.
    const day = SUMMER_SESSIONS.slice(0, 6).map((s) => [s.programme, perthTime24(s.startsAt), s.durationMin, s.priceCents]);
    assert.deepEqual(day, [
      ['tamarins', '09:00', 40, 1500], ['lemurs', '09:45', 75, 2000], ['monkeys', '11:00', 90, 2000],
      ['tamarins', '14:00', 40, 1500], ['lemurs', '14:45', 75, 2000], ['monkeys', '16:00', 90, 2000],
    ]);
    assert.equal(TERM1_SESSIONS.length, 4);
    assert.deepEqual(
      TERM1_SESSIONS.map((s) => [s.programme, perthDate(s.startsAt), perthTime24(s.startsAt), s.capacity, s.priceCents]),
      [['lemurs', '2027-02-12', '15:45', 8, 12000], ['monkeys', '2027-02-12', '17:00', 8, 12000], ['tamarins', '2027-02-13', '09:00', 10, 9000], ['lemurs', '2027-02-13', '09:50', 8, 12000]],
    );
  });

  test('several Summer sessions in one checkout: first full price, others 30% off, stored and sent to Stripe', async () => {
    const d = perthDate(SUMMER_SESSIONS[0].startsAt);
    const r = await startBooking([person('Casey', '2018-06-01', [summerId(d, TT_AM), summerId(d, LL_AM), summerId(d, MM_AM)])]);
    const [order] = await db.select().from(schema.orders);
    assert.equal(order.netCents, 2000 + 1400 + 1050, '$20 full, $20 and $15 each 30% off');
    const rows = await db.select().from(schema.bookings);
    assert.deepEqual(rows.map((b) => b.priceCents!).sort((a, b) => a - b), [1050, 1400, 2000]);
    const items = stripeCalls[0].line_items;
    const sessionLines = items.filter((l) => !l.price_data.product_data.name.startsWith('Card surcharge'));
    assert.deepEqual(sessionLines.map((l) => l.price_data.unit_amount).sort((a, b) => a - b), [1050, 1400, 2000]);
    assert.equal(sessionLines.filter((l) => l.price_data.product_data.name.includes('30% multi-session discount')).length, 2);
    assert.equal(order.totalCents, order.netCents + order.surchargeCents);
    assert.ok(r.redirect.startsWith('https://checkout.stripe.test/'));
  });

  test('each person gets their own full-price session; a single session is never discounted', async () => {
    const d = perthDate(SUMMER_SESSIONS[0].startsAt);
    await startBooking([person('Ari', '2018-06-01', [summerId(d, LL_AM)]), person('Bo', '2016-05-05', [summerId(d, LL_AM)])]);
    assert.deepEqual((await db.select().from(schema.bookings)).map((b) => b.priceCents), [2000, 2000]);
    assert.equal(stripeCalls[0].line_items[0].quantity, 2, 'same session and price shares one line');
  });

  test('the price is decided on the server; fields sent by the browser are ignored', () => {
    const raw = { participants: [{ ...person('Dee', '2018-06-01', [1]), priceCents: 1, netCents: 1 }], booker, waiverVersion: WAIVER_VERSION, totalCents: 1 };
    const { value } = parseBooking(raw, new Map([[1, '2027-01-22']]), '2026-12-14');
    assert.ok(value);
    assert.ok(!('priceCents' in value.participants[0]) && !('totalCents' in value));
  });

  test('Summer capacity is 12: the 13th booking is refused', async () => {
    const id = summerId(perthDate(SUMMER_SESSIONS[0].startsAt), TT_PM);
    for (let i = 0; i < 12; i++) await cash([person(`Tot ${i}`, '2023-03-03', [id])]);
    assert.equal((await getSchedule()).find((s) => s.id === id)!.spotsLeft, 0);
    await assert.rejects(startBooking([person('One Too Many', '2023-03-03', [id])]), SoldOutError);
  });

  test('Term 1: Little Lemurs and Mighty Monkeys stop at 8, Tiny Tamarins at 10', async () => {
    for (const [slug, cap] of [['term1-2027-fri-1545-lemurs', 8], ['term1-2027-fri-1700-monkeys', 8], ['term1-2027-sat-0900-tamarins', 10]] as const) {
      const id = sid.get(slug)!;
      for (let i = 0; i < cap; i++) await cash([person(`${slug} ${i}`, '2010-01-01', [id])]);
      await assert.rejects(startBooking([person(`${slug} extra`, '2010-01-01', [id])]), SoldOutError, slug);
      assert.equal((await getSchedule()).find((s) => s.id === id)!.spotsLeft, 0);
    }
  });

  test('a Term 1 block is one booking at the block price, with no discount', async () => {
    const lemurs = sid.get('term1-2027-sat-0950-lemurs')!;
    const tamarins = sid.get('term1-2027-sat-0900-tamarins')!;
    await startBooking([person('Kit', '2019-02-02', [lemurs, tamarins])]);
    const [order] = await db.select().from(schema.orders);
    assert.equal(order.netCents, 12000 + 9000);
    const rows = await db.select().from(schema.bookings);
    assert.equal(rows.length, 2, 'one booking per block, not one per week');
    assert.deepEqual(rows.map((b) => b.priceCents!).sort((a, b) => a - b), [9000, 12000]);
    assert.ok(stripeCalls[0].line_items.some((l) => l.price_data.product_data.name.includes('Term 1 2027 6-week block')));
  });

  test('a Term 1 block that has started refuses web bookings', async () => {
    const id = sid.get('term1-2027-fri-1545-lemurs')!;
    const [{ startsAt }] = await db.select().from(schema.classSessions).where(eq(schema.classSessions.id, id));
    await db.update(schema.classSessions).set({ startsAt: new Date(Date.now() - 60_000) }).where(eq(schema.classSessions.id, id));
    try {
      await assert.rejects(startBooking([person('Late', '2015-01-01', [id])]), SoldOutError);
    } finally {
      await db.update(schema.classSessions).set({ startsAt }).where(eq(schema.classSessions.id, id));
    }
  });

  test('summer and Term 1 sessions can share one checkout; only Summer is discounted', async () => {
    const d = perthDate(SUMMER_SESSIONS[0].startsAt);
    await startBooking([person('Mix', '2015-01-01', [summerId(d, LL_AM), summerId(d, TT_AM), sid.get('term1-2027-fri-1545-lemurs')!])]);
    const [order] = await db.select().from(schema.orders);
    assert.equal(order.netCents, 2000 + 1050 + 12000);
  });

  test('photo consent is optional, stored with the booking, and shown on the roster and CSV', async () => {
    const id = summerId(perthDate(SUMMER_SESSIONS[0].startsAt), MM_AM);
    await cash([person('Says Yes', '1990-01-01', [id], { photoConsent: true }), person('Says No', '1991-01-01', [id], { photoConsent: false }), person('Unticked', '1992-01-01', [id])]);
    const rows = await roster(id);
    assert.deepEqual(rows.map((r) => [r.fullName, r.photoConsent]), [['Says No', false], ['Says Yes', true], ['Unticked', false]]);
    const [w] = await db.select().from(schema.waivers).where(sql`fields->>'fullName' = 'Says Yes'`);
    assert.equal((w.fields as Record<string, unknown>).photoConsent, true);
    const csv = await rosterCsv(id);
    assert.match(csv.split('\n')[0], /photo_consent/);
    assert.match(csv, /Says Yes[^\n]*yes/);
  });

  test('photo consent defaults to false for an invalid value and never blocks a booking', () => {
    const base = { participants: [person('Eve', '1990-01-01', [1])], booker, waiverVersion: WAIVER_VERSION };
    const dates = new Map([[1, '2027-01-22']]);
    assert.equal(parseBooking(base, dates, '2026-12-14').value?.participants[0].photoConsent, false);
    const odd = { ...base, participants: [{ ...base.participants[0], photoConsent: 'yes' }] };
    assert.equal(parseBooking(odd, dates, '2026-12-14').value?.participants[0].photoConsent, false);
  });

  test('order summary lists the price paid per session', async () => {
    const d = perthDate(SUMMER_SESSIONS[0].startsAt);
    const r = await cash([person('Fin', '2015-01-01', [summerId(d, LL_AM), summerId(d, TT_AM)])]);
    const s = await getOrderSummary(r.token);
    assert.deepEqual(s!.lines.map((l) => l.priceCents).sort((a, b) => a - b), [1050, 2000]);
  });
});
