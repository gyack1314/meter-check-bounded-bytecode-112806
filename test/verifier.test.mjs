import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parseMeter } from '../src/meter-lang.mjs';
import { compileProgram } from '../src/compiler.mjs';
import { verifyWorkpiece } from '../src/verifier.mjs';
import { encodeWorkpiece } from '../src/formats.mjs';

const source = await readFile(new URL('../inputs/inspection.meter', import.meta.url), 'utf8');
const targets = JSON.parse(await readFile(new URL('../inputs/targets.json', import.meta.url), 'utf8'));
const unitCosts = targets.unitCosts;
const ast = parseMeter(source);

const symbols = { readings: ['R'], codes: ['missing_R'], slots: ['ticket'] };
const craft = (model, program) => encodeWorkpiece(model, program, symbols);

test('合格工件通过安装验证，并报告合流点可用权限', () => {
  const wp = compileProgram(ast, 'desktop', targets.desktop);
  const v = verifyWorkpiece({ model: 'desktop', caps: targets.desktop, bytes: wp.bytes, unitCosts, sourceMap: wp.sourceMap });
  assert.equal(v.ok, true, JSON.stringify(v.checks, null, 2));
  assert.ok(v.checks.every(c => c.ok));
  // 循环回边合流点：能确定槽位权限汇合结果
  assert.ok(v.joins.length >= 1);
  assert.equal(v.joins[0].pc, 0);
});

test('体积装得下仍可能因可行路径超额而存在失格风险（信息项）', () => {
  const wp = compileProgram(ast, 'portable', targets.portable);
  const v = verifyWorkpiece({ model: 'portable', caps: targets.portable, bytes: wp.bytes, unitCosts, sourceMap: wp.sourceMap });
  assert.equal(v.ok, true); // 安装检查通过：格式、指令集、权限均合格
  assert.ok(wp.bytes.length <= targets.portable.bytes); // 体积装得下
  assert.equal(v.worstPath.exceedsSteps, true); // 但存在超过操作额度的可行路径
  assert.ok(v.worstPath.cost > targets.portable.steps);
});

test('没有权限时确认：合流分析拒绝', () => {
  // reserve 之后未经 absent 判定就确认：权限不确定
  const bytes = craft('desktop', [
    { op: 'reserve', reading: 0, slot: 0 },
    { op: 'confirm', slot: 0 },
    { op: 'ret' }
  ]);
  const v = verifyWorkpiece({ model: 'desktop', caps: targets.desktop, bytes, unitCosts });
  assert.equal(v.ok, false);
  const perm = v.checks.find(c => c.name === 'reading-permissions');
  assert.equal(perm.ok, false);
  assert.match(perm.detail, /没有读数权限，不能确认/);
});

test('交回之后再确认：路径上允许放弃预留，但不允许再确认', () => {
  const bytes = craft('desktop', [
    { op: 'reserve', reading: 0, slot: 0 },
    { op: 'branch', cond: 'notAbsent', slot: 0, target: 3 },
    { op: 'stop', code: 0 },
    { op: 'release', slot: 0 },
    { op: 'confirm', slot: 0 },
    { op: 'ret' }
  ]);
  const v = verifyWorkpiece({ model: 'desktop', caps: targets.desktop, bytes, unitCosts });
  assert.equal(v.ok, false);
  assert.match(v.checks.find(c => c.name === 'reading-permissions').detail, /不能确认/);
});

test('分支合流后权限不确定时禁止确认', () => {
  // 一条路径交回、一条路径保留，合流后再确认 → 拒绝
  const bytes = craft('desktop', [
    { op: 'reserve', reading: 0, slot: 0 },          // 0
    { op: 'branch', cond: 'notAbsent', slot: 0, target: 3 }, // 1
    { op: 'stop', code: 0 },                          // 2
    { op: 'cmp', slot: 0, imm: 16 },                  // 3
    { op: 'branch', cond: 'flag', slot: null, target: 6 },   // 4
    { op: 'release', slot: 0 },                       // 5
    { op: 'confirm', slot: 0 },                       // 6 <- 合流：held/released
    { op: 'ret' }                                     // 7
  ]);
  const v = verifyWorkpiece({ model: 'desktop', caps: targets.desktop, bytes, unitCosts });
  assert.equal(v.ok, false);
  assert.match(v.checks.find(c => c.name === 'reading-permissions').detail, /不能确认/);
});

test('无上限循环被拒绝：回边必须经由 loop', () => {
  const bytes = craft('portable', [
    { op: 'jump', target: 0 }
  ]);
  const v = verifyWorkpiece({ model: 'portable', caps: targets.portable, bytes, unitCosts });
  assert.equal(v.ok, false);
  assert.match(v.checks.find(c => c.name === 'bounded-repetition').detail, /loop/);
});

test('体积超额被拒绝', () => {
  const wp = compileProgram(ast, 'portable', targets.portable);
  const v = verifyWorkpiece({ model: 'portable', caps: { ...targets.portable, bytes: 10 }, bytes: wp.bytes, unitCosts });
  assert.equal(v.ok, false);
  assert.equal(v.checks.find(c => c.name === 'size-limit').ok, false);
});

test('指令集之外的操作码被拒绝', () => {
  // desktop 没有 jump：把 portable 工件冒充 desktop 安装
  const wp = compileProgram(ast, 'portable', targets.portable);
  const v = verifyWorkpiece({ model: 'desktop', caps: targets.desktop, bytes: wp.bytes, unitCosts });
  assert.equal(v.ok, false);
  assert.equal(v.checks.find(c => c.name === 'byte-format').ok, false);
});

test('跌出程序末尾（缺少 ret/stop）被拒绝', () => {
  const bytes = craft('desktop', [
    { op: 'reserve', reading: 0, slot: 0 }
  ]);
  const v = verifyWorkpiece({ model: 'desktop', caps: targets.desktop, bytes, unitCosts });
  assert.equal(v.ok, false);
  assert.equal(v.checks.find(c => c.name === 'termination').ok, false);
});

test('desktop 与 portable 的最坏路径成本符合预算定义', () => {
  const d = compileProgram(ast, 'desktop', targets.desktop);
  const p = compileProgram(ast, 'portable', targets.portable);
  const vd = verifyWorkpiece({ model: 'desktop', caps: targets.desktop, bytes: d.bytes, unitCosts });
  const vp = verifyWorkpiece({ model: 'portable', caps: targets.portable, bytes: p.bytes, unitCosts });
  assert.equal(vd.worstPath.cost, 26);
  assert.ok(vd.worstPath.cost <= targets.desktop.steps);
  assert.equal(vp.worstPath.cost, 23);
  assert.ok(vp.worstPath.cost > targets.portable.steps);
});
