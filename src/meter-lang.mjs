import { createHash } from 'node:crypto';

// 检查语言（.meter）的词法、语法分析与静态校验。
//
// 语法：
//   program     := readingDecl* statement*
//   readingDecl := "reading" IDENT "once" "at" IDENT
//   statement   := "repeat" "at" "most" INT block
//                | "reserve" IDENT "as" IDENT
//                | "release" IDENT
//                | "confirm" IDENT
//                | "if" condition block
//                | "stop" IDENT
//                | "report" IDENT
//                | "return"
//                | "continue"
//   condition   := "absent" "(" IDENT ")" | "value" "(" IDENT ")" "<" INT
//   block       := "{" statement* "}"
// 语句之间允许用分号或换行分隔；# 之后到行尾为注释。

export class MeterError extends Error {
  constructor(message, line) {
    super(line === undefined ? message : `第 ${line} 行：${message}`);
    this.name = 'MeterError';
    this.line = line;
  }
}

export function sourceHash(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const PUNCT = new Set(['{', '}', '(', ')', '<', ';']);

export function tokenize(source) {
  const tokens = [];
  let line = 1;
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\n') { line += 1; i += 1; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r') { i += 1; continue; }
    if (ch === '#') { while (i < source.length && source[i] !== '\n') i += 1; continue; }
    if (PUNCT.has(ch)) { tokens.push({ type: 'punct', value: ch, line }); i += 1; continue; }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < source.length && /[0-9]/.test(source[j])) j += 1;
      tokens.push({ type: 'int', value: Number(source.slice(i, j)), line });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < source.length && /[A-Za-z0-9_]/.test(source[j])) j += 1;
      tokens.push({ type: 'ident', value: source.slice(i, j), line });
      i = j;
      continue;
    }
    throw new MeterError(`无法识别的字符 ${JSON.stringify(ch)}`, line);
  }
  tokens.push({ type: 'eof', value: '<结束>', line });
  return tokens;
}

export function parseMeter(source) {
  const tokens = tokenize(source);
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  function expectWord(word) {
    const t = next();
    if (t.type !== 'ident' || t.value !== word) {
      throw new MeterError(`应为「${word}」，实际为「${t.value}」`, t.line);
    }
    return t;
  }
  function takeIdent() {
    const t = next();
    if (t.type !== 'ident') throw new MeterError(`应为名称，实际为「${t.value}」`, t.line);
    return t;
  }
  function takeInt() {
    const t = next();
    if (t.type !== 'int') throw new MeterError(`应为整数，实际为「${t.value}」`, t.line);
    return t;
  }
  function expectPunct(p) {
    const t = next();
    if (t.type !== 'punct' || t.value !== p) {
      throw new MeterError(`应为「${p}」，实际为「${t.value}」`, t.line);
    }
    return t;
  }
  function skipSeps() {
    while (peek().type === 'punct' && peek().value === ';') pos += 1;
  }

  function parseCondition() {
    const kw = takeIdent();
    if (kw.value === 'absent') {
      expectPunct('(');
      const slot = takeIdent();
      expectPunct(')');
      return { kind: 'absent', slot: slot.value, line: kw.line };
    }
    if (kw.value === 'value') {
      expectPunct('(');
      const slot = takeIdent();
      expectPunct(')');
      expectPunct('<');
      const imm = takeInt();
      return { kind: 'lt', slot: slot.value, value: imm.value, line: kw.line };
    }
    throw new MeterError(`未知条件「${kw.value}」，只支持 absent(...) 或 value(...) < 上限`, kw.line);
  }

  function parseStatement() {
    const t = peek();
    if (t.type !== 'ident') throw new MeterError(`应为语句，实际为「${t.value}」`, t.line);
    switch (t.value) {
      case 'repeat': {
        next();
        expectWord('at');
        expectWord('most');
        const bound = takeInt();
        if (bound.value < 1) throw new MeterError('重复上限至少为 1', bound.line);
        const body = parseBlock();
        return { kind: 'repeat', bound: bound.value, body, line: t.line };
      }
      case 'reserve': {
        next();
        const reading = takeIdent();
        expectWord('as');
        const slot = takeIdent();
        return { kind: 'reserve', reading: reading.value, slot: slot.value, line: t.line };
      }
      case 'release': next(); { const s = takeIdent(); return { kind: 'release', slot: s.value, line: t.line }; }
      case 'confirm': next(); { const s = takeIdent(); return { kind: 'confirm', slot: s.value, line: t.line }; }
      case 'if': {
        next();
        const cond = parseCondition();
        const body = parseBlock();
        return { kind: 'if', cond, body, line: t.line };
      }
      case 'stop': next(); { const c = takeIdent(); return { kind: 'stop', code: c.value, line: t.line }; }
      case 'report': next(); { const c = takeIdent(); return { kind: 'report', code: c.value, line: t.line }; }
      case 'return': next(); return { kind: 'return', line: t.line };
      case 'continue': next(); return { kind: 'continue', line: t.line };
      default: throw new MeterError(`未知语句「${t.value}」`, t.line);
    }
  }

  function parseBlock() {
    expectPunct('{');
    const body = [];
    skipSeps();
    while (!(peek().type === 'punct' && peek().value === '}')) {
      if (peek().type === 'eof') throw new MeterError('代码块未闭合，缺少 }', peek().line);
      body.push(parseStatement());
      skipSeps();
    }
    expectPunct('}');
    skipSeps();
    return body;
  }

  const readings = [];
  skipSeps();
  while (peek().type === 'ident' && peek().value === 'reading') {
    const t = next();
    const name = takeIdent();
    expectWord('once');
    expectWord('at');
    const at = takeIdent();
    readings.push({ kind: 'readingDecl', name: name.value, once: true, at: at.value, line: t.line });
    skipSeps();
  }
  if (!readings.length) throw new MeterError('至少需要一条 reading 声明', peek().line);
  const body = [];
  while (peek().type !== 'eof') {
    body.push(parseStatement());
    skipSeps();
  }
  const program = { kind: 'program', readings, body };
  validateProgram(program);
  return program;
}

// 静态一致性：读数须先声明，槽位须先 reserve 再使用。
export function validateProgram(program) {
  const declared = new Set();
  for (const r of program.readings) {
    if (declared.has(r.name)) throw new MeterError(`读数「${r.name}」重复声明`, r.line);
    declared.add(r.name);
  }
  const reserved = new Set();
  const useSlot = (slot, line) => {
    if (!reserved.has(slot)) throw new MeterError(`槽位「${slot}」尚未 reserve`, line);
  };
  const walk = (stmts) => {
    for (const st of stmts) {
      switch (st.kind) {
        case 'reserve':
          if (!declared.has(st.reading)) throw new MeterError(`未声明的读数「${st.reading}」`, st.line);
          reserved.add(st.slot);
          break;
        case 'release':
        case 'confirm':
          useSlot(st.slot, st.line);
          break;
        case 'if':
          useSlot(st.cond.slot, st.cond.line);
          walk(st.body);
          break;
        case 'repeat':
          walk(st.body);
          break;
        default:
          break;
      }
    }
  };
  walk(program.body);
}
