import type { Range } from '../claims/model.js';
import type { ComponentCode, ObjectSpec } from './model.js';
import { COMPONENT_ORDER } from './model.js';

/** 重量单位到毫克的换算（与 claims/measures.ts 的口径一致）。 */
export const MASS_UNIT_TO_MG: Readonly<Record<string, number>> = {
  毫克: 1,
  mg: 1,
  克: 1000,
  g: 1000,
  千克: 1_000_000,
  kg: 1_000_000,
  克拉: 200,
  ct: 200
};

/**
 * 把十进制小数字面量按单位精确换算成整数毫克。
 * 与既有 measure 解析相同：克以下最多三位小数（0.001 克 = 1 毫克），
 * 不能精确表示为整数毫克的输入直接报错，避免浮点公差。
 */
export function toMg(value: string, unit: string): number {
  const multiplier = MASS_UNIT_TO_MG[unit];
  if (multiplier === undefined) {
    throw new Error('不支持的重量单位：' + unit);
  }
  const [whole, fraction = ''] = value.split('.');
  if (!/^[0-9]+$/.test(whole) || !/^[0-9]*$/.test(fraction) ||
    whole.length > 10 || fraction.length > 8) {
    throw new Error('数值长度超限');
  }
  const divisor = 10n ** BigInt(fraction.length);
  const scaled = BigInt(whole + fraction) * BigInt(multiplier);
  if (scaled % divisor !== 0n || scaled / divisor > 1_000_000_000n) {
    throw new Error('超出可精确表示的重量范围');
  }
  return Number(scaled / divisor);
}

export function mgToGram(mg: number): string {
  if (mg % 1000 === 0) {
    return String(mg / 1000);
  }
  return (mg / 1000).toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

export function canonicalObject(parts: ComponentCode[], label: string,
  composition: ObjectSpec['composition'] = 'explicit'): ObjectSpec {
  const unique = [...new Set(parts)]
    .sort((a, b) => COMPONENT_ORDER.indexOf(a) - COMPONENT_ORDER.indexOf(b));
  if (unique.length === 0) {
    throw new Error('称量对象至少包含一个部件');
  }
  return { parts: unique, label, composition };
}

export function objectKey(object: ObjectSpec): string {
  return object.parts.join('+');
}

export function sameObject(a: ObjectSpec, b: ObjectSpec): boolean {
  return objectKey(a) === objectKey(b);
}

export function closedRange(min: number, max: number): Range {
  if (max < min) {
    throw new Error('区间上下限倒置');
  }
  return { min, max, minClosed: true, maxClosed: true };
}

export function exactRange(value: number): Range {
  return closedRange(value, value);
}

export function lowerBound(min: number, closed: boolean): Range {
  return { min, max: null, minClosed: closed, maxClosed: false };
}

export function upperBound(max: number, closed: boolean): Range {
  return { min: null, max, minClosed: false, maxClosed: closed };
}

function low(range: Range): number {
  return range.min ?? Number.NEGATIVE_INFINITY;
}

function high(range: Range): number {
  return range.max ?? Number.POSITIVE_INFINITY;
}

/** 区间减法：a - b 的包络（端点独立取极值，开闭边界按交点规则传播）。 */
export function subtractRanges(a: Range, b: Range): Range {
  const min = low(a) - high(b);
  const max = high(a) - low(b);
  if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) {
    throw new Error('区间减法无法成立');
  }
  // 最小值来自 a 的下限与 b 的上限：两端边界的开闭需同时满足。
  const minClosed = (a.min === null ? false : a.minClosed) &&
    (b.max === null ? false : b.maxClosed) && Number.isFinite(min);
  const maxClosed = (a.max === null ? false : a.maxClosed) &&
    (b.min === null ? false : b.minClosed) && Number.isFinite(max);
  return {
    min: Number.isFinite(min) ? min : null,
    max: Number.isFinite(max) ? max : null,
    minClosed,
    maxClosed
  };
}

/** 区间加法。 */
export function addRanges(a: Range, b: Range): Range {
  const min = low(a) + low(b);
  const max = high(a) + high(b);
  return {
    min: Number.isFinite(min) ? min : null,
    max: Number.isFinite(max) ? max : null,
    minClosed: (a.min === null ? false : a.minClosed) && (b.min === null ? false : b.minClosed),
    maxClosed: (a.max === null ? false : a.maxClosed) && (b.max === null ? false : b.maxClosed)
  };
}

/** 两个同对象区间的交集；不相交返回 undefined（复用 compare/ranges 的边界语义）。 */
export function intersectRanges(left: Range, right: Range): Range | undefined {
  const lo = Math.max(low(left), low(right));
  const hi = Math.min(high(left), high(right));
  if (hi < lo) {
    return undefined;
  }
  if (hi === lo) {
    const leftAtLow = low(left) === lo;
    const rightAtLow = low(right) === lo;
    const leftAtHigh = high(left) === hi;
    const rightAtHigh = high(right) === hi;
    const lowOk = (!leftAtLow || left.minClosed) && (!rightAtLow || right.minClosed);
    const highOk = (!leftAtHigh || left.maxClosed) && (!rightAtHigh || right.maxClosed);
    if (!lowOk || !highOk) {
      return undefined;
    }
  }
  return {
    min: Number.isFinite(lo) ? lo : null,
    max: Number.isFinite(hi) ? hi : null,
    minClosed: Number.isFinite(lo) &&
      (low(left) !== lo || left.minClosed) && (low(right) !== lo || right.minClosed),
    maxClosed: Number.isFinite(hi) &&
      (high(left) !== hi || left.maxClosed) && (high(right) !== hi || right.maxClosed)
  };
}

/** 两个区间是否不相交（含开闭边界）。 */
export function rangesDisjoint(left: Range, right: Range): boolean {
  if (high(left) < low(right) || high(right) < low(left)) {
    return true;
  }
  if (high(left) === low(right)) {
    return !left.maxClosed || !right.minClosed;
  }
  if (high(right) === low(left)) {
    return !right.maxClosed || !left.minClosed;
  }
  return false;
}

/** 把内部毫克区间格式化成中文克数描述，供报告理由使用。 */
export function describeRange(range: Range): string {
  const fmt = (mg: number) => mgToGram(mg) + '克';
  if (range.min !== null && range.max !== null) {
    if (range.min === range.max && range.minClosed && range.maxClosed) {
      return fmt(range.min);
    }
    const leftBracket = range.minClosed ? '[' : '(';
    const rightBracket = range.maxClosed ? ']' : ')';
    return leftBracket + fmt(range.min) + ',' + fmt(range.max) + rightBracket;
  }
  if (range.min !== null) {
    return (range.minClosed ? '不少于' : '超过') + fmt(range.min);
  }
  if (range.max !== null) {
    return (range.maxClosed ? '不超过' : '小于') + fmt(range.max);
  }
  return '无界';
}
