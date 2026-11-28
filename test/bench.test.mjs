import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBench } from '../bench.mjs';
import { reviewSession } from '../review.mjs';

const benchEntry = fileURLToPath(new URL('../bench.mjs', import.meta.url));
const reviewEntry = fileURLToPath(new URL('../review.mjs', import.meta.url));

test('验收台：编译、安装两类工件、运行并复核主场景', async () => {
  const bench = await createBench({});
  // 安装结果：desktop/portable 合格，compact 因指令集缺少 stop 被拒
  assert.equal(bench.installs.desktop.ok, true);
  assert.equal(bench.installs.portable.ok, true);
  assert.equal(bench.installs.compact.ok, false);
  assert.match(bench.installs.compact.error, /stop/);
  // portable 体积装得下但存在超额可行路径
  assert.ok(bench.installs.portable.bytes <= bench.models.portable.bytes);
  assert.equal(bench.installs.portable.verification.worstPath.exceedsSteps, true);

  const { log, reviews } = bench.runScenario(bench.scenarioEvents.events);
  assert.deepEqual(log.map(e => [e.action, e.ok]), [
    ['arrive', true], ['arrive', true],
    ['run', true], ['recover-receipt', true],
    ['run', true], ['submit-receipt', true],
    ['review', true]
  ]);
  const review = reviews.C1;
  assert.equal(review.verdict, 'pass-established');
  assert.deepEqual(review.ledger.v2, { state: 'confirmed', by: 'C1:desktop', line: 6 });
  assert.equal(review.receipts.find(r => r.receiptId === 'C1:portable').status, 'partial');
  assert.ok(review.findings.some(f => f.kind === 'budget-exceeded' && f.sourceStep.line === 6));
  assert.ok(review.findings.some(f => f.kind === 'ticket-transfer-conflict' && f.tickets.includes('v2')));
});

test('验收台：备选场景覆盖缺读数与截断回执', async () => {
  const bench = await createBench({});
  const { reviews } = bench.runScenario(bench.scenarioEvents.alternate);
  assert.equal(reviews['no-readings'].verdict, 'cannot-complete');
  assert.equal(reviews['no-readings'].cannotComplete.code, 'missing_R');
  const c2 = reviews.C2;
  assert.equal(c2.verdict, 'not-established');
  assert.equal(c2.ledger.v3, undefined);
  assert.equal(c2.receipts[0].truncated, true);
  assert.deepEqual(c2.partialFacts[0].events.map(e => e.op), ['reserve']);
});

test('验收台能编译自定义流程并实际运行', async () => {
  const custom = [
    'reading R once at gate',
    'reserve R as t',
    'if absent(t) { stop missing_R }',
    'confirm t',
    'report pass',
    'return'
  ].join('\n');
  const bench = await createBench({ sourceText: custom, targets: JSON.parse(await readFile(new URL('../inputs/targets.json', import.meta.url), 'utf8')) });
  assert.equal(bench.installs.desktop.ok, true);
  assert.equal(bench.installs.portable.ok, true);
  const { reviews } = bench.runScenario([
    ['arrive', 'w1', 0],
    ['run', 'portable', 'D1'],
    ['submit-receipt', 'portable', 'D1'],
    ['review', 'D1']
  ]);
  assert.equal(reviews.D1.verdict, 'pass-established');
  assert.deepEqual(reviews.D1.ledger.w1.state, 'confirmed');
});

test('复核入口 CLI：从会话文件独立复核', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bench-session-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const benchRun = spawnSync(process.execPath, [benchEntry, '--emit-session', dir], { encoding: 'utf8' });
  assert.equal(benchRun.status, 0, benchRun.stderr);
  const out = JSON.parse(benchRun.stdout);
  assert.equal(out.scenarios.events.reviews.C1.verdict, 'pass-established');
  const review = spawnSync(process.execPath, [reviewEntry, join(dir, 'session-events.json'), 'C1'], { encoding: 'utf8' });
  assert.equal(review.status, 0, review.stderr);
  const verdict = JSON.parse(review.stdout).C1;
  assert.equal(verdict.verdict, 'pass-established');
  assert.equal(verdict.ledger.v2.by, 'C1:desktop');
  // 与验收台内联复核结论一致
  assert.deepEqual(verdict, reviewSession(JSON.parse(await readFile(join(dir, 'session-events.json'), 'utf8'))).C1);
});
