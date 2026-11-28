// 各型号仪表盒的字节格式：魔数、版本、操作码表与各指令宽度。
// 工件 = 头部 + 指令序列；读数/结果码/槽位在字节中以索引表示，
// 名称符号表与源行号映射作为随工件的旁挂信息（不计入盒上字节额度）。
// 验证端只按此格式解码字节即可完成安装前检查。

export class FormatError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FormatError';
  }
}

export const COND_CODES = { absent: 0, notAbsent: 1, flag: 2, notFlag: 3, always: 4 };
const COND_NAMES = ['absent', 'notAbsent', 'flag', 'notFlag', 'always'];
const SLOTLESS = 0xff; // 分支条件不需要槽位时的占位字节

export const FORMATS = {
  desktop: {
    magic: 'MDB1',
    version: 1,
    instrCountBytes: 2,
    opcodes: { branch: 0x01, loop: 0x02, reserve: 0x03, release: 0x04, confirm: 0x05, stop: 0x06, cmp: 0x07, report: 0x08, ret: 0x09 },
    operands: {
      branch: ['cond', 'slot', 'target'],
      loop: ['target', 'count'],
      reserve: ['reading', 'slot'],
      release: ['slot'],
      confirm: ['slot'],
      stop: ['code'],
      cmp: ['slot', 'imm'],
      report: ['code'],
      ret: []
    },
    fieldBytes: { cond: 1, slot: 1, target: 2, reading: 1, code: 1, imm: 2, count: 1 }
  },
  portable: {
    magic: 'MP',
    version: 1,
    instrCountBytes: 1,
    opcodes: { jump: 0x01, branch: 0x02, reserve: 0x03, release: 0x04, confirm: 0x05, stop: 0x06, cmp: 0x07, report: 0x08, ret: 0x09 },
    operands: {
      jump: ['target'],
      branch: ['cond', 'slot', 'target'],
      reserve: ['reading', 'slot'],
      release: ['slot'],
      confirm: ['slot'],
      stop: ['code'],
      cmp: ['slot', 'imm'],
      report: ['code'],
      ret: []
    },
    fieldBytes: { cond: 1, slot: 1, target: 1, reading: 1, code: 1, imm: 1, count: 1 }
  },
  compact: {
    magic: 'MC',
    version: 1,
    instrCountBytes: 1,
    opcodes: { jump: 0x01, branch: 0x02, reserve: 0x03, release: 0x04, confirm: 0x05, cmp: 0x06, report: 0x07, ret: 0x08 },
    operands: {
      jump: ['target'],
      branch: ['cond', 'slot', 'target'],
      reserve: ['reading', 'slot'],
      release: ['slot'],
      confirm: ['slot'],
      cmp: ['slot', 'imm'],
      report: ['code'],
      ret: []
    },
    fieldBytes: { cond: 1, slot: 1, target: 1, reading: 1, code: 1, imm: 1, count: 1 }
  }
};

export function instructionSize(model, op) {
  const format = FORMATS[model];
  if (!format) throw new FormatError(`未知型号「${model}」`);
  const fields = format.operands[op];
  if (!fields) throw new FormatError(`型号 ${model} 不支持指令 ${op}`);
  return 1 + fields.reduce((n, f) => n + format.fieldBytes[f], 0);
}

function writeUint(bytes, value, width, what) {
  const max = 256 ** width - 1;
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new FormatError(`${what} 超出 ${width} 字节可表示范围：${value}`);
  }
  for (let i = width - 1; i >= 0; i -= 1) bytes.push((value >> (8 * i)) & 0xff);
}

// program: [{op, ...操作数(索引/数值), line}]；symbols: {readings, codes, slots}
export function encodeWorkpiece(model, program, symbols) {
  const format = FORMATS[model];
  if (!format) throw new FormatError(`未知型号「${model}」`);
  const bytes = [];
  for (const ch of format.magic) bytes.push(ch.charCodeAt(0));
  bytes.push(format.version);
  writeUint(bytes, program.length, format.instrCountBytes, '指令数');
  bytes.push(symbols.slots.length, symbols.readings.length, symbols.codes.length);
  for (const ins of program) {
    const opcode = format.opcodes[ins.op];
    if (opcode === undefined) throw new FormatError(`型号 ${model} 不支持指令 ${ins.op}`);
    bytes.push(opcode);
    for (const field of format.operands[ins.op]) {
      const width = format.fieldBytes[field];
      if (ins.op === 'branch' && field === 'slot') {
        const needSlot = ins.cond === 'absent' || ins.cond === 'notAbsent';
        writeUint(bytes, needSlot ? ins.slot : SLOTLESS, width, '槽位');
        continue;
      }
      if (field === 'cond') {
        const code = COND_CODES[ins.cond];
        if (code === undefined) throw new FormatError(`未知分支条件 ${ins.cond}`);
        writeUint(bytes, code, width, '分支条件');
        continue;
      }
      writeUint(bytes, ins[field], width, `操作数 ${field}`);
    }
  }
  return Buffer.from(bytes);
}

function readUint(bytes, offset, width) {
  let value = 0;
  for (let i = 0; i < width; i += 1) value = value * 256 + bytes[offset + i];
  return value;
}

// 解码并按格式做全部结构性检查；失败抛 FormatError。
export function decodeWorkpiece(model, bytes) {
  const format = FORMATS[model];
  if (!format) throw new FormatError(`未知型号「${model}」`);
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
  const magicLen = format.magic.length;
  const headerLen = magicLen + 1 + format.instrCountBytes + 3;
  if (bytes.length < headerLen) throw new FormatError(`工件过短（${bytes.length} 字节），放不下 ${model} 头部`);
  const magic = bytes.subarray(0, magicLen).toString('latin1');
  if (magic !== format.magic) throw new FormatError(`魔数不符：应为 ${format.magic}，实际 ${JSON.stringify(magic)}`);
  if (bytes[magicLen] !== format.version) throw new FormatError(`格式版本不符：${bytes[magicLen]}`);
  let offset = magicLen + 1;
  const instrCount = readUint(bytes, offset, format.instrCountBytes);
  offset += format.instrCountBytes;
  const counts = { slots: bytes[offset], readings: bytes[offset + 1], codes: bytes[offset + 2] };
  offset += 3;
  const byOpcode = new Map(Object.entries(format.opcodes).map(([name, code]) => [code, name]));
  const program = [];
  for (let pc = 0; pc < instrCount; pc += 1) {
    if (offset >= bytes.length) throw new FormatError(`第 ${pc} 条指令超出工件末尾`);
    const opcode = bytes[offset];
    offset += 1;
    const op = byOpcode.get(opcode);
    if (!op) throw new FormatError(`第 ${pc} 条指令操作码 0x${opcode.toString(16)} 不在 ${model} 指令集中`);
    const ins = { op };
    for (const field of format.operands[op]) {
      const width = format.fieldBytes[field];
      if (offset + width > bytes.length) throw new FormatError(`第 ${pc} 条指令操作数越界`);
      const value = readUint(bytes, offset, width);
      offset += width;
      if (op === 'branch' && field === 'cond') {
        ins.cond = COND_NAMES[value];
        if (!ins.cond) throw new FormatError(`第 ${pc} 条指令分支条件码 ${value} 未定义`);
        continue;
      }
      if (op === 'branch' && field === 'slot') {
        const needSlot = ins.cond === 'absent' || ins.cond === 'notAbsent';
        if (needSlot) {
          if (value >= counts.slots) throw new FormatError(`第 ${pc} 条指令槽位 ${value} 越界（共 ${counts.slots} 个）`);
          ins.slot = value;
        } else {
          if (value !== SLOTLESS) throw new FormatError(`第 ${pc} 条指令的槽位占位字节应为 0xff`);
          ins.slot = null;
        }
        continue;
      }
      ins[field] = value;
    }
    program.push(ins);
  }
  if (offset !== bytes.length) throw new FormatError(`工件末尾多出 ${bytes.length - offset} 字节`);
  // 操作数范围检查
  program.forEach((ins, pc) => {
    if (ins.op === 'reserve') {
      if (ins.reading >= counts.readings) throw new FormatError(`第 ${pc} 条指令读数索引越界`);
      if (ins.slot >= counts.slots) throw new FormatError(`第 ${pc} 条指令槽位索引越界`);
    }
    if (ins.op === 'release' || ins.op === 'confirm' || ins.op === 'cmp') {
      if (ins.slot >= counts.slots) throw new FormatError(`第 ${pc} 条指令槽位索引越界`);
    }
    if ((ins.op === 'stop' || ins.op === 'report') && ins.code >= counts.codes) {
      throw new FormatError(`第 ${pc} 条指令结果码索引越界`);
    }
    if ((ins.op === 'branch' || ins.op === 'jump' || ins.op === 'loop') && ins.target >= instrCount) {
      throw new FormatError(`第 ${pc} 条指令跳转目标 ${ins.target} 越界（共 ${instrCount} 条）`);
    }
  });
  return { program, counts };
}
