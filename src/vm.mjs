// 盒上执行器：运行已安装的工件字节（解码后的指令），消费合成读数票据，
// 按 unitCosts 累计操作成本；一旦下一条指令会使成本超过该型号操作额度，
// 立即中止（budget-exceeded）——该次运行失去资格。
// 产出回执字段：可观测事件（reserve/release/confirm/report/stop，带源行号
// 与累计成本）、结局、成本。回执的票据处置即这些事件的序列。

export function executeWorkpiece({ program, symbols, counts, readings, unitCosts = {}, steps, sourceMap = null }) {
  const tickets = readings.map(r => ({ id: r.id, value: r.value, state: 'available' }));
  const slotCount = counts?.slots ?? symbols.slots.length;
  const slots = new Array(slotCount).fill(null).map(() => ({ state: 'unknown' }));
  const counters = new Map();
  const events = [];
  let seq = 0;
  let cost = 0;
  let flag = false;
  let pc = 0;
  let outcome = 'completed';
  let stopCode;
  let stoppedAt;
  let fault;

  const slotName = (i) => symbols.slots[i] ?? `slot${i}`;
  const codeName = (i) => symbols.codes[i] ?? `code${i}`;
  const lineOf = (p) => (sourceMap ? sourceMap[p] : undefined);
  const emit = (e) => { events.push({ seq: seq++, line: lineOf(pc), cost, ...e }); };

  while (pc < program.length) {
    const ins = program[pc];
    const c = unitCosts[ins.op] ?? unitCosts.default ?? 1;
    if (cost + c > steps) {
      outcome = 'budget-exceeded';
      stoppedAt = { pc, line: lineOf(pc) };
      break;
    }
    cost += c;
    switch (ins.op) {
      case 'reserve': {
        const ticket = tickets.find(t => t.state === 'available');
        if (ticket) {
          ticket.state = 'held';
          slots[ins.slot] = { state: 'held', ticket };
          emit({ op: 'reserve', ticket: ticket.id, slot: slotName(ins.slot) });
        } else {
          slots[ins.slot] = { state: 'absent' };
          emit({ op: 'reserve', ticket: null, absent: true, slot: slotName(ins.slot) });
        }
        pc += 1;
        break;
      }
      case 'release': {
        const s = slots[ins.slot];
        if (s.state !== 'held') { outcome = 'fault'; fault = `指令 ${pc}：交回时没有持有预留`; pc = program.length; break; }
        s.ticket.state = 'released';
        slots[ins.slot] = { state: 'released' };
        emit({ op: 'release', ticket: s.ticket.id, slot: slotName(ins.slot) });
        pc += 1;
        break;
      }
      case 'confirm': {
        const s = slots[ins.slot];
        if (s.state !== 'held') { outcome = 'fault'; fault = `指令 ${pc}：没有读数权限，不能确认`; pc = program.length; break; }
        s.ticket.state = 'confirmed';
        slots[ins.slot] = { state: 'confirmed' };
        emit({ op: 'confirm', ticket: s.ticket.id, slot: slotName(ins.slot) });
        pc += 1;
        break;
      }
      case 'cmp': {
        const s = slots[ins.slot];
        if (s.state !== 'held') { outcome = 'fault'; fault = `指令 ${pc}：没有读数权限，不能取值比较`; pc = program.length; break; }
        flag = s.ticket.value < ins.imm;
        pc += 1;
        break;
      }
      case 'branch': {
        let taken;
        switch (ins.cond) {
          case 'always': taken = true; break;
          case 'absent': taken = slots[ins.slot].state === 'absent'; break;
          case 'notAbsent': taken = slots[ins.slot].state !== 'absent'; break;
          case 'flag': taken = flag; break;
          case 'notFlag': taken = !flag; break;
          default: taken = false;
        }
        pc = taken ? ins.target : pc + 1;
        break;
      }
      case 'loop': {
        const remaining = counters.has(pc) ? counters.get(pc) : ins.count;
        const left = remaining - 1;
        if (left > 0) {
          counters.set(pc, left);
          pc = ins.target;
        } else {
          counters.delete(pc);
          pc += 1;
        }
        break;
      }
      case 'jump':
        pc = ins.target;
        break;
      case 'report':
        emit({ op: 'report', code: codeName(ins.code) });
        pc += 1;
        break;
      case 'stop':
        emit({ op: 'stop', code: codeName(ins.code) });
        outcome = 'stopped';
        stopCode = codeName(ins.code);
        pc = program.length;
        break;
      case 'ret':
        outcome = 'returned';
        pc = program.length;
        break;
      default:
        outcome = 'fault';
        fault = `指令 ${pc}：未知操作 ${ins.op}`;
        pc = program.length;
    }
    if (outcome === 'fault') break;
  }
  return { events, outcome, ...(stopCode ? { stopCode } : {}), ...(stoppedAt ? { stoppedAt } : {}), ...(fault ? { fault } : {}), cost };
}
