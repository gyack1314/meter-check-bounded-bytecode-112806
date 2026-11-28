import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parseMeter, MeterError, sourceHash } from '../src/meter-lang.mjs';
import { executeSource } from '../src/source-interp.mjs';

const source = await readFile(new URL('../inputs/inspection.meter', import.meta.url), 'utf8');

test('解析项目自带检查程序，保留源行号', () => {
  const ast = parseMeter(source);
  assert.deepEqual(ast.readings.map(r => [r.name, r.once, r.at]), [['R', true, 'gate']]);
  const [repeat, report] = ast.body;
  assert.equal(repeat.kind, 'repeat');
  assert.equal(repeat.bound, 3);
  assert.equal(repeat.line, 2);
  const kinds = repeat.body.map(s => s.kind);
  assert.deepEqual(kinds, ['reserve', 'if', 'if', 'confirm', 'report', 'return']);
  assert.equal(repeat.body[0].line, 3);
  assert.equal(repeat.body[3].kind, 'confirm');
  assert.equal(repeat.body[3].line, 6);
  assert.equal(report.kind, 'report');
  assert.equal(report.code, 'needs_review');
  assert.equal(report.line, 10);
});

test('语法错误带行号', () => {
  assert.throws(() => parseMeter('reading R once at gate\nrepeat at most {\n}'), (e) => {
    assert.ok(e instanceof MeterError);
    assert.match(e.message, /第 2 行/);
    return true;
  });
  assert.throws(() => parseMeter('reading R once at gate\nfrobnicate x'), /未知语句/);
});

test('静态校验：读数须声明、槽位须先预留', () => {
  assert.throws(() => parseMeter('reading R once at gate\nreserve Q as t'), /未声明的读数/);
  assert.throws(() => parseMeter('reading R once at gate\nconfirm t'), /尚未 reserve/);
  assert.throws(() => parseMeter('reading R once at gate\nreading R once at hall'), /重复声明/);
});

test('源级解释器：确认第一张合格读数并保持读数顺序', () => {
  const ast = parseMeter(source);
  const run = executeSource(ast, [{ id: 'v1', value: 14 }, { id: 'v2', value: 16 }]);
  assert.equal(run.outcome, 'returned');
  assert.deepEqual(
    run.events.map(e => [e.op, e.ticket ?? null, e.code ?? null, e.line]),
    [
      ['reserve', 'v1', null, 3],
      ['release', 'v1', null, 5],
      ['reserve', 'v2', null, 3],
      ['confirm', 'v2', null, 6],
      ['report', null, 'pass', 7]
    ]
  );
});

test('源级解释器：没有读数就不能完成（stop missing_R）', () => {
  const ast = parseMeter(source);
  const run = executeSource(ast, []);
  assert.equal(run.outcome, 'stopped');
  assert.equal(run.stopCode, 'missing_R');
  assert.deepEqual(run.events.map(e => e.op), ['reserve', 'stop']);
  assert.equal(run.events[0].absent, true);
});

test('源级解释器：交回的票据不会再次发出', () => {
  const ast = parseMeter(source);
  const run = executeSource(ast, [{ id: 'v1', value: 1 }]);
  assert.deepEqual(run.events.map(e => [e.op, e.ticket ?? null]), [
    ['reserve', 'v1'],
    ['release', 'v1'],
    ['reserve', null],
    ['stop', null]
  ]);
  assert.equal(run.stopCode, 'missing_R');
});

test('源哈希稳定且随文本变化', () => {
  assert.equal(sourceHash(source), sourceHash(source));
  assert.notEqual(sourceHash(source), sourceHash(source + '\n'));
});
