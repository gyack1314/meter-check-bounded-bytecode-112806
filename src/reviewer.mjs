import { createHash } from 'node:crypto';
import { parseMeter } from './meter-lang.mjs';
import { executeSource } from './source-interp.mjs';
import { decodeWorkpiece } from './formats.mjs';
import { verifyWorkpiece } from './verifier.mjs';
import { executeWorkpiece } from './vm.mjs';
import { compareTraces, traceKey } from './receipts.mjs';

// 独立复核：不采信验收台的编译/运行结论，自行完成
//   · 源规则版本核对（回执必须引用已登记的源版本）；
//   · 工件字节按型号格式重新验证（安装前检查在复核端重放）；
//   · 工件字节重新执行，核对回执记录的实际路径与预算；
//   · 源规则重新解释，核对可观测确认与读数顺序符合源检查承诺；
//   · 跨回执的票据台账：每张票据只允许确认一次；先前已确认的部分
//     始终可查；后来的冲突限制签收，但不连带作废同一回执的独立结果。
// 不同型号、不同指令的工件，只要能证明符合源检查承诺，都可采信。

export function workpieceIdOf(model, bytes) {
  const hex = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  return `wp-${model}-${hex}`;
}

function asBuffer(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes;
  if (typeof bytes === 'string') return Buffer.from(bytes, 'base64');
  return Buffer.from(bytes);
}

export function reviewObject({ object, sources, models, unitCosts = {}, arrivals = [], workpieces = [], receipts = [] }) {
  const sourceByHash = new Map(sources.map(s => [s.hash, s]));
  const findings = [];
  const receiptReports = [];
  const ledger = {}; // ticket -> {state, by?, line?}
  const established = [];
  const partialFacts = [];
  let cannotComplete = null;

  const sourceLineText = (source, line) => {
    if (!source || line === undefined || line === null) return null;
    const text = source.text.split('\n')[line - 1];
    return text === undefined ? null : text.trim();
  };

  for (const receipt of receipts) {
    const rep = {
      receiptId: receipt.receiptId,
      model: receipt.model,
      workpieceId: receipt.workpieceId,
      outcome: receipt.outcome,
      cost: receipt.cost,
      budget: receipt.budget,
      truncated: receipt.truncated === true,
      conformance: null,
      status: null,
      findings: []
    };
    receiptReports.push(rep);
    let source = sourceByHash.get(receipt.sourceHash) ?? null;
    const addFinding = (kind, detail, opts = {}) => {
      const line = opts.line ?? null;
      const finding = {
        kind,
        receiptId: receipt.receiptId,
        object: receipt.object,
        sourceStep: line !== null ? { line, text: sourceLineText(source, line) } : null,
        tickets: opts.tickets ?? [],
        detail,
        ...(opts.establishedBy ? { establishedBy: opts.establishedBy } : {})
      };
      rep.findings.push(finding);
      findings.push(finding);
      return finding;
    };
    const reject = (kind, detail, opts = {}) => {
      addFinding(kind, detail, opts);
      rep.status = 'rejected';
    };

    // 1. 源规则版本
    if (!source) {
      reject('unknown-source', `回执引用的源规则版本 ${String(receipt.sourceHash).slice(0, 12)}… 未登记`);
    }
    // 2. 工件身份与安装前验证（复核端独立重放）
    const wp = workpieces.find(w => w.id === receipt.workpieceId) ?? null;
    let decoded = null;
    if (!wp) {
      if (rep.status !== 'rejected') reject('unknown-workpiece', `回执引用的工件 ${receipt.workpieceId} 未登记`);
    } else {
      const wpBytes = asBuffer(wp.bytes);
      if (workpieceIdOf(wp.model, wpBytes) !== wp.id) {
        reject('workpiece-id-mismatch', '工件字节与工件身份不符');
      }
      if (wp.model !== receipt.model) {
        reject('model-mismatch', `回执型号 ${receipt.model} 与工件型号 ${wp.model} 不符`);
      }
      if (wp.sourceHash !== receipt.sourceHash) {
        reject('workpiece-source-mismatch', '工件对应的源规则版本与回执不一致');
      }
      const verification = verifyWorkpiece({
        model: wp.model,
        caps: models[wp.model],
        bytes: wpBytes,
        unitCosts,
        sourceMap: wp.sourceMap ?? null
      });
      if (!verification.ok && rep.status !== 'rejected') {
        const failed = verification.checks.filter(c => !c.ok).map(c => `${c.name}: ${c.detail}`).join('；');
        reject('workpiece-not-verified', `工件未通过安装前验证：${failed}`);
      }
      if (rep.status !== 'rejected') {
        decoded = decodeWorkpiece(wp.model, wpBytes);
      }
    }
    // 3. 预算字段不得虚报
    const caps = models[receipt.model];
    if (!caps) {
      if (rep.status !== 'rejected') reject('unknown-model', `未知型号 ${receipt.model}`);
    } else if (receipt.budget !== caps.steps && rep.status !== 'rejected') {
      reject('budget-tampered', `回执申报的操作额度 ${receipt.budget} 与型号额度 ${caps.steps} 不符`);
    }
    // 4. 读数必须真实到达过
    const seen = receipt.readingsSeen ?? [];
    const values = [];
    for (const id of seen) {
      const a = arrivals.find(x => x.id === id);
      if (!a && rep.status !== 'rejected') reject('phantom-reading', `回执引用了未到达的读数票据 ${id}`, { tickets: [id] });
      if (a) values.push({ id: a.id, value: a.value });
    }
    if (rep.status === 'rejected') continue;

    // 5. 工件字节重新执行：回执必须如实记录实际路径与预算
    const rerun = executeWorkpiece({
      program: decoded.program,
      symbols: wp.symbols,
      counts: decoded.counts,
      readings: values,
      unitCosts,
      steps: caps.steps,
      sourceMap: wp.sourceMap ?? null
    });
    const mismatch = receiptMismatch(rerun, receipt);
    if (mismatch) {
      reject('receipt-mismatch', `回执与工件重放结果不一致：${mismatch}`);
      continue;
    }

    // 6. 源规则重新解释：可观测确认与读数顺序必须符合源检查承诺
    const parsed = parseMeter(source.text);
    const expected = executeSource(parsed, values);
    const cmp = compareTraces(expected.events, receipt.events);
    rep.conformance = cmp.kind === 'equal' ? 'conformant' : cmp.kind;
    if (cmp.kind === 'divergent') {
      const at = cmp.expected ?? cmp.actual;
      reject('trace-divergence',
        `第 ${cmp.index + 1} 个可观测事件与源规则不符：期望 ${describe(cmp.expected)}，实际 ${describe(cmp.actual)}`,
        { line: at?.line ?? null, tickets: [cmp.expected?.ticket ?? cmp.actual?.ticket].filter(Boolean) });
      continue;
    }
    if (cmp.kind === 'prefix' && !(receipt.truncated || receipt.outcome === 'budget-exceeded')) {
      reject('incomplete-receipt',
        `回执在源第 ${cmp.next?.line} 步之前中断，却未声明截断或预算耗尽`,
        { line: cmp.next?.line ?? null, tickets: [cmp.next?.ticket].filter(Boolean) });
      continue;
    }

    // 7. 预算耗尽：该次运行失去资格（软结论，已发生的部分仍可为事实）
    if (receipt.outcome === 'budget-exceeded') {
      addFinding('budget-exceeded',
        `实际路径成本超过操作额度 ${caps.steps}，运行失去资格`,
        { line: receipt.stoppedAt?.line ?? null, tickets: lastReserveTickets(receipt) });
    }

    // 8. 票据处置：回执内部有效性 + 跨回执台账
    const held = new Set();
    let internalBad = null;
    for (const e of receipt.events) {
      if (e.op === 'reserve' && e.ticket !== null && e.ticket !== undefined) {
        if (held.has(e.ticket)) internalBad = `票据 ${e.ticket} 在未交回前被重复预留`;
        held.add(e.ticket);
      }
      if ((e.op === 'release' || e.op === 'confirm') && !held.has(e.ticket)) {
        internalBad = `票据 ${e.ticket} 在未预留的情况下被${e.op === 'release' ? '交回' : '确认'}`;
      }
      if (e.op === 'release' || e.op === 'confirm') held.delete(e.ticket);
    }
    if (internalBad) {
      reject('invalid-transfer', `回执内部票据处置不成立：${internalBad}`, { tickets: [...held] });
      continue;
    }

    const transfers = receipt.events.filter(e => (e.op === 'reserve' || e.op === 'release' || e.op === 'confirm') && e.ticket);
    const cleanRun = !receipt.truncated && receipt.outcome !== 'budget-exceeded' && rep.conformance === 'conformant';
    const conflictedTickets = new Set();
    const conflictsWithLedger = (e) => {
      const cur = ledger[e.ticket];
      return cur && cur.state === 'confirmed' && cur.by !== receipt.receiptId ? cur : null;
    };
    if (cleanRun) {
      // 合格回执：票据转移入账；与已入账确认冲突的处置不予签收
      for (const e of transfers) {
        const cur = conflictsWithLedger(e);
        if (cur) {
          addFinding(e.op === 'confirm' ? 'confirm-conflict' : 'ticket-transfer-conflict',
            `票据 ${e.ticket} 已由 ${cur.by} 确认，本次${e.op === 'reserve' ? '预留' : e.op === 'release' ? '交回' : '确认'}不予签收`,
            { line: e.line ?? null, tickets: [e.ticket], establishedBy: cur });
          conflictedTickets.add(e.ticket);
          continue;
        }
        if (e.op === 'confirm') {
          ledger[e.ticket] = { state: 'confirmed', by: receipt.receiptId, line: e.line ?? null };
        } else if (e.op === 'reserve') {
          ledger[e.ticket] = { state: 'reserved', by: receipt.receiptId, line: e.line ?? null };
        } else if (e.op === 'release') {
          ledger[e.ticket] = { state: 'available' };
        }
      }
    } else {
      // 截断/失格回执：只作声称核对，不作入账依据
      for (const e of transfers) {
        const cur = conflictsWithLedger(e);
        if (cur) {
          addFinding('ticket-transfer-conflict',
            `回执声称对票据 ${e.ticket} 的${e.op === 'reserve' ? '预留' : e.op === 'release' ? '交回' : '确认'}与 ${cur.by} 已确认的处置不能同时成立`,
            { line: e.line ?? null, tickets: [e.ticket], establishedBy: cur });
          conflictedTickets.add(e.ticket);
        }
      }
    }

    // 9. 定级与采信范围
    if (receipt.truncated || receipt.outcome === 'budget-exceeded' || conflictedTickets.size > 0) {
      rep.status = 'partial';
      // 独立结果 = 首个冲突事件之前的部分；其后的结论（如报告）依赖冲突处置，不采信
      const cut = receipt.events.findIndex(e => e.ticket && conflictedTickets.has(e.ticket));
      const credible = cut < 0 ? receipt.events : receipt.events.slice(0, cut);
      if (credible.length) partialFacts.push({ receiptId: receipt.receiptId, events: credible });
    } else {
      rep.status = 'accepted';
      for (const e of receipt.events) {
        if (e.op === 'report') established.push({ receiptId: receipt.receiptId, report: e.code, line: e.line ?? null });
      }
      if (receipt.outcome === 'stopped') {
        const stopEvent = receipt.events.find(e => e.op === 'stop');
        cannotComplete = { receiptId: receipt.receiptId, code: receipt.stopCode, line: stopEvent?.line ?? null };
      }
    }
  }

  let verdict;
  if (established.length) verdict = `${established[established.length - 1].report}-established`;
  else if (cannotComplete) verdict = 'cannot-complete';
  else verdict = 'not-established';

  return {
    object,
    verdict,
    established,
    ...(cannotComplete ? { cannotComplete } : {}),
    receipts: receiptReports,
    findings,
    partialFacts,
    ledger
  };
}

function lastReserveTickets(receipt) {
  for (let i = receipt.events.length - 1; i >= 0; i -= 1) {
    const e = receipt.events[i];
    if (e.op === 'reserve' && e.ticket) return [e.ticket];
  }
  return [];
}

function describe(e) {
  if (!e) return '（无）';
  const parts = [e.op];
  if (e.ticket !== undefined && e.ticket !== null) parts.push(`票据 ${e.ticket}`);
  if (e.ticket === null) parts.push('（无可用票据）');
  if (e.code) parts.push(`结果 ${e.code}`);
  if (e.line !== undefined && e.line !== null) parts.push(`源第 ${e.line} 行`);
  return parts.join(' ');
}

// 回执与工件重放结果对照；截断回执只要求与重放前缀一致。
function receiptMismatch(rerun, receipt) {
  const keyWithCost = (e) => `${traceKey(e)}|${e.cost ?? '?'}`;
  const actual = receipt.events;
  const expect = rerun.events;
  if (receipt.truncated) {
    if (actual.length > expect.length) return '截断后的事件数超过工件实际产生的事件数';
    for (let i = 0; i < actual.length; i += 1) {
      if (keyWithCost(actual[i]) !== keyWithCost(expect[i])) return `第 ${i + 1} 个事件与重放不符`;
    }
    const lastCost = actual.length ? actual[actual.length - 1].cost : 0;
    if (receipt.cost !== lastCost) return '截断回执的成本与前缀不符';
    return null;
  }
  if (actual.length !== expect.length) return `事件数 ${actual.length} 与重放的 ${expect.length} 不符`;
  for (let i = 0; i < actual.length; i += 1) {
    if (keyWithCost(actual[i]) !== keyWithCost(expect[i])) return `第 ${i + 1} 个事件与重放不符`;
  }
  if (receipt.outcome !== rerun.outcome) return `结局 ${receipt.outcome} 与重放的 ${rerun.outcome} 不符`;
  if (receipt.cost !== rerun.cost) return `成本 ${receipt.cost} 与重放的 ${rerun.cost} 不符`;
  if ((receipt.stopCode ?? null) !== (rerun.stopCode ?? null)) return '停止码与重放不符';
  return null;
}
