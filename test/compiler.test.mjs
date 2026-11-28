import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parseMeter } from '../src/meter-lang.mjs';
import { compileProgram, CompileError } from '../src/compiler.mjs';
import { decodeWorkpiece, FORMATS } from '../src/formats.mjs';

const source = await readFile(new URL('../inputs/inspection.meter', import.meta.url), 'utf8');
const targets = JSON.parse(await readFile(new URL('../inputs/targets.json', import.meta.url), 'utf8'));
const ast = parseMeter(source);

test('desktop 用 loop 回边编译定上限重复', () => {
  const wp = compileProgram(ast, 'desktop', targets.desktop);
  const ops = wp.program.map(i => i.op);
  assert.ok(ops.includes('loop'));
  assert.ok(!ops.includes('jump'));
  const loop = wp.program.find(i => i.op === 'loop');
  assert.equal(loop.count, 3);
  assert.equal(loop.target, 0);
  // 每条指令都带源行号
  assert.equal(wp.sourceMap.length, wp.program.length);
  assert.equal(wp.program[0].line, 3); // reserve R as ticket
  const confirmPc = wp.program.findIndex(i => i.op === 'confirm');
  assert.equal(wp.sourceMap[confirmPc], 6);
});

test('portable 无 loop，展开为三段顺序代码', () => {
  const wp = compileProgram(ast, 'portable', targets.portable);
  const ops = wp.program.map(i => i.op);
  assert.ok(!ops.includes('loop'));
  assert.equal(ops.filter(o => o === 'reserve').length, 3);
  assert.equal(ops.filter(o => o === 'confirm').length, 3);
  assert.ok(ops.includes('jump'));
  // 体积恰好装下
  assert.ok(wp.bytes.length <= targets.portable.bytes);
});

test('compact 缺少 stop 指令，编译即拒绝', () => {
  assert.throws(() => compileProgram(ast, 'compact', targets.compact), (e) => {
    assert.ok(e instanceof CompileError);
    assert.match(e.message, /stop/);
    return true;
  });
});

test('字节工件可按型号格式往返编解码', () => {
  for (const model of ['desktop', 'portable']) {
    const wp = compileProgram(ast, model, targets[model]);
    const decoded = decodeWorkpiece(model, wp.bytes);
    assert.equal(decoded.program.length, wp.program.length);
    assert.deepEqual(decoded.program, wp.program.map(({ line, ...rest }) => rest));
    assert.equal(decoded.counts.slots, wp.symbols.slots.length);
    assert.equal(decoded.counts.readings, wp.symbols.readings.length);
    assert.equal(decoded.counts.codes, wp.symbols.codes.length);
  }
});

test('不同型号字节格式不同：魔数与指令宽度', () => {
  assert.notEqual(FORMATS.desktop.magic, FORMATS.portable.magic);
  const d = compileProgram(ast, 'desktop', targets.desktop);
  const p = compileProgram(ast, 'portable', targets.portable);
  assert.notEqual(d.bytes.subarray(0, 4).toString('latin1'), p.bytes.subarray(0, 4).toString('latin1'));
  // desktop 的 branch 比 portable 宽（target 两字节对一字节）
  assert.ok(d.bytes.length !== p.bytes.length);
});

test('解码拒绝损坏的字节', () => {
  const wp = compileProgram(ast, 'desktop', targets.desktop);
  const badMagic = Buffer.from(wp.bytes);
  badMagic[0] = 0x00;
  assert.throws(() => decodeWorkpiece('desktop', badMagic), /魔数不符/);
  const badOpcode = Buffer.from(wp.bytes);
  badOpcode[badOpcode.length - 1] = 0x7f;
  assert.throws(() => decodeWorkpiece('desktop', badOpcode), /操作码|指令集/);
  assert.throws(() => decodeWorkpiece('desktop', wp.bytes.subarray(0, 3)), /过短/);
  const trailing = Buffer.concat([wp.bytes, Buffer.from([0])]);
  assert.throws(() => decodeWorkpiece('desktop', trailing), /多出/);
});

test('continue 不在重复块内属于编译错误', () => {
  const bad = parseMeter('reading R once at gate\ncontinue');
  assert.throws(() => compileProgram(bad, 'desktop', targets.desktop), /continue 不在重复块内/);
});
