import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parseMeter, sourceHash } from '../src/meter-lang.mjs';
import { compileProgram } from '../src/compiler.mjs';
import { decodeWorkpiece } from '../src/formats.mjs';
import { executeWorkpiece } from '../src/vm.mjs';
import { truncateReceipt } from '../src/receipts.mjs';
import { reviewObject, workpieceIdOf } from '../src/reviewer.mjs';

const source = await readFile(new URL('../inputs/inspection.meter', import.meta.url), 'utf8');
const targets = JSON.parse(await readFile(new URL('../inputs/targets.json', import.meta.url), 'utf8'));
const unitCosts = targets.unitCosts;
const models = Object.fromEntries(Object.entries(targets).filter(([, v]) => v && Array.isArray(v.instructions)));
const hash = sourceHash(source);
const ast = parseMeter(source);

// 编译并登记两类工件（复核端只认登记过的工件与源版本）
const workpieces = [];
const compiled = {};
for (const model of ['desktop', 'portable']) {
  const wp = compileProgram(ast, model, models[model]);
  wp.sourceHash = hash;
  wp.id = workpieceIdOf(model, wp.bytes);
  compiled[model] = wp;
  workpieces.push({ id: wp.id, model, sourceHash: hash, symbols: wp.symbols, sourceMap: wp.sourceMap, bytes: wp.bytes });
}

function makeReceipt(model, object, readings, receiptId = `${object}:${model}`) {
  const wp = compiled[model];
  const decoded = decodeWorkpiece(model, wp.bytes);
  const run = executeWorkpiece({
    program: decoded.program,
    symbols: wp.symbols,
    counts: decoded.counts,
    readings,
    unitCosts,
    steps: models[model].steps,
    sourceMap: wp.sourceMap
  });
  return {
    receiptId,
    workpieceId: wp.id,
    model,
    sourceHash: hash,
    object,
    readingsSeen: readings.map(r => r.id),
    ...run,
    budget: models[model].steps,
    truncated: false
  };
}

const baseSession = (receipts, arrivals) => ({
  object: 'C1',
  sources: [{ hash, text: source }],
  models,
  unitCosts,
  arrivals,
  workpieces,
  receipts
});

const ARRIVALS = [{ id: 'v1', value: 14 }, { id: 'v2', value: 16 }];

test('两盒回执：旧盒通过可采信；节省指令的工件超额失格且票据转移冲突', () => {
  const desktop = makeReceipt('desktop', 'C1', ARRIVALS);
  const portable = makeReceipt('portable', 'C1', ARRIVALS);
  const v = reviewObject(baseSession([desktop, portable], ARRIVALS));
  assert.equal(v.verdict, 'pass-established');
  assert.deepEqual(v.established, [{ receiptId: 'C1:desktop', report: 'pass', line: 7 }]);
  // 先前已确认的部分仍要可查
  assert.deepEqual(v.ledger.v2, { state: 'confirmed', by: 'C1:desktop', line: 6 });
  const [d, p] = v.receipts;
  assert.equal(d.status, 'accepted');
  assert.equal(p.status, 'partial');
  // 失配能查到原检查步骤与受影响的票据
  const budget = v.findings.find(f => f.kind === 'budget-exceeded');
  assert.deepEqual(budget.sourceStep, { line: 6, text: 'confirm ticket' });
  assert.deepEqual(budget.tickets, ['v2']);
  const conflict = v.findings.find(f => f.kind === 'ticket-transfer-conflict');
  assert.deepEqual(conflict.tickets, ['v2']);
  assert.equal(conflict.establishedBy.by, 'C1:desktop');
  // 同一回执的独立结果不连带作废
  assert.equal(v.partialFacts.length, 1);
  assert.deepEqual(v.partialFacts[0].events.map(e => [e.op, e.ticket]), [['reserve', 'v1'], ['release', 'v1']]);
});

test('同一张票据只允许确认一次：后来的冲突限制签收，先前确认仍可查', () => {
  const first = makeReceipt('desktop', 'C1', ARRIVALS);
  const second = makeReceipt('desktop', 'C1', ARRIVALS, 'C1:desktop-2');
  const v = reviewObject(baseSession([first, second], ARRIVALS));
  assert.equal(v.verdict, 'pass-established');
  assert.deepEqual(v.ledger.v2, { state: 'confirmed', by: 'C1:desktop', line: 6 });
  const [a, b] = v.receipts;
  assert.equal(a.status, 'accepted');
  assert.equal(b.status, 'partial'); // 冲突限制签收，但不整单作废
  const conflict = v.findings.find(f => f.kind === 'confirm-conflict');
  assert.equal(conflict.receiptId, 'C1:desktop-2');
  assert.deepEqual(conflict.tickets, ['v2']);
  assert.deepEqual(conflict.sourceStep, { line: 6, text: 'confirm ticket' });
  // 第二份回执的独立结果（读取并交回 v1）仍可采信为部分事实
  const facts = v.partialFacts.find(p => p.receiptId === 'C1:desktop-2');
  assert.deepEqual(facts.events.map(e => [e.op, e.ticket]), [['reserve', 'v1'], ['release', 'v1']]);
});

test('篡改回执事件会被工件重放识破，并指出原检查步骤', () => {
  const good = makeReceipt('desktop', 'C1', ARRIVALS);
  const tampered = structuredClone(good);
  tampered.receiptId = 'C1:evil';
  tampered.events[3].ticket = 'v1'; // 把确认 v2 改成确认 v1
  const v = reviewObject(baseSession([tampered], ARRIVALS));
  assert.equal(v.verdict, 'not-established');
  assert.equal(v.receipts[0].status, 'rejected');
  assert.equal(v.findings[0].kind, 'receipt-mismatch');
});

test('回执引用未登记的源规则版本即拒收', () => {
  const r = makeReceipt('desktop', 'C1', ARRIVALS);
  r.sourceHash = '0'.repeat(64);
  const v = reviewObject(baseSession([r], ARRIVALS));
  assert.equal(v.receipts[0].status, 'rejected');
  assert.equal(v.findings[0].kind, 'unknown-source');
});

test('被截断的回执只能说明部分结果，不能作为已确认的全程依据', () => {
  const full = makeReceipt('portable', 'C2', [{ id: 'v3', value: 18 }]);
  assert.equal(full.outcome, 'returned'); // 完整运行确实确认过
  const truncated = truncateReceipt(full, 'after-reserve');
  const session = { ...baseSession([truncated], [{ id: 'v3', value: 18 }]), object: 'C2' };
  const v = reviewObject(session);
  assert.equal(v.verdict, 'not-established');
  assert.equal(v.receipts[0].status, 'partial');
  assert.equal(v.ledger.v3, undefined); // 截断回执不能把 v3 记为已确认
  assert.deepEqual(v.partialFacts[0].events.map(e => e.op), ['reserve']);
});

test('没有读数就不能完成的情形可以被采信', () => {
  const r = makeReceipt('desktop', 'no-readings', []);
  const session = { ...baseSession([r], []), object: 'no-readings' };
  const v = reviewObject(session);
  assert.equal(v.verdict, 'cannot-complete');
  assert.deepEqual(v.cannotComplete, { receiptId: 'no-readings:desktop', code: 'missing_R', line: 4 });
  assert.equal(v.receipts[0].status, 'accepted');
});

test('引用未到达票据、虚报额度都被拒收', () => {
  const phantom = makeReceipt('desktop', 'C1', ARRIVALS);
  phantom.readingsSeen = ['v1', 'v2', 'v9'];
  const v1 = reviewObject(baseSession([phantom], ARRIVALS));
  assert.equal(v1.receipts[0].status, 'rejected');
  assert.equal(v1.findings[0].kind, 'phantom-reading');
  assert.deepEqual(v1.findings[0].tickets, ['v9']);

  const greedy = makeReceipt('portable', 'C1', ARRIVALS);
  greedy.budget = 30; // portable 实际额度为 12
  const v2 = reviewObject(baseSession([greedy], ARRIVALS));
  assert.equal(v2.receipts[0].status, 'rejected');
  assert.equal(v2.findings[0].kind, 'budget-tampered');
});

test('不同指令的工件只要符合源检查承诺都可采信', () => {
  // portable 在短路径上完整完成：与 desktop 不同的指令集，同样可采信
  const p = makeReceipt('portable', 'C2', [{ id: 'v3', value: 18 }]);
  const session = { ...baseSession([p], [{ id: 'v3', value: 18 }]), object: 'C2' };
  const v = reviewObject(session);
  assert.equal(v.verdict, 'pass-established');
  assert.equal(v.receipts[0].status, 'accepted');
  assert.deepEqual(v.ledger.v3, { state: 'confirmed', by: 'C2:portable', line: 6 });
});
