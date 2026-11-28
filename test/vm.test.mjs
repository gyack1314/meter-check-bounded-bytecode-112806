import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parseMeter } from '../src/meter-lang.mjs';
import { compileProgram } from '../src/compiler.mjs';
import { decodeWorkpiece } from '../src/formats.mjs';
import { executeWorkpiece } from '../src/vm.mjs';

const source = await readFile(new URL('../inputs/inspection.meter', import.meta.url), 'utf8');
const targets = JSON.parse(await readFile(new URL('../inputs/targets.json', import.meta.url), 'utf8'));
const unitCosts = targets.unitCosts;
const ast = parseMeter(source);

function run(model, readings) {
  const wp = compileProgram(ast, model, targets[model]);
  const decoded = decodeWorkpiece(model, wp.bytes);
  return executeWorkpiece({
    program: decoded.program,
    symbols: wp.symbols,
    counts: decoded.counts,
    readings,
    unitCosts,
    steps: targets[model].steps,
    sourceMap: wp.sourceMap
  });
}

test('desktop 运行 C1：确认 v2 并报告 pass，成本在额度内', () => {
  const run1 = run('desktop', [{ id: 'v1', value: 14 }, { id: 'v2', value: 16 }]);
  assert.equal(run1.outcome, 'returned');
  assert.equal(run1.cost, 17);
  assert.deepEqual(run1.events.map(e => [e.op, e.ticket ?? null, e.code ?? null, e.line]), [
    ['reserve', 'v1', null, 3],
    ['release', 'v1', null, 5],
    ['reserve', 'v2', null, 3],
    ['confirm', 'v2', null, 6],
    ['report', null, 'pass', 7]
  ]);
  assert.ok(run1.cost <= targets.desktop.steps);
});

test('portable 运行 C1：体积装得下但可行路径超过操作额度，运行失去资格', () => {
  const run1 = run('portable', [{ id: 'v1', value: 14 }, { id: 'v2', value: 16 }]);
  assert.equal(run1.outcome, 'budget-exceeded');
  assert.equal(run1.cost, 12);
  assert.deepEqual(run1.events.map(e => [e.op, e.ticket ?? null]), [
    ['reserve', 'v1'],
    ['release', 'v1'],
    ['reserve', 'v2']
  ]);
  // 中止点对应源程序的 confirm 步骤
  assert.equal(run1.stoppedAt.line, 6);
});

test('portable 运行 C2：路径短时在额度内完成并确认', () => {
  const run1 = run('portable', [{ id: 'v3', value: 18 }]);
  assert.equal(run1.outcome, 'returned');
  assert.equal(run1.cost, 9);
  assert.deepEqual(run1.events.map(e => [e.op, e.ticket ?? null, e.code ?? null]), [
    ['reserve', 'v3', null],
    ['confirm', 'v3', null],
    ['report', null, 'pass']
  ]);
});

test('没有读数时按程序说明不能完成', () => {
  const run1 = run('desktop', []);
  assert.equal(run1.outcome, 'stopped');
  assert.equal(run1.stopCode, 'missing_R');
  assert.equal(run1.events[0].absent, true);
  assert.equal(run1.events[1].op, 'stop');
  assert.equal(run1.events[1].code, 'missing_R');
});

test('全部读数不合格时报告 needs_review', () => {
  const run1 = run('desktop', [{ id: 'v1', value: 1 }, { id: 'v2', value: 2 }, { id: 'v3', value: 3 }]);
  assert.equal(run1.outcome, 'returned');
  const reports = run1.events.filter(e => e.op === 'report');
  assert.deepEqual(reports.map(e => e.code), ['needs_review']);
  assert.equal(run1.events.filter(e => e.op === 'confirm').length, 0);
  assert.equal(run1.events.filter(e => e.op === 'release').length, 3);
});

test('重复次数用尽前读数先耗尽时按缺测停止', () => {
  const run1 = run('desktop', [{ id: 'v1', value: 1 }, { id: 'v2', value: 2 }]);
  assert.equal(run1.outcome, 'stopped');
  assert.equal(run1.stopCode, 'missing_R');
});

test('同一票据在同一运行中只能确认一次', () => {
  const run1 = run('desktop', [{ id: 'v1', value: 20 }]);
  assert.equal(run1.events.filter(e => e.op === 'confirm').length, 1);
  assert.equal(run1.events.find(e => e.op === 'confirm').ticket, 'v1');
});
