import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { reviewObject } from './src/reviewer.mjs';

// 项目复核入口：读取验收台导出的会话（源规则登记、型号能力、到达票据、
// 已安装工件、按交接顺序排列的回执），独立检查各检查对象的可采信范围。
// 用法：node review.mjs <会话.json> [检查对象]

export function reviewSession(session) {
  const byObject = new Map();
  for (const receipt of session.receipts ?? []) {
    if (!byObject.has(receipt.object)) byObject.set(receipt.object, []);
    byObject.get(receipt.object).push(receipt);
  }
  const verdicts = {};
  for (const [object, receipts] of byObject) {
    verdicts[object] = reviewObject({
      object,
      sources: session.sources,
      models: session.models,
      unitCosts: session.unitCosts,
      arrivals: session.arrivals,
      workpieces: session.workpieces,
      receipts
    });
  }
  return verdicts;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [sessionPath, onlyObject] = process.argv.slice(2);
    if (!sessionPath) throw new Error(`用法：node ${basename(process.argv[1])} <会话.json> [检查对象]`);
    const session = JSON.parse(await readFile(sessionPath, 'utf8'));
    const verdicts = reviewSession(session);
    const output = onlyObject ? { [onlyObject]: verdicts[onlyObject] } : verdicts;
    if (onlyObject && !verdicts[onlyObject]) throw new Error(`会话中没有检查对象 ${onlyObject}`);
    console.log(JSON.stringify(output, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
