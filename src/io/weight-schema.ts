import { identifier, keys, lineText, record } from './schema.js';
import { describeRange, toMg } from '../weight/mass.js';
import { COMPONENT_LABELS } from '../weight/model.js';
import type { ComponentCode, WeightRecord } from '../weight/model.js';

/**
 * 审阅人补录的一条量测（JSONL，每行一条）。
 * object 可用部件代码（main/accent/mount/cord）、组合（main+mount）或中文称呼；
 * 量值三选一：value 单值、range 闭区间 [lo,hi]、operator+value 单边界。
 * 单位默认克，也接受 mg/毫克。
 */
export interface WeightSupplementInput {
  caseId: string;
  id: string;
  object?: string;
  parts?: ComponentCode[];
  label?: string;
  value?: number;
  range?: [number, number] | { min?: number; max?: number };
  operator?: 'gte' | 'lte' | 'gt' | 'lt';
  boundValue?: number;
  unit?: string;
  session?: string;
  condition?: string;
  note?: string;
}

const OBJECT_ALIASES: Record<string, ComponentCode[]> = {
  main: ['main'], 主石: ['main'], 裸石: ['main'], 主石裸石: ['main'], 主件: ['main'],
  accent: ['accent'], 配石: ['accent'], 副石: ['accent'], 侧石: ['accent'],
  mount: ['mount'], 镶座: ['mount'], 托座: ['mount'], 底座: ['mount'],
  cord: ['cord'], 挂绳: ['cord'], 链条: ['cord'], 绳: ['cord'],
  whole: ['main', 'mount', 'cord'], 整体: ['main', 'mount', 'cord'],
  整件: ['main', 'mount', 'cord'], 项链整体: ['main', 'mount', 'cord'],
  总重: ['main', 'mount', 'cord'], 总质量: ['main', 'mount', 'cord']
};

const UNIT_ALIASES: Record<string, string> = {
  g: 'g', 克: '克', gram: 'g',
  mg: 'mg', 毫克: '毫克',
  kg: 'kg', 千克: '千克',
  ct: 'ct', 克拉: '克拉'
};

function positiveNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1_000_000) {
    throw new Error(label + '须为正数（以输入单位计）');
  }
  return value;
}

export function weightSupplement(value: unknown): WeightSupplementInput {
  const raw = record(value, '补测量测');
  keys(raw, [
    'caseId', 'id', 'object', 'parts', 'label', 'value', 'range',
    'operator', 'boundValue', 'unit', 'session', 'condition', 'note'
  ]);
  const caseId = identifier(raw.caseId, '补测件编号');
  const id = identifier(raw.id, '补测编号');
  const unit = raw.unit === undefined ? '克' : lineText(raw.unit, '单位', 12);
  if (!UNIT_ALIASES[unit.toLowerCase()] && !UNIT_ALIASES[unit]) {
    throw new Error('补测单位不支持：' + unit);
  }
  const normalizedUnit = UNIT_ALIASES[unit.toLowerCase()] ?? UNIT_ALIASES[unit];

  let parts: ComponentCode[] | undefined;
  if (raw.parts !== undefined) {
    if (!Array.isArray(raw.parts) || raw.parts.length === 0 || raw.parts.length > 4) {
      throw new Error('parts 须为一至四个部件代码');
    }
    parts = [...new Set(raw.parts as ComponentCode[])];
    for (const code of parts) {
      if (!['main', 'accent', 'mount', 'cord'].includes(code)) {
        throw new Error('未知部件代码：' + code);
      }
    }
  } else if (raw.object !== undefined) {
    const objectText = lineText(raw.object, '称量对象', 40);
    const direct = OBJECT_ALIASES[objectText] ??
      OBJECT_ALIASES[objectText.replace(/\s+/g, '')];
    if (direct) {
      parts = direct;
    } else {
      const codes = objectText.split(/[+＋与和及、]/).map((token) => OBJECT_ALIASES[token.trim()])
        .filter((entry): entry is ComponentCode[] => entry !== undefined).flat();
      const unique = [...new Set(codes)];
      if (unique.length === 0) {
        throw new Error('无法识别补测对象：' + objectText);
      }
      parts = unique;
    }
  } else {
    throw new Error('补测须提供 object 或 parts');
  }

  const hasRange = raw.range !== undefined;
  const hasBound = raw.operator !== undefined;
  // operator 形式的边界值复用 value 字段；只有不带 operator 的 value 才是单值形式。
  const hasExact = raw.value !== undefined && !hasBound;
  if (Number(hasRange) + Number(hasExact) + Number(hasBound) !== 1) {
    throw new Error('每条补测须恰好提供 range、value 单值或 operator 边界之一');
  }

  if (hasExact) {
    positiveNumber(raw.value, '补测值');
  }
  if (hasRange) {
    const range = raw.range;
    if (Array.isArray(range)) {
      if (range.length !== 2) {
        throw new Error('range 须为 [下限, 上限]');
      }
      positiveNumber(range[0], '区间下限');
      positiveNumber(range[1], '区间上限');
      if (range[1] < range[0]) {
        throw new Error('补测区间上下限倒置');
      }
    } else {
      const obj = record(range, 'range');
      keys(obj, ['min', 'max']);
      if (obj.min === undefined || obj.max === undefined) {
        throw new Error('range 对象须同时给出 min 与 max');
      }
      const min = positiveNumber(obj.min, '区间下限');
      const max = positiveNumber(obj.max, '区间上限');
      if (max < min) {
        throw new Error('补测区间上下限倒置');
      }
    }
  }
  if (hasBound) {
    if (!['gte', 'lte', 'gt', 'lt'].includes(String(raw.operator))) {
      throw new Error('operator 须为 gte/lte/gt/lt');
    }
    positiveNumber(raw.boundValue ?? raw.value, '边界值');
  }
  if (raw.label !== undefined) {
    lineText(raw.label, '对象称呼', 60);
  }
  if (raw.session !== undefined) {
    identifier(raw.session, '称量批次');
  }
  if (raw.condition !== undefined) {
    lineText(raw.condition, '称量条件', 200);
  }
  if (raw.note !== undefined) {
    lineText(raw.note, '补测说明', 500);
  }
  return {
    caseId, id,
    object: typeof raw.object === 'string' ? raw.object : undefined,
    parts,
    label: typeof raw.label === 'string' ? raw.label : undefined,
    value: typeof raw.value === 'number' ? raw.value : undefined,
    range: raw.range as WeightSupplementInput['range'],
    operator: raw.operator as WeightSupplementInput['operator'],
    boundValue: raw.boundValue as number | undefined,
    unit: normalizedUnit,
    session: typeof raw.session === 'string' ? raw.session : undefined,
    condition: typeof raw.condition === 'string' ? raw.condition : undefined,
    note: typeof raw.note === 'string' ? raw.note : undefined
  };
}

/** 把已校验的补测行转成核对引擎使用的 WeightRecord（无原文坐标）。 */
export function supplementToRecord(row: WeightSupplementInput): WeightRecord {
  const unit = row.unit ?? '克';
  const parts = row.parts ?? ['main'];
  const label = row.label ?? parts.map((code) => COMPONENT_LABELS[code]).join('+') ??
    row.object ?? '补测对象';
  let range;
  if (row.range !== undefined) {
    const [lo, hi] = Array.isArray(row.range)
      ? [row.range[0], row.range[1]]
      : [row.range.min!, row.range.max!];
    range = {
      min: toMg(String(lo), unit), max: toMg(String(hi), unit),
      minClosed: true, maxClosed: true
    };
  } else if (row.operator) {
    const value = toMg(String(row.boundValue ?? row.value ?? 0), unit);
    switch (row.operator) {
      case 'gte': range = { min: value, max: null, minClosed: true, maxClosed: false }; break;
      case 'gt': range = { min: value, max: null, minClosed: false, maxClosed: false }; break;
      case 'lte': range = { min: null, max: value, minClosed: false, maxClosed: true }; break;
      case 'lt': range = { min: null, max: value, minClosed: false, maxClosed: false }; break;
    }
  } else {
    const value = toMg(String(row.value ?? 0), unit);
    range = { min: value, max: value, minClosed: true, maxClosed: true };
  }
  const role: WeightRecord['role'] = parts.length > 1 ? 'composite'
    : parts[0] === 'main' ? 'net' : 'attachment';
  return {
    id: 'sup-' + row.id,
    side: 'supplement',
    role,
    source: 'measurements:' + row.id,
    text: '补测量测·' + label + ' ' + describeRange(range),
    object: { parts, label, composition: 'explicit' },
    range,
    qualified: true,
    session: row.session ?? 'supplement',
    condition: row.condition,
    sameWeighing: row.condition && /不同|取下|单独|复核/.test(row.condition)
      ? 'explicit-different' : 'not-stated',
    note: row.note
  };
}
