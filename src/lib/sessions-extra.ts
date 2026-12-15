// Summer Holiday Workshops (Dec 2026 / Jan 2027) and Term 1 2027 blocks, as read from Natascha's flyer and schedule.
// Summer times are her updated ones (issue #3, 14 Dec 2026). To add a term later, add rows here and run `npm run db:seed`.
// All times are Perth (AWST, no daylight saving). Weekly Saturday classes stay in sessions-seed.ts.
import { SEED_SESSIONS } from './sessions-seed';

type Row = {
  slug: string;
  startsAt: Date;
  durationMin: number;
  ageGroup: string;
  ageMin: number | null;
  ageMax: number | null;
  capacity: number;
  priceCents: number;
  kind: 'class' | 'summer' | 'term';
  programme: 'tamarins' | 'lemurs' | 'monkeys' | null;
  detail: string | null;
};

const at = (date: string, time: string) => new Date(`${date}T${time}:00+08:00`);

/** Summer: 12 places per session, 10 for Mighty Monkeys (teens and adults). $15 Tiny Tamarins, $20 Little Lemurs and Mighty Monkeys. */
export const SUMMER_CAPACITY = 12;
export const SUMMER_MONKEYS_CAPACITY = 10;
const SUMMER_DATES = ['2026-12-21', '2027-01-22', '2027-01-23'];
const SUMMER_SLOTS = [
  { time: '09:00', min: 40, programme: 'tamarins', ageGroup: 'Tiny Tamarins (ages 2–4)', ageMin: 2, ageMax: 4, priceCents: 1500 },
  { time: '09:45', min: 75, programme: 'lemurs', ageGroup: 'Little Lemurs (ages 5–11)', ageMin: 5, ageMax: 11, priceCents: 2000 },
  { time: '11:00', min: 90, programme: 'monkeys', ageGroup: 'Mighty Monkeys (teens and adults)', ageMin: 13, ageMax: null, priceCents: 2000 },
  { time: '14:00', min: 40, programme: 'tamarins', ageGroup: 'Tiny Tamarins (ages 2–4)', ageMin: 2, ageMax: 4, priceCents: 1500 },
  { time: '14:45', min: 75, programme: 'lemurs', ageGroup: 'Little Lemurs (ages 5–11)', ageMin: 5, ageMax: 11, priceCents: 2000 },
  { time: '16:00', min: 90, programme: 'monkeys', ageGroup: 'Mighty Monkeys (teens and adults)', ageMin: 13, ageMax: null, priceCents: 2000 },
] as const;

export const SUMMER_SESSIONS: Row[] = SUMMER_DATES.flatMap((date) =>
  SUMMER_SLOTS.map((s) => ({
    slug: `summer-${date}-${s.time.replace(':', '')}`,
    startsAt: at(date, s.time),
    durationMin: s.min,
    ageGroup: s.ageGroup,
    ageMin: s.ageMin,
    ageMax: s.ageMax,
    capacity: s.programme === 'monkeys' ? SUMMER_MONKEYS_CAPACITY : SUMMER_CAPACITY,
    priceCents: s.priceCents,
    kind: 'summer' as const,
    programme: s.programme,
    detail: null,
  })),
);

/** Term 1 2027: each 6-week block is one bookable item (one booking, one payment). */
const FRIDAYS = 'Fridays 12, 19, 26 Feb and 5, 12, 19 Mar';
const SATURDAYS = 'Saturdays 13, 20, 27 Feb and 6, 13, 20 Mar';
export const TERM1_SESSIONS: Row[] = [
  { slug: 'term1-2027-fri-1545-lemurs', start: ['2027-02-12', '15:45'], min: 65, programme: 'lemurs', ageGroup: 'Little Lemurs (ages 6–11)', ageMin: 6, ageMax: 11, capacity: 8, priceCents: 12000, detail: FRIDAYS },
  { slug: 'term1-2027-fri-1700-monkeys', start: ['2027-02-12', '17:00'], min: 75, programme: 'monkeys', ageGroup: 'Mighty Monkeys (teens and adults)', ageMin: 13, ageMax: null, capacity: 8, priceCents: 12000, detail: FRIDAYS },
  { slug: 'term1-2027-sat-0900-tamarins', start: ['2027-02-13', '09:00'], min: 45, programme: 'tamarins', ageGroup: 'Tiny Tamarins (ages 3–5)', ageMin: 3, ageMax: 5, capacity: 10, priceCents: 9000, detail: SATURDAYS },
  { slug: 'term1-2027-sat-0950-lemurs', start: ['2027-02-13', '09:50'], min: 70, programme: 'lemurs', ageGroup: 'Little Lemurs (ages 6–11)', ageMin: 6, ageMax: 11, capacity: 8, priceCents: 12000, detail: SATURDAYS },
].map(({ start, min, ...r }) => ({ ...r, startsAt: at(start[0], start[1]), durationMin: min, kind: 'term' as const, programme: r.programme as Row['programme'] }));

/** Everything `db:seed` writes. Weekly classes keep their defaults (kind 'class'). */
export const ALL_SESSIONS: Row[] = [
  ...SEED_SESSIONS.map((s) => ({ ...s, kind: 'class' as const, programme: null, detail: null })),
  ...SUMMER_SESSIONS,
  ...TERM1_SESSIONS,
];
