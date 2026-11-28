// 回执工具：轨迹对照与合成截断。
// 截断的回执只能说明部分结果，不能作为已经确认读数的全程依据。

// 可观测对照键：操作、票据、结果码、源行号。
export function traceKey(e) {
  return [e.op, e.ticket ?? null, e.code ?? null, e.line ?? null].join('|');
}

// 对照期望轨迹与实际事件：equal / prefix（实际为期望前缀）/ divergent（首个分歧点）。
export function compareTraces(expected, actual) {
  const n = Math.min(expected.length, actual.length);
  for (let i = 0; i < n; i += 1) {
    if (traceKey(expected[i]) !== traceKey(actual[i])) {
      return { kind: 'divergent', index: i, expected: expected[i], actual: actual[i] };
    }
  }
  if (actual.length < expected.length) {
    return { kind: 'prefix', matched: n, next: expected[n] };
  }
  if (actual.length > expected.length) {
    return { kind: 'divergent', index: n, expected: null, actual: actual[n] };
  }
  return { kind: 'equal' };
}

// 合成截断：只保留到某一阶段为止的事件，其余字段按截断后的前缀重算。
// mode: 'after-reserve' 保留到第一张 reserve（含）为止。
export function truncateReceipt(receipt, mode) {
  if (mode !== 'after-reserve') throw new Error(`未知截断方式「${mode}」`);
  const idx = receipt.events.findIndex(e => e.op === 'reserve');
  if (idx < 0) throw new Error('回执中没有 reserve 事件，无法按 after-reserve 截断');
  const events = receipt.events.slice(0, idx + 1);
  const cost = events.length ? events[events.length - 1].cost : 0;
  const { stoppedAt, stopCode, ...rest } = receipt;
  return {
    ...rest,
    events,
    cost,
    outcome: 'truncated',
    originalOutcome: receipt.outcome,
    truncated: true,
    truncateMode: mode
  };
}
