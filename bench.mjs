import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspectInputs } from './inspect-inputs.mjs';
import { parseMeter, sourceHash } from './src/meter-lang.mjs';
import { compileProgram } from './src/compiler.mjs';
import { verifyWorkpiece } from './src/verifier.mjs';
import { decodeWorkpiece } from './src/formats.mjs';
import { executeWorkpiece } from './src/vm.mjs';
import { truncateReceipt } from './src/receipts.mjs';
import { reviewObject, workpieceIdOf } from './src/reviewer.mjs';

// 验收台：编译自定义流程、按型号安装两类工件、实际运行并交接回执，
// 再调用项目中的复核入口（src/reviewer.mjs）检查可采信范围。

export async function createBench({ inputsDir, sourceText, targets } = {}) {
  let source = sourceText;
  let tgt = targets;
  if (source === undefined || tgt === undefined) {
    const dir = inputsDir ?? fileURLToPath(new URL('./inputs/', import.meta.url));
    await inspectInputs(dir); // 资料入口先做外层检查
    if (source === undefined) source = await readFile(join(dir, 'inspection.meter'), 'utf8');
    if (tgt === undefined) tgt = JSON.parse(await readFile(join(dir, 'targets.json'), 'utf8'));
  }
  const unitCosts = tgt.unitCosts ?? { default: 1 };
  const models = {};
  for (const [name, value] of Object.entries(tgt)) {
    if (value && typeof value === 'object' && Array.isArray(value.instructions)) models[name] = value;
  }
  const hash = sourceHash(source);
  const parsed = parseMeter(source);

  // 编译自定义流程并逐型号安装验证
  const installs = {};
  for (const [model, caps] of Object.entries(models)) {
    try {
      const wp = compileProgram(parsed, model, caps);
      wp.sourceHash = hash;
      wp.id = workpieceIdOf(model, wp.bytes);
      const verification = verifyWorkpiece({ model, caps, bytes: wp.bytes, unitCosts, sourceMap: wp.sourceMap });
      installs[model] = {
        ok: verification.ok,
        workpiece: verification.ok ? wp : null,
        verification,
        bytes: wp.bytes.length,
        ...(verification.ok ? {} : { error: verification.checks.filter(c => !c.ok).map(c => `${c.name}: ${c.detail}`).join('；') })
      };
    } catch (error) {
      installs[model] = { ok: false, workpiece: null, verification: null, bytes: 0, error: error.message };
    }
  }

  const workpieceList = () => Object.values(installs)
    .filter(i => i.ok)
    .map(i => ({
      id: i.workpiece.id,
      model: i.workpiece.model,
      sourceHash: i.workpiece.sourceHash,
      symbols: i.workpiece.symbols,
      sourceMap: i.workpiece.sourceMap,
      bytes: i.workpiece.bytes
    }));

  function runScenario(events) {
    const arrivals = [];
    const held = new Map(); // receiptId -> receipt
    const handOvers = []; // {key, order}
    const log = [];
    const reviews = {};

    const reviewInputFor = (object) => {
      const keys = [...held.keys()].filter(k => held.get(k).object === object);
      keys.sort((a, b) => {
        const ha = handOvers.findIndex(h => h === a);
        const hb = handOvers.findIndex(h => h === b);
        const oa = ha < 0 ? Number.MAX_SAFE_INTEGER : ha;
        const ob = hb < 0 ? Number.MAX_SAFE_INTEGER : hb;
        return oa - ob;
      });
      return {
        object,
        sources: [{ hash, text: source }],
        models,
        unitCosts,
        arrivals: arrivals.map(a => ({ id: a.id, value: a.value })),
        workpieces: workpieceList(),
        receipts: keys.map(k => held.get(k))
      };
    };

    for (const event of events) {
      const [action, ...args] = event;
      switch (action) {
        case 'arrive': {
          const [id, value] = args;
          if (arrivals.some(a => a.id === id)) {
            log.push({ action, id, ok: false, error: `票据 ${id} 重复到达` });
            break;
          }
          arrivals.push({ id, value });
          log.push({ action, id, value, ok: true });
          break;
        }
        case 'run': {
          const [model, object] = args;
          const inst = installs[model];
          if (!inst || !inst.ok) {
            log.push({ action, model, object, ok: false, error: `工件未通过安装验证：${inst?.error ?? '未知型号'}` });
            break;
          }
          const wp = inst.workpiece;
          const decoded = decodeWorkpiece(model, wp.bytes);
          const run = executeWorkpiece({
            program: decoded.program,
            symbols: wp.symbols,
            counts: decoded.counts,
            readings: arrivals.map(a => ({ id: a.id, value: a.value })),
            unitCosts,
            steps: models[model].steps,
            sourceMap: wp.sourceMap
          });
          const receipt = {
            receiptId: `${object}:${model}`,
            workpieceId: wp.id,
            model,
            sourceHash: hash,
            object,
            readingsSeen: arrivals.map(a => a.id),
            ...run,
            budget: models[model].steps,
            truncated: false
          };
          held.set(receipt.receiptId, receipt);
          log.push({ action, model, object, ok: true, outcome: run.outcome, cost: run.cost, events: run.events.length });
          break;
        }
        case 'recover-receipt':
        case 'submit-receipt': {
          const [model, object] = args;
          const key = `${object}:${model}`;
          if (!held.has(key)) {
            log.push({ action, model, object, ok: false, error: '没有可交接的回执' });
            break;
          }
          if (!handOvers.includes(key)) handOvers.push(key);
          log.push({ action, model, object, ok: true });
          break;
        }
        case 'truncate-receipt': {
          const [object, mode] = args;
          const keys = [...held.keys()].filter(k => held.get(k).object === object);
          if (!keys.length) {
            log.push({ action, object, ok: false, error: '没有可截断的回执' });
            break;
          }
          const key = keys[keys.length - 1];
          try {
            held.set(key, truncateReceipt(held.get(key), mode));
            log.push({ action, object, mode, ok: true, keptEvents: held.get(key).events.length });
          } catch (error) {
            log.push({ action, object, mode, ok: false, error: error.message });
          }
          break;
        }
        case 'review': {
          const [object] = args;
          const verdict = reviewObject(reviewInputFor(object));
          reviews[object] = verdict;
          log.push({ action, object, ok: true, verdict: verdict.verdict, findings: verdict.findings.length });
          break;
        }
        default:
          log.push({ action, ok: false, error: `未知事件「${action}」` });
      }
    }
    return { log, reviews, arrivals, receipts: [...held.values()] };
  }

  return {
    source,
    sourceHash: hash,
    models,
    unitCosts,
    installs,
    runScenario,
    scenarioEvents: { events: tgt.events, alternate: tgt.alternate }
  };
}

function summarizeInstalls(installs) {
  const out = {};
  for (const [model, inst] of Object.entries(installs)) {
    out[model] = {
      ok: inst.ok,
      bytes: inst.bytes,
      ...(inst.error ? { error: inst.error } : {}),
      ...(inst.verification ? {
        checks: inst.verification.checks,
        worstPath: inst.verification.worstPath,
        joins: inst.verification.joins
      } : {})
    };
  }
  return out;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    let inputsDir;
    let scenario = 'all';
    let sourceFile = null;
    let emitDir = null;
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--scenario') scenario = args[++i];
      else if (args[i] === '--source') sourceFile = args[++i];
      else if (args[i] === '--emit-session') emitDir = args[++i];
      else if (!args[i].startsWith('--') && inputsDir === undefined) inputsDir = args[i];
      else throw new Error(`未知参数 ${args[i]}`);
    }
    const sourceText = sourceFile ? await readFile(sourceFile, 'utf8') : undefined;
    const bench = await createBench({ inputsDir, sourceText });
    const names = scenario === 'all' ? ['events', 'alternate'] : [scenario];
    const scenarios = {};
    for (const name of names) {
      const events = bench.scenarioEvents[name];
      if (!events) throw new Error(`targets.json 中没有场景 ${name}`);
      scenarios[name] = bench.runScenario(events);
    }
    if (emitDir) {
      await mkdir(emitDir, { recursive: true });
      for (const name of names) {
        const sc = scenarios[name];
        const session = {
          sources: [{ hash: bench.sourceHash, text: bench.source }],
          models: bench.models,
          unitCosts: bench.unitCosts,
          arrivals: sc.arrivals,
          workpieces: workpieceListForEmit(bench),
          receipts: sc.receipts
        };
        await writeFile(join(emitDir, `session-${name}.json`), JSON.stringify(session, (k, v) => (Buffer.isBuffer(v) ? v.toString('base64') : v), 2));
      }
    }
    const output = {
      sourceHash: bench.sourceHash,
      installs: summarizeInstalls(bench.installs),
      scenarios
    };
    console.log(JSON.stringify(output, (k, v) => (Buffer.isBuffer(v) ? v.toString('base64') : v), 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

function workpieceListForEmit(bench) {
  return Object.values(bench.installs)
    .filter(i => i.ok)
    .map(i => ({
      id: i.workpiece.id,
      model: i.workpiece.model,
      sourceHash: i.workpiece.sourceHash,
      symbols: i.workpiece.symbols,
      sourceMap: i.workpiece.sourceMap,
      bytes: i.workpiece.bytes.toString('base64')
    }));
}
