import { decodeWorkpiece, FORMATS } from './formats.mjs';

// 安装前验证：按该型号可理解的字节说明验证工件。
// 1. 字节格式：魔数、版本、操作码、操作数范围、跳转目标、末尾无残留；
// 2. 体积：字节数不超过该型号额度；
// 3. 指令集：只使用该型号支持的指令；
// 4. 有界性：循环只能经由带固定上限的 loop 指令构成；
// 5. 读数权限：在分支合流处做数据流汇合，确定每个槽位仍持有的权限；
//    路径上允许放弃预留，但不允许在没有权限时确认/交回/取值；
// 6. 路径成本：按 unitCosts 枚举可行路径（loop 按上限展开），报告最大成本，
//    供验收台判断「体积装得下但任一可行路径超过操作额度」的风险。

const SLOT_STATES = ['unknown', 'maybe', 'held', 'absent', 'released', 'confirmed', 'top'];

function joinState(a, b) {
  if (a === b) return a;
  return 'top';
}

function joinSlots(a, b) {
  if (!a) return b;
  if (!b) return a;
  const out = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    out[k] = joinState(a[k] ?? 'unknown', b[k] ?? 'unknown');
  }
  return out;
}

function sameSlots(a, b) {
  if (!a || !b) return a === b;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every(k => a[k] === b[k]);
}

// 控制流边：返回 [{pc, taken?}] 形式的后继
function successors(program, pc) {
  const ins = program[pc];
  switch (ins.op) {
    case 'branch':
      return ins.cond === 'always'
        ? [{ pc: ins.target, via: 'always' }]
        : [{ pc: ins.target, via: 'taken' }, { pc: pc + 1, via: 'fall' }];
    case 'jump':
      return [{ pc: ins.target, via: 'always' }];
    case 'loop':
      return [{ pc: ins.target, via: 'back' }, { pc: pc + 1, via: 'exit' }];
    case 'stop':
    case 'ret':
      return [];
    default:
      return [{ pc: pc + 1, via: 'fall' }];
  }
}

export function verifyWorkpiece({ model, caps, bytes, unitCosts = {}, sourceMap = null }) {
  const checks = [];
  const record = (name, ok, detail) => {
    checks.push({ name, ok, ...(detail ? { detail } : {}) });
    return ok;
  };
  const lineOf = (pc) => (sourceMap && sourceMap[pc] !== undefined ? `（源第 ${sourceMap[pc]} 行）` : '');

  // 1. 字节格式
  let decoded = null;
  try {
    decoded = decodeWorkpiece(model, bytes);
    record('byte-format', true, `按 ${model} 字节说明解码成功，共 ${decoded.program.length} 条指令`);
  } catch (error) {
    record('byte-format', false, error.message);
    return { ok: false, checks };
  }
  const { program, counts } = decoded;

  // 2. 体积
  record('size-limit', bytes.length <= caps.bytes,
    `工件 ${bytes.length} 字节，型号额度 ${caps.bytes} 字节`);

  // 3. 指令集
  const allowed = new Set(caps.instructions);
  const foreign = [...new Set(program.map(i => i.op).filter(op => !allowed.has(op)))].sort();
  record('instruction-set', foreign.length === 0,
    foreign.length ? `出现型号不支持的指令：${foreign.join('、')}` : '全部指令均在型号指令集内');

  // 4. 有界性：任何回边都必须经过 loop 指令
  const cycleOk = checkBoundedCycles(program);
  record('bounded-repetition', cycleOk.ok, cycleOk.detail);

  // 5. 读数权限数据流分析（分支合流）
  const perm = analyzePermissions(program, counts.slots, lineOf);
  record('reading-permissions', perm.errors.length === 0,
    perm.errors.length ? perm.errors.join('；') : '各合流点的可用量与读数权限均可确定');

  // 6. 可行路径成本（信息项，不阻断安装；运行期超额会失去资格）
  const costOf = (ins) => unitCosts[ins.op] ?? unitCosts.default ?? 1;
  const paths = enumeratePaths(program, costOf);
  record('termination', paths.fallsOffEnd === false,
    paths.fallsOffEnd ? '存在直接跌出程序末尾的路径，缺少 ret/stop' : '所有路径均以 ret/stop 结束');
  const steps = caps.steps;
  const risk = paths.maxCost > steps;
  record('path-budget', true,
    `可行路径最大成本 ${paths.maxCost}，操作额度 ${steps}${risk ? '（存在超额路径，实际运行若走该路径将失去资格）' : ''}`);

  const ok = checks.every(c => c.ok);
  return {
    ok,
    checks,
    joins: perm.joins,
    worstPath: { cost: paths.maxCost, instructions: paths.maxLength, exceedsSteps: risk }
  };
}

function checkBoundedCycles(program) {
  // 在 (pc, loop计数) 展开图上找环：普通 CFG 中的环必须包含 loop 指令
  const color = new Array(program.length).fill(0); // 0 白 1 灰 2 黑
  const inStack = [];
  let bad = null;
  const dfs = (pc) => {
    if (bad || pc >= program.length) return;
    color[pc] = 1;
    inStack.push(pc);
    for (const { pc: next } of successors(program, pc)) {
      if (next >= program.length) continue;
      if (color[next] === 1) {
        const cycle = inStack.slice(inStack.indexOf(next));
        if (!cycle.some(p => program[p].op === 'loop')) {
          bad = `指令 ${next} 附近存在不经过 loop 的循环（${cycle.join(' → ')}）`;
          return;
        }
      } else if (color[next] === 0) {
        dfs(next);
        if (bad) return;
      }
    }
    inStack.pop();
    color[pc] = 2;
  };
  dfs(0);
  return bad ? { ok: false, detail: bad } : { ok: true, detail: '循环均经由固定上限的 loop 指令' };
}

function analyzePermissions(program, slotCount, lineOf) {
  const keys = Array.from({ length: slotCount }, (_, i) => i);
  const entry = Object.fromEntries(keys.map(k => [k, 'unknown']));
  const states = new Array(program.length).fill(null);
  states[0] = entry;
  const joins = [];
  const predCount = new Array(program.length).fill(0);
  program.forEach((ins, pc) => {
    for (const { pc: s } of successors(program, pc)) {
      if (s < program.length) predCount[s] += 1;
    }
  });
  if (program.length) predCount[0] += 1; // 入口

  const errors = [];
  const worklist = [0];
  let guard = 0;
  while (worklist.length) {
    if (++guard > 10000) { errors.push('数据流分析未收敛'); break; }
    const pc = worklist.shift();
    const inState = states[pc];
    if (!inState) continue;
    const ins = program[pc];
    const outEdges = [];
    const clone = (s) => ({ ...s });
    switch (ins.op) {
      case 'reserve': {
        const out = clone(inState);
        out[ins.slot] = 'maybe';
        outEdges.push({ pc: pc + 1, state: out });
        break;
      }
      case 'release': {
        if (inState[ins.slot] !== 'held') {
          errors.push(`指令 ${pc}${lineOf(pc)}：交回时不能确定持有预留（当前 ${SLOT_STATES.includes(inState[ins.slot]) ? inState[ins.slot] : '?'}）`);
        }
        const out = clone(inState);
        out[ins.slot] = 'released';
        outEdges.push({ pc: pc + 1, state: out });
        break;
      }
      case 'confirm': {
        if (inState[ins.slot] !== 'held') {
          errors.push(`指令 ${pc}${lineOf(pc)}：没有读数权限，不能确认`);
        }
        const out = clone(inState);
        out[ins.slot] = 'confirmed';
        outEdges.push({ pc: pc + 1, state: out });
        break;
      }
      case 'cmp': {
        if (inState[ins.slot] !== 'held') {
          errors.push(`指令 ${pc}${lineOf(pc)}：没有读数权限，不能取值比较`);
        }
        outEdges.push({ pc: pc + 1, state: clone(inState) });
        break;
      }
      case 'branch': {
        const refine = (state, whenAbsent, whenHeld) => {
          const cur = state[ins.slot];
          if (cur === 'maybe') return whenAbsent ? 'absent' : 'held';
          if (cur === 'absent') return whenAbsent ? 'absent' : null; // 不可行
          if (cur === 'held') return whenAbsent ? null : 'held';
          return cur; // top/其他：保持
        };
        if (ins.cond === 'absent' || ins.cond === 'notAbsent') {
          const forTaken = clone(inState);
          const forFall = clone(inState);
          if (ins.cond === 'absent') {
            forTaken[ins.slot] = refine(inState, true, false);
            forFall[ins.slot] = refine(inState, false, true);
          } else {
            forTaken[ins.slot] = refine(inState, false, true);
            forFall[ins.slot] = refine(inState, true, false);
          }
          if (forTaken[ins.slot]) outEdges.push({ pc: ins.target, state: forTaken });
          if (forFall[ins.slot]) outEdges.push({ pc: pc + 1, state: forFall });
        } else if (ins.cond === 'always') {
          outEdges.push({ pc: ins.target, state: clone(inState) });
        } else {
          outEdges.push({ pc: ins.target, state: clone(inState) });
          outEdges.push({ pc: pc + 1, state: clone(inState) });
        }
        break;
      }
      case 'jump':
        outEdges.push({ pc: ins.target, state: clone(inState) });
        break;
      case 'loop':
        outEdges.push({ pc: ins.target, state: clone(inState) });
        outEdges.push({ pc: pc + 1, state: clone(inState) });
        break;
      case 'stop':
      case 'ret':
        break;
      default:
        outEdges.push({ pc: pc + 1, state: clone(inState) });
    }
    for (const { pc: succ, state } of outEdges) {
      if (succ >= program.length) continue;
      const merged = joinSlots(states[succ], state);
      if (!sameSlots(merged, states[succ])) {
        states[succ] = merged;
        worklist.push(succ);
      }
    }
  }
  program.forEach((ins, pc) => {
    if (predCount[pc] >= 2 && states[pc]) {
      joins.push({ pc, slots: Object.fromEntries(Object.entries(states[pc]).map(([k, v]) => [`slot${k}`, v])) });
    }
  });
  return { errors, joins };
}

// 在 (pc, loop剩余计数) 状态空间上枚举可行路径，求最大成本。
// 无 loop 的环由 bounded-repetition 检查拒绝；此处用 busy 集合截断，避免无限递归。
function enumeratePaths(program, costOf) {
  const memo = new Map();
  const busy = new Set();
  let fallsOffEnd = false;
  const key = (pc, counters) => `${pc}|${JSON.stringify(counters)}`;
  const dfs = (pc, counters) => {
    if (pc >= program.length) {
      fallsOffEnd = true;
      return { cost: 0, length: 0 };
    }
    const k = key(pc, counters);
    if (memo.has(k)) return memo.get(k);
    if (busy.has(k)) return { cost: 0, length: 0 };
    busy.add(k);
    const ins = program[pc];
    const c = costOf(ins);
    let best = { cost: -1, length: 0 };
    const consider = (nextPc, nextCounters) => {
      const rest = dfs(nextPc, nextCounters);
      const total = { cost: c + rest.cost, length: 1 + rest.length };
      if (total.cost > best.cost) best = total;
    };
    switch (ins.op) {
      case 'stop':
      case 'ret':
        best = { cost: c, length: 1 };
        break;
      case 'branch':
        consider(ins.target, counters);
        if (ins.cond !== 'always') consider(pc + 1, counters);
        break;
      case 'jump':
        consider(ins.target, counters);
        break;
      case 'loop': {
        const remaining = counters[pc] ?? ins.count;
        if (remaining > 1) consider(ins.target, { ...counters, [pc]: remaining - 1 });
        const exitCounters = { ...counters };
        delete exitCounters[pc];
        consider(pc + 1, exitCounters);
        break;
      }
      default:
        consider(pc + 1, counters);
    }
    memo.set(k, best);
    busy.delete(k);
    return best;
  };
  const worst = dfs(0, {});
  return { maxCost: worst.cost, maxLength: worst.length, fallsOffEnd };
}
