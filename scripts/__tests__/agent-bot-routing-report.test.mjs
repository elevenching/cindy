import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRoutingReport, routingReport } from '../agent-bot-routing-report.mjs';

test('separates provider hits, misses, missing usage and retries from event timing', () => {
  const result = routingReport([
    { input: 200, cached: 0, resumed: false, modelMs: 5000 },
    { input: 100, cached: 100, resumed: true, modelMs: 100, upstreamCache: {
      observation: 'reported', inputTokens: 100, cachedTokens: 0, prefix: 'unavailable',
    } },
    { input: 300, cached: 240, resumed: true, modelMs: 250, attempt: 2 },
    { input: 0, cached: 0, resumed: true, modelMs: 300 },
  ], [{ source: 'user', queueMs: 130, elapsedMs: 550, combined: true }, { source: 'system', queueMs: 3000 }]);
  assert.equal(result.overall.weightedReadPct, 40);
  assert.equal(result.resumed.weightedReadPct, 60);
  assert.equal(result.resumed.withUsage, 2);
  assert.equal(result.resumed.withReads, 1);
  assert.equal(result.resumed.zeroReads, 1);
  assert.equal(result.resumed.retries, 1);
  assert.equal(result.resumed.unavailablePrefix, 1);
  assert.equal(result.overall.modelMs.p50, 275);
  assert.equal(result.users.queueMs.max, 130);
  assert.equal(result.users.combined, 1);
  assert.equal(routingReport([]).overall.weightedReadPct, null);
});

test('reads only diagnostic fields and omits unrelated text and fingerprints', () => {
  const report = parseRoutingReport(`[2026-01-02] [INFO ] [maker-ipc] Agent Bot discriminator sample {
   model: 'test',
   resumed: true,
   upstreamCache: {
     fingerprint: 'secret',
     observation: 'reported',
     inputTokens: 400,
     cachedTokens: 300
   }
 }
[2026-01-02] [DEBUG] [maker-ipc] Agent Bot routing timing {
   source: 'user',
   queueMs: 25,
   elapsedMs: 1200
 }
`);
  assert.equal(report.resumed.weightedReadPct, 75);
  assert.equal(report.users.elapsedMs.p95, 1200);
  assert.equal(JSON.stringify(report).includes('secret'), false);
  assert.throws(() => parseRoutingReport('unrelated'));
});

test('keeps request continuity, provider usage, weighted reads, event failures and fallbacks independent', () => {
  const rows = [
    { prefix: 'preserved', observation: 'reported', inputTokens: 300, cachedTokens: 0 },
    { prefix: 'preserved', observation: 'reported', inputTokens: 200, cachedTokens: 160 },
    { prefix: 'settings-changed', observation: 'reported', inputTokens: 300, cachedTokens: 40 },
    { prefix: 'no-baseline', observation: 'cache-usage-not-observed' },
    { prefix: 'unavailable', observation: 'request-not-observed' },
  ];
  const report = routingReport(rows.map(upstreamCache => ({ upstreamCache, resumed: true })), [
    { source: 'user', fallback: true, failed: false },
    { source: 'activity_receipt', fallback: true, failed: true },
    { source: 'system' },
  ]);
  assert.equal(report.resumed.preservedPrefixPct, 66.67);
  assert.equal(report.resumed.preservedWithZeroRead, 1);
  assert.equal(report.resumed.readTurnPct, 66.67);
  assert.equal(report.resumed.weightedReadPct, 25);
  assert.equal(report.resumed.usageCoveragePct, 60);
  assert.equal(report.resumed.upstreamReported, 3);
  assert.equal(report.resumed.unavailablePrefix, 1);
  assert.equal(report.fresh.preservedPrefixPct, null);
  assert.deepEqual(report.routing, { events: 3, observedOutcomes: 2, failed: 1, fallback: 2 });
  assert.equal(report.users.failed, 0);
  assert.equal(report.users.fallback, 1);
});

test('accounts for a startup timeout without usage separately from its successful retry', () => {
  const result = routingReport([
    { failure: 'open-timeout', modelMs: 8000, attempt: 1, resumed: false },
    { openMs: 210, firstTextMs: 590, modelMs: 720, attempt: 2, resumed: false, input: 2000, cached: 0 },
  ]);
  assert.equal(result.overall.failedAttempts, 1);
  assert.equal(result.overall.openTimeouts, 1);
  assert.equal(result.overall.retries, 1);
  assert.equal(result.overall.zeroReads, 1);
  assert.equal(result.overall.usageCoveragePct, 50);
  assert.equal(result.overall.openMs.p50, 210);
});
