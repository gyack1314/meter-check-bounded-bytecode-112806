import { MeterError } from './meter-lang.mjs';

// 源级参考解释器：按 .meter 源规则的字面语义执行，产出可观测事件轨迹。
// 复核端用它从源规则独立重放「实际确认与可观测读数顺序」，
// 与回执中的事件逐项对照，而不依赖任何工件的编译结果。
//
// 票据语义：reserve 按到达顺序取下一张尚未预留过的票据；release 交回
// 未消费的预留（该票据在本次运行中不再发出，但不算已消费）；confirm 才
// 确定消费（一次性）；无可用票据时 reserve 得到 absent。

export function executeSource(program, readings) {
  const tickets = readings.map(r => ({ id: r.id, value: r.value, state: 'available' }));
  const slots = new Map();
  const events = [];
  let seq = 0;
  const emit = (e) => { events.push({ seq: seq++, ...e }); };

  const slotState = (name) => slots.get(name) ?? { state: 'unknown' };

  function execBlock(stmts) {
    for (const st of stmts) {
      const sig = execStmt(st);
      if (sig) return sig;
    }
    return null;
  }

  function execStmt(st) {
    switch (st.kind) {
      case 'reserve': {
        const ticket = tickets.find(t => t.state === 'available');
        if (ticket) {
          ticket.state = 'held';
          slots.set(st.slot, { state: 'held', ticket });
          emit({ op: 'reserve', ticket: ticket.id, slot: st.slot, line: st.line });
        } else {
          slots.set(st.slot, { state: 'absent' });
          emit({ op: 'reserve', ticket: null, absent: true, slot: st.slot, line: st.line });
        }
        return null;
      }
      case 'release': {
        const s = slotState(st.slot);
        if (s.state !== 'held') throw new MeterError(`交回时槽位「${st.slot}」没有持有预留`, st.line);
        s.ticket.state = 'released';
        slots.set(st.slot, { state: 'released' });
        emit({ op: 'release', ticket: s.ticket.id, slot: st.slot, line: st.line });
        return null;
      }
      case 'confirm': {
        const s = slotState(st.slot);
        if (s.state !== 'held') throw new MeterError(`没有读数权限，不能确认（${st.slot}）`, st.line);
        s.ticket.state = 'confirmed';
        slots.set(st.slot, { state: 'confirmed' });
        emit({ op: 'confirm', ticket: s.ticket.id, slot: st.slot, line: st.line });
        return null;
      }
      case 'if': {
        const s = slotState(st.cond.slot);
        let take;
        if (st.cond.kind === 'absent') {
          take = s.state === 'absent';
        } else {
          if (s.state !== 'held') throw new MeterError(`没有读数权限，不能取值（${st.cond.slot}）`, st.cond.line);
          take = s.ticket.value < st.cond.value;
        }
        return take ? execBlock(st.body) : null;
      }
      case 'repeat': {
        for (let i = 0; i < st.bound; i += 1) {
          const sig = execBlock(st.body);
          if (sig && sig.type === 'continue') continue;
          if (sig) return sig;
        }
        return null;
      }
      case 'continue': return { type: 'continue' };
      case 'return': return { type: 'return' };
      case 'stop':
        emit({ op: 'stop', code: st.code, line: st.line });
        return { type: 'stop', code: st.code };
      case 'report':
        emit({ op: 'report', code: st.code, line: st.line });
        return null;
      default:
        throw new MeterError(`未知语句 ${st.kind}`, st.line);
    }
  }

  const sig = execBlock(program.body);
  let outcome = 'completed';
  let stopCode;
  if (sig && sig.type === 'return') outcome = 'returned';
  else if (sig && sig.type === 'stop') { outcome = 'stopped'; stopCode = sig.code; }
  return { events, outcome, stopCode };
}
