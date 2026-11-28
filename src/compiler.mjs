import { encodeWorkpiece } from './formats.mjs';

// 编译器：把 .meter 源程序编译为指定型号的字节工件。
// 允许按型号能力变换控制流（desktop 用 loop 回边；无 loop 的型号把
// 定上限重复展开为顺序代码），但保持源规则的实际确认与可观测读数顺序：
// 每条指令都携带源行号，可观测事件的顺序与源级解释器一致。

export class CompileError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CompileError';
  }
}

export function compileProgram(program, model, caps) {
  if (!caps || !Array.isArray(caps.instructions)) {
    throw new CompileError(`型号 ${model} 缺少能力描述`);
  }
  const available = new Set(caps.instructions);
  const symbols = {
    readings: program.readings.map(r => r.name),
    codes: [],
    slots: []
  };
  const indexOf = (list, name) => {
    let i = list.indexOf(name);
    if (i < 0) { list.push(name); i = list.length - 1; }
    return i;
  };
  const slotIndex = (name) => indexOf(symbols.slots, name);
  const codeIndex = (name) => indexOf(symbols.codes, name);
  const readingIndex = (name, line) => {
    const i = symbols.readings.indexOf(name);
    if (i < 0) throw new CompileError(`第 ${line} 行：未声明的读数「${name}」`);
    return i;
  };

  const instrs = [];
  const emit = (ins) => { instrs.push(ins); return instrs.length - 1; };
  // 重复块的 continue 回填上下文栈
  const repeatStack = [];

  function compileStmt(st) {
    switch (st.kind) {
      case 'reserve':
        emit({ op: 'reserve', reading: readingIndex(st.reading, st.line), slot: slotIndex(st.slot), line: st.line });
        return;
      case 'release':
        emit({ op: 'release', slot: slotIndex(st.slot), line: st.line });
        return;
      case 'confirm':
        emit({ op: 'confirm', slot: slotIndex(st.slot), line: st.line });
        return;
      case 'stop':
        emit({ op: 'stop', code: codeIndex(st.code), line: st.line });
        return;
      case 'report':
        emit({ op: 'report', code: codeIndex(st.code), line: st.line });
        return;
      case 'return':
        emit({ op: 'ret', line: st.line });
        return;
      case 'continue': {
        const ctx = repeatStack[repeatStack.length - 1];
        if (!ctx) throw new CompileError(`第 ${st.line} 行：continue 不在重复块内`);
        if (ctx.kind === 'loop') {
          ctx.patches.push(emit({ op: 'branch', cond: 'always', slot: null, target: 0, line: st.line }));
        } else {
          ctx.patches.push(emit({ op: 'jump', target: 0, line: st.line }));
        }
        return;
      }
      case 'if': {
        if (st.cond.kind === 'absent') {
          const br = emit({ op: 'branch', cond: 'notAbsent', slot: slotIndex(st.cond.slot), target: 0, line: st.cond.line });
          compileBlock(st.body);
          instrs[br].target = instrs.length;
        } else {
          emit({ op: 'cmp', slot: slotIndex(st.cond.slot), imm: st.cond.value, line: st.cond.line });
          const br = emit({ op: 'branch', cond: 'notFlag', slot: null, target: 0, line: st.cond.line });
          compileBlock(st.body);
          instrs[br].target = instrs.length;
        }
        return;
      }
      case 'repeat': {
        if (available.has('loop')) {
          const bodyStart = instrs.length;
          const ctx = { kind: 'loop', patches: [] };
          repeatStack.push(ctx);
          compileBlock(st.body);
          repeatStack.pop();
          const loopPc = emit({ op: 'loop', target: bodyStart, count: st.bound, line: st.line });
          for (const pc of ctx.patches) instrs[pc].target = loopPc;
        } else {
          if (!available.has('jump')) {
            throw new CompileError(`型号 ${model} 既无 loop 也无 jump，无法编译第 ${st.line} 行的定上限重复`);
          }
          let lastPatches = [];
          for (let i = 0; i < st.bound; i += 1) {
            const ctx = { kind: 'unroll', patches: [] };
            repeatStack.push(ctx);
            compileBlock(st.body);
            repeatStack.pop();
            if (i < st.bound - 1) {
              for (const pc of ctx.patches) instrs[pc].target = instrs.length;
            } else {
              lastPatches = ctx.patches;
            }
          }
          for (const pc of lastPatches) instrs[pc].target = instrs.length;
        }
        return;
      }
      default:
        throw new CompileError(`第 ${st.line} 行：暂不支持的语句 ${st.kind}`);
    }
  }

  function compileBlock(stmts) {
    for (const st of stmts) compileStmt(st);
  }

  compileBlock(program.body);
  // 源程序末尾视为隐式 return，保证所有路径都以 ret/stop 结束
  const lastLine = program.body.length ? program.body[program.body.length - 1].line : 1;
  emit({ op: 'ret', line: lastLine });

  // 能力检查：生成的每条指令都必须在该型号的指令集内。
  const missing = [...new Set(instrs.map(i => i.op).filter(op => !available.has(op)))].sort();
  if (missing.length) {
    throw new CompileError(`型号 ${model} 的指令集缺少：${missing.join('、')}`);
  }

  const bytes = encodeWorkpiece(model, instrs, symbols);
  return {
    model,
    symbols,
    program: instrs,
    sourceMap: instrs.map(i => i.line),
    bytes
  };
}
