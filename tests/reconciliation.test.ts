import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ReconciliationEventSchema } from '../src/modules/reconciliation/contract.js';
import { z } from 'zod';
import { makeWorld } from './helpers.js';

async function submitted(mode: 'timeout-after-apply' | 'confirm' = 'timeout-after-apply') {
  const w = makeWorld();
  await w.onboardMerchant();
  const user = await w.newUser();
  const { intent } = await w.readyIntent(user);
  w.gateway.submitMode = mode;
  const r = await w.app.exchange.submit(user.actor, intent.id, { signedXdr: w.signFake(intent.unsignedXdr!), submitKey: 'submit-key-r1' }, w.rid());
  return { w, user, intent: r };
}

describe('contract (consumer side)', () => {
  it('accepts the golden fixture published by unbound-stellar', () => {
    const f = JSON.parse(readFileSync(new URL('../fixtures/reconciliation-event.confirmed.v1.json', import.meta.url), 'utf8'));
    expect(ReconciliationEventSchema.parse(f).sourceRepo).toBe('unbound-stellar');
  });
  it("our schema equals the producer's published JSON Schema snapshot", () => {
    const theirs = JSON.parse(readFileSync(new URL('../fixtures/reconciliation-event.stellar-schema.v1.json', import.meta.url), 'utf8'));
    expect(z.toJSONSchema(ReconciliationEventSchema)).toEqual(theirs);
  });
});

describe('ingest', () => {
  it('rejects malformed events, unknown versions, wrong source and unrecognized networks (fail closed)', async () => {
    const { w } = await submitted();
    const good = w.eventFor('a'.repeat(64), 'CONFIRMED');
    await expect(w.app.reconciliation.ingest({ ...good, schemaVersion: '2.0' }, 'r')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(w.app.reconciliation.ingest({ ...good, sourceRepo: 'evil' }, 'r')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(w.app.reconciliation.ingest({ ...good, extra: true }, 'r')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(w.app.reconciliation.ingest({ ...good, network: 'PUBLIC' }, 'r')).rejects.toMatchObject({ code: 'UNKNOWN_NETWORK' });
    await expect(w.app.reconciliation.ingest(null, 'r')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await w.app.reconciliation.observations.list()).toHaveLength(0);
  });

  it('duplicate delivery of the same event is a no-op', async () => {
    const { w, intent } = await submitted();
    const ev = w.eventFor(intent.txHash!, 'CONFIRMED');
    const first = await w.app.reconciliation.ingest(ev, 'r1');
    const second = await w.app.reconciliation.ingest(ev, 'r2');
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    const audit = (await w.app.audit.forObject(intent.id)).filter((e) => e.action === 'INTENT_CONFIRMED');
    expect(audit).toHaveLength(1);
  });

  it('events for transactions we do not know are recorded as NOT_MINE and change nothing', async () => {
    const { w, intent } = await submitted();
    const r = await w.app.reconciliation.ingest(w.eventFor('9'.repeat(64), 'CONFIRMED'), 'r');
    expect(r.observation.outcome).toBe('NOT_MINE');
    expect((await w.app.exchange.intents.get(intent.id))!.state).toBe('RECONCILING');
  });

  it('a RECONCILING hint from the chain worker does not change state', async () => {
    const { w, intent } = await submitted();
    const r = await w.app.reconciliation.ingest(w.eventFor(intent.txHash!, 'RECONCILING'), 'r');
    expect(r.observation.outcome).toBe('IGNORED');
    expect((await w.app.exchange.intents.get(intent.id))!.state).toBe('RECONCILING');
  });

  it('replaying a whole history (new event ids irrelevant, same tx) never double-applies', async () => {
    const { w, intent } = await submitted();
    await w.app.reconciliation.ingest(w.eventFor(intent.txHash!, 'CONFIRMED', { ledgerCursor: '10' }), 'r1');
    // producer re-emits the same fact with a different cursor but SAME deterministic id => duplicate
    const again = await w.app.reconciliation.ingest(w.eventFor(intent.txHash!, 'CONFIRMED', { ledgerCursor: '99' }), 'r2');
    expect(again.duplicate).toBe(true);
    // a distinct id for an already-confirmed tx is ignored, not re-applied
    const other = await w.app.reconciliation.ingest(w.eventFor(intent.txHash!, 'CONFIRMED', { id: 'evt_other_id_1' }), 'r3');
    expect(other.observation.outcome).toBe('IGNORED');
    expect((await w.app.exchange.intents.get(intent.id))!.version).toBeGreaterThan(1);
  });
});

describe('discrepancy handling', () => {
  it('ledger CONFIRMED vs local FAILED pauses sensitive actions pending investigation', async () => {
    const w = makeWorld();
    await w.onboardMerchant();
    const user = await w.newUser();
    const { intent } = await w.readyIntent(user);
    w.gateway.submitMode = 'reject-min-output';
    const failed = await w.app.exchange.submit(user.actor, intent.id, { signedXdr: w.signFake(intent.unsignedXdr!), submitKey: 'submit-key-d1' }, w.rid());
    expect(failed.state).toBe('FAILED');
    const res = await w.app.reconciliation.ingest(w.eventFor(intent.txHash!, 'CONFIRMED'), 'r');
    expect(res.observation.outcome).toBe('DISCREPANCY');
    expect(await w.app.guard.isPaused()).toBe(true);
    // local state is not silently rewritten
    expect((await w.app.exchange.intents.get(intent.id))!.state).toBe('FAILED');
    // new sensitive work is blocked
    await expect(w.quoteFor(user)).rejects.toMatchObject({ code: 'SENSITIVE_ACTIONS_PAUSED' });
    // only an admin can resume
    await expect(w.app.guard.resume(user.actor, 'ok', 'r')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await w.app.guard.resume(w.admin, 'investigated INC-1', 'r');
    expect(await w.app.guard.isPaused()).toBe(false);
    await expect(w.quoteFor(user)).resolves.toBeTruthy();
    const trail = (await w.app.audit.all()).map((e) => e.action);
    expect(trail).toEqual(expect.arrayContaining(['DISCREPANCY', 'SENSITIVE_ACTIONS_PAUSED', 'SENSITIVE_ACTIONS_RESUMED']));
  });

  it('ledger FAILED vs local CONFIRMED is also a discrepancy', async () => {
    const { w, intent } = await submitted('confirm');
    expect(intent.state).toBe('CONFIRMED');
    const res = await w.app.reconciliation.ingest(w.eventFor(intent.txHash!, 'FAILED'), 'r');
    expect(res.observation.outcome).toBe('DISCREPANCY');
    expect(await w.app.guard.isPaused()).toBe(true);
  });
});


type FixtureEvent = z.infer<typeof ReconciliationEventSchema>;

const GOLDEN_EVENT: FixtureEvent = ReconciliationEventSchema.parse(
  JSON.parse(readFileSync(new URL('../fixtures/reconciliation-event.confirmed.v1.json', import.meta.url), 'utf8')),
);

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleInPlace<T>(items: T[], rand: () => number): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = items[i]!;
    items[i] = items[j]!;
    items[j] = tmp;
  }
  return items;
}

function buildEventFromGolden(
  id: string,
  txHash: string,
  status: FixtureEvent['status'],
  cursor: number,
  opts: { ledger?: number; amountOutActual?: string } = {},
): FixtureEvent {
  const base: Record<string, unknown> = {
    ...GOLDEN_EVENT,
    id,
    ledgerCursor: String(cursor),
    entityRef: { type: GOLDEN_EVENT.entityRef.type, ref: txHash },
    status,
  };
  if (status === 'CONFIRMED') {
    base.ledger = opts.ledger ?? GOLDEN_EVENT.ledger ?? 1007;
    base.amountOutActual = opts.amountOutActual ?? GOLDEN_EVENT.amountOutActual ?? '72.0000000';
  } else {
    delete base.ledger;
    delete base.amountOutActual;
  }
  return ReconciliationEventSchema.parse(base);
}

function formatPropertyFailure(baseSeed: number, scheduleIndex: number, scheduleSeed: number, err: unknown): Error {
  const detail = err instanceof Error ? err.message : String(err);
  return new Error(
    `reconciliation property failed at schedule ${scheduleIndex + 1}/200 ` +
      `(RECONCILIATION_SEED=0x${baseSeed.toString(16)}, scheduleSeed=0x${scheduleSeed.toString(16)}): ${detail}`,
    { cause: err },
  );
}

describe('seeded property tests: event replay, duplicate delivery and out-of-order schedules', () => {
  const rawEnvSeed = process.env.RECONCILIATION_SEED;
  const BASE_SEED = (rawEnvSeed !== undefined ? Number(rawEnvSeed) : 0x5eed2026) >>> 0;
  const SCHEDULES = 200;

  it('includes the reproducible seed in the error message on failure', () => {
    const wrapped = formatPropertyFailure(0x5eed2026, 17, 0xdeadbeef, new Error('state mismatch'));
    expect(wrapped.message).toContain('schedule 18/200');
    expect(wrapped.message).toContain('RECONCILIATION_SEED=0x5eed2026');
    expect(wrapped.message).toContain('scheduleSeed=0xdeadbeef');
  });

  it(
    'runs 200 randomized out-of-order, duplicated and replayed schedules with stable terminal/RECONCILING states and audit counts',
    async () => {
      for (let run = 0; run < SCHEDULES; run++) {
        const scheduleSeed = (BASE_SEED + Math.imul(run + 1, 0x9e3779b9)) >>> 0;
        const rand = mulberry32(scheduleSeed);
        const randInt = (maxExclusive: number) => Math.floor(rand() * maxExclusive);

        try {
          const w = makeWorld();
          await w.onboardMerchant();
          const user = await w.newUser();

          const prepConfirmed = await w.readyIntent(user, `prop-conf-${run}-0001`);
          const prepFailed = await w.readyIntent(user, `prop-fail-${run}-0002`);
          const prepThird = await w.readyIntent(user, `prop-thrd-${run}-0003`);

          w.gateway.submitMode = 'timeout-after-apply';
          const intentConfirmed = await w.app.exchange.submit(
            user.actor,
            prepConfirmed.intent.id,
            { signedXdr: w.signFake(prepConfirmed.intent.unsignedXdr!), submitKey: `sub-conf-${run}-01` },
            w.rid(),
          );
          w.gateway.submitMode = 'timeout-before-apply';
          const intentFailed = await w.app.exchange.submit(
            user.actor,
            prepFailed.intent.id,
            { signedXdr: w.signFake(prepFailed.intent.unsignedXdr!), submitKey: `sub-fail-${run}-02` },
            w.rid(),
          );
          w.gateway.submitMode = 'timeout-after-apply';
          const intentThird = await w.app.exchange.submit(
            user.actor,
            prepThird.intent.id,
            { signedXdr: w.signFake(prepThird.intent.unsignedXdr!), submitKey: `sub-thrd-${run}-03` },
            w.rid(),
          );

          const thirdResolution: 'CONFIRMED' | 'FAILED' | 'RECONCILING_ONLY' =
            run % 3 === 0 ? 'RECONCILING_ONLY' : run % 3 === 1 ? 'CONFIRMED' : 'FAILED';
          const ledgerA = 1100 + randInt(900);
          const amountA = `${70 + randInt(5)}.${String(randInt(1_000_000)).padStart(6, '0')}0`;
          const ledgerC = 2100 + randInt(900);
          const amountC = '71.5000000';
          let cursor = 1;
          const uniqueEvents: FixtureEvent[] = [
            buildEventFromGolden(`evt_${run}_a_confirm`, intentConfirmed.txHash!, 'CONFIRMED', cursor++, {
              ledger: ledgerA,
              amountOutActual: amountA,
            }),
            buildEventFromGolden(`evt_${run}_b_fail`, intentFailed.txHash!, 'FAILED', cursor++),
            buildEventFromGolden(`evt_${run}_c_rec1`, intentThird.txHash!, 'RECONCILING', cursor++),
          ];

          if (rand() < 0.7) {
            uniqueEvents.push(buildEventFromGolden(`evt_${run}_a_rec`, intentConfirmed.txHash!, 'RECONCILING', cursor++));
          }
          if (rand() < 0.5) {
            uniqueEvents.push(
              buildEventFromGolden(`evt_${run}_a_confirm_late`, intentConfirmed.txHash!, 'CONFIRMED', cursor++, {
                ledger: ledgerA,
                amountOutActual: amountA,
              }),
            );
          }
          if (rand() < 0.6) {
            uniqueEvents.push(buildEventFromGolden(`evt_${run}_b_rec`, intentFailed.txHash!, 'RECONCILING', cursor++));
          }
          if (rand() < 0.4) {
            uniqueEvents.push(buildEventFromGolden(`evt_${run}_b_fail_late`, intentFailed.txHash!, 'FAILED', cursor++));
          }
          if (thirdResolution === 'CONFIRMED') {
            uniqueEvents.push(
              buildEventFromGolden(`evt_${run}_c_confirm`, intentThird.txHash!, 'CONFIRMED', cursor++, {
                ledger: ledgerC,
                amountOutActual: amountC,
              }),
            );
          } else if (thirdResolution === 'FAILED') {
            uniqueEvents.push(buildEventFromGolden(`evt_${run}_c_fail`, intentThird.txHash!, 'FAILED', cursor++));
          } else if (rand() < 0.5) {
            uniqueEvents.push(buildEventFromGolden(`evt_${run}_c_rec2`, intentThird.txHash!, 'RECONCILING', cursor++));
          }
          if (rand() < 0.6) {
            const foreignHash = `${String(run % 10).repeat(8)}${'f'.repeat(56)}`;
            const foreignStatus: FixtureEvent['status'] = (['CONFIRMED', 'FAILED', 'RECONCILING'] as const)[randInt(3)]!;
            uniqueEvents.push(buildEventFromGolden(`evt_${run}_foreign`, foreignHash, foreignStatus, cursor++));
          }

          const schedule: FixtureEvent[] = [];
          for (const ev of uniqueEvents) {
            const copies = 1 + randInt(3);
            for (let c = 0; c < copies; c++) {
              schedule.push(c === 0 ? ev : { ...ev, ledgerCursor: String(cursor++) });
            }
          }
          shuffleInPlace(schedule, rand);

          const seenIds = new Set<string>();
          for (const ev of schedule) {
            const alreadySeen = seenIds.has(ev.id);
            const beforeAuditLen = alreadySeen ? (await w.app.audit.all()).length : -1;
            const beforeObsLen = alreadySeen ? (await w.app.reconciliation.observations.list()).length : -1;

            const first = await w.app.reconciliation.ingest(ev, w.rid());
            expect(first.duplicate).toBe(alreadySeen);
            seenIds.add(ev.id);

            if (alreadySeen) {
              expect((await w.app.audit.all()).length).toBe(beforeAuditLen);
              expect((await w.app.reconciliation.observations.list()).length).toBe(beforeObsLen);
            }

            // Replaying any event immediately a second time must never change state, observations or audit counts.
            const snapIntents = await w.app.exchange.intents.list();
            const snapAuditLen = (await w.app.audit.all()).length;
            const snapObsLen = (await w.app.reconciliation.observations.list()).length;
            const replay = await w.app.reconciliation.ingest(ev, w.rid());
            expect(replay.duplicate).toBe(true);
            expect(replay.observation).toEqual(first.observation);
            expect(await w.app.exchange.intents.list()).toEqual(snapIntents);
            expect((await w.app.audit.all()).length).toBe(snapAuditLen);
            expect((await w.app.reconciliation.observations.list()).length).toBe(snapObsLen);
          }

          const finalA = (await w.app.exchange.intents.get(intentConfirmed.id))!;
          const finalB = (await w.app.exchange.intents.get(intentFailed.id))!;
          const finalC = (await w.app.exchange.intents.get(intentThird.id))!;

          expect(finalA).toMatchObject({ state: 'CONFIRMED', ledger: ledgerA, amountOutActual: amountA });
          expect(finalB).toMatchObject({ state: 'FAILED', failureReason: 'LEDGER_FAILED' });

          if (thirdResolution === 'CONFIRMED') {
            expect(finalC).toMatchObject({ state: 'CONFIRMED', ledger: ledgerC, amountOutActual: amountC });
          } else if (thirdResolution === 'FAILED') {
            expect(finalC).toMatchObject({ state: 'FAILED', failureReason: 'LEDGER_FAILED' });
          } else {
            expect(finalC.state).toBe('RECONCILING');
          }

          expect(await w.app.guard.isPaused()).toBe(false);
          expect(await w.app.reconciliation.observations.list()).toHaveLength(uniqueEvents.length);
          expect((await w.app.audit.forObject(intentConfirmed.id)).filter((e) => e.action === 'INTENT_CONFIRMED')).toHaveLength(1);
          expect((await w.app.audit.forObject(intentFailed.id)).filter((e) => e.action === 'INTENT_FAILED')).toHaveLength(1);

          const thirdAudit = await w.app.audit.forObject(intentThird.id);
          const thirdTerminalCount = thirdAudit.filter((e) => e.action === 'INTENT_CONFIRMED' || e.action === 'INTENT_FAILED').length;
          expect(thirdTerminalCount).toBe(thirdResolution === 'RECONCILING_ONLY' ? 0 : 1);

          const beforeFullReplayIntents = await w.app.exchange.intents.list();
          const beforeFullReplayObs = await w.app.reconciliation.observations.list();
          const beforeFullReplayAudit = await w.app.audit.all();

          const fullReplayOrder = shuffleInPlace([...schedule], rand);
          for (const ev of fullReplayOrder) {
            const re = await w.app.reconciliation.ingest(ev, w.rid());
            expect(re.duplicate).toBe(true);
          }

          expect(await w.app.exchange.intents.list()).toEqual(beforeFullReplayIntents);
          expect(await w.app.reconciliation.observations.list()).toEqual(beforeFullReplayObs);
          expect(await w.app.audit.all()).toEqual(beforeFullReplayAudit);
        } catch (err) {
          throw formatPropertyFailure(BASE_SEED, run, scheduleSeed, err);
        }
      }
    },
    30_000,
  );
});
