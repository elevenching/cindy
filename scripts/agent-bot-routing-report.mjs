import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function timing(values) {
  const ranked = values.filter(value => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
  if (!ranked.length) return { count: 0 };
  const index = Math.floor(ranked.length / 2);
  return {
    count: ranked.length,
    p50: (ranked[index] + ranked[Math.floor((ranked.length - 1) / 2)]) / 2,
    p95: ranked[Math.ceil(ranked.length * 0.95) - 1],
    max: ranked.at(-1),
  };
}

function percentage(count, total) {
  return total ? Number((count * 100 / total).toFixed(2)) : null;
}

function summarize(turns) {
  const usage = turns.map(turn => {
    const upstream = turn.upstreamCache ?? turn.upstream;
    return upstream?.observation === 'reported' && upstream.inputTokens !== undefined
      ? { input: upstream.inputTokens, cached: upstream.cachedTokens } : turn;
  }).filter(({ input, cached }) => Number.isSafeInteger(input) && input > 0
    && Number.isSafeInteger(cached) && cached >= 0 && cached <= input);
  const upstream = turns.map(turn => turn.upstreamCache ?? turn.upstream);
  const comparable = upstream.filter(attempt =>
    ['preserved', 'input-changed', 'settings-changed', 'upstream-changed'].includes(attempt?.prefix));
  const preserved = comparable.filter(attempt => attempt.prefix === 'preserved');
  const withReads = usage.filter(row => row.cached > 0).length;
  const input = usage.reduce((total, row) => total + row.input, 0);
  const cached = usage.reduce((total, row) => total + row.cached, 0);
  return {
    attempts: turns.length,
    retries: turns.filter(row => row.attempt > 1).length,
    failedAttempts: turns.filter(row => row.failure).length,
    openTimeouts: turns.filter(row => row.failure === 'open-timeout').length,
    openMs: timing(turns.map(row => row.openMs)),
    withUsage: usage.length,
    usageCoveragePct: percentage(usage.length, turns.length),
    withReads,
    readTurnPct: percentage(withReads, usage.length),
    zeroReads: usage.length - withReads,
    upstreamReported: upstream.filter(attempt => attempt?.observation === 'reported').length,
    unavailablePrefix: upstream.filter(attempt => attempt?.prefix === 'unavailable').length,
    comparablePrefix: comparable.length,
    preservedPrefix: preserved.length,
    preservedPrefixPct: percentage(preserved.length, comparable.length),
    preservedWithZeroRead: preserved.filter(attempt => attempt.observation === 'reported' && attempt.cachedTokens === 0).length,
    input, cached, uncached: input - cached,
    weightedReadPct: percentage(cached, input),
    firstTextMs: timing(turns.map(row => row.firstTextMs)),
    modelMs: timing(turns.map(row => row.modelMs)),
  };
}

export function routingReport(samples, events = []) {
  const groups = Map.groupBy(samples, row =>
    [row.engine, row.model, row.effort, row.runtime, row.source].map(x => x ?? '?').join(' / '));
  const users = events.filter(row => row.source === 'user');
  return {
    overall: summarize(samples),
    resumed: summarize(samples.filter(row => row.resumed === true)),
    fresh: summarize(samples.filter(row => row.resumed === false)),
    routing: {
      events: events.length,
      observedOutcomes: events.filter(row => typeof row.failed === 'boolean').length,
      failed: events.filter(row => row.failed === true).length,
      fallback: events.filter(row => row.fallback === true).length,
    },
    users: {
      events: users.length,
      failed: users.filter(row => row.failed === true).length,
      fallback: users.filter(row => row.fallback === true).length,
      combined: users.filter(row => row.combined).length,
      queueMs: timing(users.map(row => row.queueMs)),
      elapsedMs: timing(users.map(row => row.elapsedMs)),
    },
    groups: Object.fromEntries(Array.from(groups, ([key, rows]) => [key, summarize(rows)])),
  };
}

export function parseRoutingReport(text) {
  if (/^\s*[\[{]/.test(text) && !/^\s*\[\d{4}-/.test(text)) {
    const data = JSON.parse(text);
    const samples = Array.isArray(data) ? data : data.measurements?.map(row => row.diagnostic) ?? data.samples;
    if (!Array.isArray(samples)) throw new Error('Expected Agent Bot discriminator samples.');
    return routingReport(samples, data.events);
  }
  const samples = [];
  const events = [];
  const pattern = /^\[\d{4}-[^\n]+?\[maker-ipc\] Agent Bot (discriminator sample|routing timing) \{\r?\n([\s\S]*?)^ \}\s*$/gm;
  for (const [, type, block] of text.matchAll(pattern)) {
    const row = {};
    const upstream = {};
    const fields = /^( {3}| {5})(\w+): (true|false|\d+|'[a-zA-Z0-9_.:/-]+'),?\r?$/gm;
    for (const [, indent, key, value] of block.matchAll(fields)) {
      if (!['engine', 'model', 'effort', 'runtime', 'source', 'attempt', 'resumed', 'failure', 'openMs', 'firstTextMs', 'modelMs',
        'cached', 'input', 'prefix', 'observation', 'inputTokens', 'cachedTokens', 'queueMs', 'elapsedMs', 'combined', 'fallback', 'failed'].includes(key)) continue;
      const target = indent.length === 3 ? row : upstream;
      target[key] = value.startsWith("'") ? value.slice(1, -1) : JSON.parse(value);
    }
    if (type === 'routing timing') events.push(row);
    else samples.push({ ...row, upstreamCache: upstream });
  }
  if (!samples.length) throw new Error('No complete Agent Bot discriminator samples found.');
  return routingReport(samples, events);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  if (!file) throw new Error('Provide a desktop log or sample JSON path.');
  console.log(JSON.stringify(parseRoutingReport(readFileSync(file, 'utf8')), null, 2));
}
