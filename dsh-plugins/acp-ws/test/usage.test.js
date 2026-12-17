import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { readCodexLimits } from '../src/codex-limits.js';
import { authFromStatus, claudeLimits, claudeUsageLimits, codexLimits, copilotQuota, createUsage, dshTokens, tokenCounts } from '../src/usage.js';

const fakeAppServer = fileURLToPath(new URL('../fixtures/fake-app-server.js', import.meta.url));

test('token counts have every ACP field and a total', () => {
  assert.equal(tokenCounts(undefined), undefined);
  assert.equal(tokenCounts({ stopReason: 'end_turn' }), undefined);
  assert.deepEqual(tokenCounts({ inputTokens: 10, outputTokens: 5, cachedReadTokens: 3 }), {
    inputTokens: 10,
    outputTokens: 5,
    cachedReadTokens: 3,
    cachedWriteTokens: 0,
    thoughtTokens: 0,
    totalTokens: 18
  });
  assert.deepEqual(dshTokens({ inputTokens: 60, outputTokens: 7, cacheReadTokens: 40, reasoningTokens: 2, totalTokens: 107 }), {
    inputTokens: 60,
    outputTokens: 7,
    cachedReadTokens: 40,
    cachedWriteTokens: 0,
    thoughtTokens: 2,
    totalTokens: 107
  });
});

test("Claude Code's rate limits become percentages with reset times", () => {
  assert.deepEqual(claudeLimits({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.37, resetsAt: 1800000000 }), [
    { id: 'five_hour', label: '5-hour', usedPercent: 37, resetsAt: '2027-01-15T08:00:00.000Z', status: 'allowed' }
  ]);
  // Some versions name every window at once.
  const both = claudeLimits({
    status: 'allowed',
    rateLimitType: 'five_hour',
    unifiedWindows: {
      five_hour: { utilization: 0.5, resetsAt: 1800000000 },
      seven_day: { utilization: 0.1, resetsAt: 1800500000, status: 'allowed' }
    }
  });
  assert.deepEqual(both.map((limit) => [limit.id, Math.round(limit.usedPercent)]), [['five_hour', 50], ['seven_day', 10]]);
  assert.deepEqual(claudeLimits({ status: 'allowed' }), []);
});

test("Claude's usage endpoint gives every window in percent", () => {
  const limits = claudeUsageLimits({
    five_hour: { utilization: 42, resets_at: '2027-01-15T08:00:00.123456+00:00' },
    seven_day: { utilization: 100, resets_at: null },
    seven_day_opus: null,
    extra_usage: { is_enabled: false, utilization: null }
  });
  assert.deepEqual(limits, [
    { id: 'five_hour', label: '5-hour', usedPercent: 42, resetsAt: '2027-01-15T08:00:00.123Z' },
    { id: 'seven_day', label: 'Weekly', usedPercent: 100, resetsAt: null, status: 'rejected' }
  ]);
  assert.deepEqual(claudeUsageLimits({ error: { type: 'rate_limit_error' } }), []);

  // It updates the windows the agent's events reported, and keeps the others.
  const usage = createUsage();
  usage.claudeRateLimit({ status: 'allowed', rateLimitType: 'seven_day_overage_included', utilization: 0.2, resetsAt: 1800000000 });
  usage.claudeUsage({ five_hour: { utilization: 42, resets_at: null } });
  assert.deepEqual(usage.snapshot().limits.map((limit) => [limit.id, Math.round(limit.usedPercent)]), [
    ['seven_day_overage_included', 20],
    ['five_hour', 42]
  ]);
});

test("Codex's rate limits are named by their window", () => {
  const { limits, plan, credits } = codexLimits({
    rateLimits: {
      limitId: 'codex',
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1800000000 },
      secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: null },
      credits: { unlimited: false, balance: '42' },
      planType: 'pro'
    },
    rateLimitsByLimitId: {
      codex: { limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1800000000 }, planType: 'pro' },
      other: { limitId: 'other', limitName: 'GPT-5 mini', primary: { usedPercent: 3, windowDurationMins: 60 } }
    }
  });
  assert.deepEqual(
    limits.map((limit) => [limit.id, limit.label, limit.usedPercent, limit.status]),
    [
      ['five_hour', '5-hour', 100, 'rejected'],
      ['other:1h', 'GPT-5 mini 1-hour', 3, undefined]
    ]
  );
  assert.equal(plan, 'pro');
  assert.equal(credits, undefined);
  assert.deepEqual(codexLimits({ rateLimits: { credits: { unlimited: false, balance: 42 } } }).credits, { unlimited: false, balance: '42' });
});

test("Copilot's quota is its plan's monthly allowance, and Copilot Free's chat and completions", () => {
  const snapshot = (fields) => ({
    isUnlimitedEntitlement: false,
    entitlementRequests: 1500,
    usedRequests: 0,
    usageAllowedWithExhaustedQuota: false,
    remainingPercentage: 100,
    overage: 0,
    overageAllowedWithExhaustedQuota: false,
    resetDate: '2027-01-01',
    ...fields
  });
  // Used up, with no budget for more: rejected; with one, it goes on as additional usage.
  assert.deepEqual(copilotQuota({ quotaSnapshots: { premium_interactions: snapshot({ remainingPercentage: 0, usedRequests: 1500 }) } }).limits, [
    { id: 'monthly', label: 'Monthly', usedPercent: 100, resetsAt: '2027-01-01T00:00:00.000Z', status: 'rejected' }
  ]);
  assert.deepEqual(
    copilotQuota({ quotaSnapshots: { premium_interactions: snapshot({ remainingPercentage: 0, overage: 42.5, overageAllowedWithExhaustedQuota: true }) } }).limits,
    [{ id: 'monthly', label: 'Monthly, 42.5 additional', usedPercent: 100, resetsAt: '2027-01-01T00:00:00.000Z', status: 'allowed_warning' }]
  );
  // Unlimited: no percentage to show, the credits say so.
  assert.deepEqual(copilotQuota({ quotaSnapshots: { premium_interactions: snapshot({ isUnlimitedEntitlement: true, entitlementRequests: -1 }) } }), {
    limits: [],
    credits: { unlimited: true }
  });
  // Copilot Free counts chat and completions; without a percentage, from the counts.
  const free = copilotQuota({
    quotaSnapshots: {
      chat: snapshot({ entitlementRequests: 50, usedRequests: 5, remainingPercentage: undefined }),
      completions: snapshot({ entitlementRequests: 2000, remainingPercentage: 75 }),
      some_new_type: snapshot({ remainingPercentage: 90, resetDate: 'not a date' })
    }
  }).limits;
  assert.deepEqual(free.map(({ id, label, usedPercent, resetsAt }) => [id, label, usedPercent, resetsAt]), [
    ['chat', 'Monthly chat', 10, '2027-01-01T00:00:00.000Z'],
    ['completions', 'Monthly completions', 25, '2027-01-01T00:00:00.000Z'],
    ['some_new_type', 'Some new type', 10, null]
  ]);
  assert.deepEqual(copilotQuota(undefined), { limits: [] });
  assert.deepEqual(copilotQuota({ quotaSnapshots: { chat: null } }), { limits: [] });
});

test("an agent's reader replaces the login's whole quota", () => {
  const usage = createUsage();
  usage.accountLimits({ limits: [{ id: 'monthly', label: 'Monthly', usedPercent: 10, resetsAt: null }, { id: 'chat', label: 'Chat', usedPercent: 1, resetsAt: null }] });
  usage.accountLimits({ limits: [{ id: 'monthly', label: 'Monthly', usedPercent: 20, resetsAt: null }], credits: { unlimited: false }, plan: 'pro' });
  const { limits, credits, auth } = usage.snapshot();
  assert.deepEqual(limits.map((limit) => [limit.id, limit.usedPercent]), [['monthly', 20]]);
  assert.deepEqual(credits, { unlimited: false });
  assert.deepEqual(auth, { kind: 'subscription', plan: 'pro' });
});

test('the login tells subscriptions from keys', () => {
  assert.deepEqual(authFromStatus({ kind: 'account', label: 'ChatGPT Plus', account: { plan: 'plus', email: 'a@b.c' } }), {
    kind: 'subscription',
    plan: 'plus',
    label: 'ChatGPT Plus'
  });
  assert.deepEqual(authFromStatus({ kind: 'api_key', label: 'OpenAI API key' }), { kind: 'api_key', label: 'OpenAI API key' });
  assert.equal(authFromStatus({ kind: 'none' }), undefined);
});

test('a session adds up its turns and a running cost that starts over', () => {
  let changes = 0;
  const usage = createUsage({ costEstimate: true, onChange: () => changes++ });
  usage.opened('s', { tokens: { inputTokens: 1000, totalTokens: 1000 }, cost: { amount: 2, currency: 'USD' } });
  usage.update('s', { sessionUpdate: 'usage_update', used: 500, size: 1000, cost: { amount: 0.5, currency: 'USD' } });
  usage.update('s', { sessionUpdate: 'usage_update', used: 600, size: 1000, cost: { amount: 0.75, currency: 'USD' } });
  assert.deepEqual(usage.turnEnded('s', { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }), {
    usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 15 },
    cost: { amount: 0.75, currency: 'USD' }
  });
  // Resumed: the agent's query, and its cost, start over.
  usage.opened('s', { tokens: { inputTokens: 1000 } });
  usage.update('s', { sessionUpdate: 'usage_update', used: 100, size: 1000, cost: { amount: 0.1, currency: 'USD' } });
  usage.turnEnded('s', { stopReason: 'end_turn' });
  const [session] = usage.snapshot().sessions;
  assert.equal(session.tokens.inputTokens, 1010);
  assert.equal(session.tokens.totalTokens, 1015);
  assert.equal(session.cost.amount.toFixed(2), '2.85');
  assert.deepEqual(session.context, { used: 100, size: 1000 });
  // The worker's totals count only its own turns.
  assert.equal(usage.snapshot().totals.tokens.totalTokens, 15);
  assert.equal(usage.snapshot().totals.cost.amount.toFixed(2), '0.85');
  assert.ok(changes > 0);
});

test("a session's running counts (Copilot's) give each turn what they grew by", () => {
  const usage = createUsage({ cumulativeTokens: true });
  const turn = (inputTokens, cachedReadTokens, outputTokens) =>
    usage.turnEnded('s', { stopReason: 'end_turn', usage: { inputTokens, cachedReadTokens, outputTokens } }).usage;
  usage.opened('s');
  assert.equal(turn(24752, 0, 16).inputTokens, 24752);
  assert.deepEqual(turn(49647, 24576, 115), {
    inputTokens: 24895,
    outputTokens: 99,
    cachedReadTokens: 24576,
    cachedWriteTokens: 0,
    thoughtTokens: 0,
    totalTokens: 49570
  });
  // Opened again by a new Copilot: its counts start over.
  usage.opened('s');
  assert.equal(turn(25352, 24576, 83).inputTokens, 25352);
  // Smaller counts without an opening also mean it started over.
  assert.equal(turn(100, 0, 1).inputTokens, 100);
  assert.equal(usage.snapshot().sessions[0].tokens.inputTokens, 24752 + 24895 + 25352 + 100);
});

test("keeps the context when a cancelled turn reports it empty (OpenCode's)", () => {
  const usage = createUsage();
  usage.update('s', { sessionUpdate: 'usage_update', used: 0, size: 1000 });
  assert.deepEqual(usage.snapshot().sessions[0].context, { used: 0, size: 1000 });
  usage.update('s', { sessionUpdate: 'usage_update', used: 300, size: 1000 });
  usage.update('s', { sessionUpdate: 'usage_update', used: 0, size: 1000 });
  assert.deepEqual(usage.snapshot().sessions[0].context, { used: 300, size: 1000 });
});

test('counts reported beside ACP go to the turn that ends next', () => {
  const usage = createUsage();
  usage.reported('s', dshTokens({ inputTokens: 10, outputTokens: 5 }));
  usage.reported('s', dshTokens({ inputTokens: 1, outputTokens: 1 }));
  assert.equal(usage.turnEnded('s', { stopReason: 'end_turn' }).usage.totalTokens, 17);
  assert.equal(usage.turnEnded('s', { stopReason: 'end_turn' }), undefined);
});

test('quota is kept per login and survives in what is saved', () => {
  let saves = 0;
  const usage = createUsage({ onAccountChange: () => saves++ });
  usage.guessAuth('subscription');
  usage.claudeRateLimit({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.2, resetsAt: 1800000000 });
  usage.update('s', {
    sessionUpdate: 'usage_update',
    used: 1,
    size: 2,
    _meta: { '_claude/rateLimit': { status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.9, resetsAt: 1800500000 } }
  });
  assert.deepEqual(usage.snapshot().limits.map((limit) => limit.id), ['five_hour', 'seven_day']);
  const saved = usage.saved();
  assert.equal(saved.auth.kind, 'subscription');
  assert.ok(saves >= 3);

  // The next worker starts from it; the agent's own report outranks its files.
  const next = createUsage({ saved });
  assert.equal(next.snapshot().limits.length, 2);
  next.auth({ kind: 'account', account: { plan: 'max' } });
  next.guessAuth('api_key');
  assert.equal(next.authKind, 'subscription');
  // Another login's quota is not this one's.
  next.auth({ kind: 'api_key' });
  assert.deepEqual(next.snapshot().limits, []);
});

test("Codex's limits come from a separate app-server", async () => {
  const limits = await readCodexLimits([process.execPath, fakeAppServer], process.env);
  assert.equal(limits.rateLimits.primary.usedPercent, 37);
  const usage = createUsage();
  usage.codexRateLimits(limits);
  assert.deepEqual(usage.snapshot().auth, { kind: 'subscription', plan: 'plus' });
  assert.deepEqual(usage.snapshot().limits.map((limit) => [limit.label, limit.usedPercent]), [['5-hour', 37], ['Weekly', 12]]);

  await assert.rejects(readCodexLimits([process.execPath, fakeAppServer, '--signed-out'], process.env), /authentication required/);
  await assert.rejects(readCodexLimits([process.execPath, fakeAppServer, '--hang'], process.env, { timeoutMs: 200 }), /in time/);
  await assert.rejects(readCodexLimits(['/nonexistent/codex'], process.env), /ENOENT/);
});
