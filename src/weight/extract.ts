import { Source } from '../text/source.js';
import type { Span } from '../text/source.js';
import { split } from '../text/segments.js';
import type { Range } from '../claims/model.js';
import {
  closedRange, exactRange, lowerBound, toMg, upperBound
} from './mass.js';
import type {
  ComponentCode, WeightCommitment, WeightIssue, WeightRecord, WeightRole,
  SameWeighing, ObjectSpec
} from './model.js';

export interface WeightTextInput {
  listing: string;
  certificate: string;
  listingVersion?: string;
  certificateVersion?: string;
}

export interface WeightExtraction {
  records: WeightRecord[];
  commitments: WeightCommitment[];
  issues: WeightIssue[];
}

interface MeasureHit {
  start: number;
  end: number;
  raw: string;
  operator: string;
  amount: string;
  firstUnit?: string;
  separator?: string;
  secondAmount?: string;
  lastUnit: string;
  range: Range;
  qualified: boolean;
  segmentStart: number;
  segmentEnd: number;
  sentenceStart: number;
  sentenceEnd: number;
}

interface MeasureScan {
  hits: MeasureHit[];
  errors: Array<{ start: number; detail: string }>;
}

const QUANTIFIER = '(?:不少于|不小于|不低于|至少|不超过|至多|不大于|超过|大于|小于|约为|约)?';
const NUMBER = '([0-9]+(?:\\.[0-9]+)?)';
const UNIT = '(毫克|千克|克拉|克|mg|kg|ct|g)';
const MEASURE_SOURCE =
  '(' + QUANTIFIER + ')' + NUMBER + '(?:' + UNIT + ')?' +
  '(?:([-~至到±])' + NUMBER + ')?' + UNIT + '(?![a-z0-9])';

const PART_WORDS: Array<{ code: ComponentCode; source: string }> = [
  { code: 'main', source: '主石|裸石|主件' },
  { code: 'accent', source: '配石|副石|侧石' },
  { code: 'mount', source: '镶座|托座|底座|镶口' },
  { code: 'cord', source: '挂绳|链条|链子|绳' }
];

const NET_CUE_SOURCE = '净重|裸石|裸重';
const GROSS_SOURCE = '项链整体|整件饰品?|整件|整体重量?|整体|总重量?|总质量|全重|成品重量?|项链重量?';
const INCLUSION_SOURCE = '含|包括|包含|其中';
const SAME_CUE_SOURCE = '同一次称量|同一台天平|同一批(?:次)?称量|同批称量|一起称量|一同称量|共同称量|同称';
const DIFFERENT_CUE_SOURCE = '单独称量|单独称重|另称|另行称量|取下|拆卸|复核|复检|复验|不同条件|另一份|拆分后';
const NEGATED_CUE_SOURCE = '(?:未注明|未说明|未明确|不确定|是否)[^，。；;]{0,8}(?:同一次称量|同一台|同批)';

const LABEL_SOURCE = '(?:称量)?记录\\s*([a-z0-9]{1,8}|[一二三四五六七八九十]{1,3})';
const STANDALONE_W_SOURCE = '(?<![a-z0-9])w\\s?(\\d{1,2})(?![a-z0-9])';
const REF_CUE_SOURCE =
  '(?:引用|沿用|共用|复用|参见|参考|同一(?:个|次)?(?:测量|称量|记录)|与\\s*记录?)\\s*' +
  '(?:记录\\s*)?' +
  '([a-z0-9]{1,8}|[一二三四五六七八九十]{1,3}|w\\s?\\d{1,2})';

const CN_NUM: Record<string, string> = {
  一: '1', 二: '2', 三: '3', 四: '4', 五: '5',
  六: '6', 七: '7', 八: '8', 九: '9', 十: '10'
};

function normalizeKey(token: string): string {
  const compact = token.replace(/\s+/g, '').toLowerCase();
  if (CN_NUM[compact]) {
    return CN_NUM[compact];
  }
  const wMatch = /^w(\d+)$/.exec(compact);
  return wMatch ? 'w' + wMatch[1] : compact;
}

interface LabelHit {
  key: string;
  start: number;
  end: number;
  header: boolean;
}

function findLabels(value: string): LabelHit[] {
  const hits: LabelHit[] = [];
  for (const match of value.matchAll(new RegExp(LABEL_SOURCE, 'g'))) {
    const key = normalizeKey(match[1]);
    const matchEnd = match.index! + match[0].length;
    const before = value.slice(Math.max(0, match.index! - 14), match.index);
    const headerAtBoundary =
      /(?:^|[\n。.;；：:（(、]|[一二三四五六七八九十]+、)\s*$/.test(before) ||
      /^[\s:：（(]/.test(value.slice(matchEnd, matchEnd + 2));
    hits.push({ key, start: match.index!, end: matchEnd, header: headerAtBoundary });
  }
  for (const match of value.matchAll(new RegExp(STANDALONE_W_SOURCE, 'gi'))) {
    hits.push({
      key: 'w' + match[1], start: match.index!, end: match.index + match[0].length, header: false
    });
  }
  return hits.sort((a, b) => a.start - b.start || a.end - b.end);
}

/** 用 segments 把折叠文本分成句子范围（逗号分句会合并回句子）。 */
function sentenceRanges(value: string): Array<{ start: number; end: number }> {
  const { segments } = split(value);
  const ranges: Array<{ start: number; end: number }> = [];
  let groupStart: number | null = null;
  let lastEnd = 0;
  for (const segment of segments) {
    if (groupStart === null) {
      groupStart = segment.start;
    }
    lastEnd = segment.end;
    if (segment.boundary !== 'clause') {
      ranges.push({ start: groupStart, end: segment.end });
      groupStart = null;
    }
  }
  if (groupStart !== null) {
    ranges.push({ start: groupStart, end: lastEnd });
  }
  return ranges;
}

function buildRange(args: {
  operator: string; amount: string; firstUnit?: string; separator?: string;
  secondAmount?: string; lastUnit: string;
}): { range: Range; qualified: boolean } {
  const a = toMg(args.amount, args.firstUnit ?? args.lastUnit);
  if (args.separator && args.secondAmount !== undefined) {
    const b = toMg(args.secondAmount, args.lastUnit);
    if (args.separator === '±') {
      return { range: closedRange(a - b, a + b), qualified: true };
    }
    if (b < a) {
      throw new Error('区间上下限倒置');
    }
    return { range: closedRange(a, b), qualified: true };
  }
  switch (args.operator) {
    case '超过':
    case '大于':
      return { range: lowerBound(a, false), qualified: true };
    case '不少于':
    case '不小于':
    case '不低于':
    case '至少':
      return { range: lowerBound(a, true), qualified: true };
    case '小于':
      return { range: upperBound(a, false), qualified: true };
    case '不大于':
    case '不超过':
    case '至多':
      return { range: upperBound(a, true), qualified: true };
    case '约':
    case '约为':
      // 没有明确公差的约数：保留单值但标记为不可作为硬约束。
      return { range: exactRange(a), qualified: false };
    default:
      return { range: exactRange(a), qualified: true };
  }
}

function scanMeasures(source: Source): MeasureScan {
  const value = source.value;
  const segments = split(value).segments;
  const sentences = sentenceRanges(value);
  const hits: MeasureHit[] = [];
  const errors: Array<{ start: number; detail: string }> = [];
  for (const match of value.matchAll(new RegExp(MEASURE_SOURCE, 'g'))) {
    const start = match.index!;
    const end = start + match[0].length;
    const [, operator = '', amount, firstUnit, separator, secondAmount, lastUnit] = match;
    const segment = segments.find((seg) => start >= seg.start && start < seg.end + 1) ?? segments[segments.length - 1];
    const sentence = sentences.find((s) => start >= s.start && start <= s.end + 1) ??
      { start: segment.start, end: segment.end };
    let parsed: { range: Range; qualified: boolean };
    try {
      parsed = buildRange({
        operator, amount, firstUnit,
        separator: separator ?? undefined, secondAmount: secondAmount ?? undefined, lastUnit
      });
    } catch (error) {
      errors.push({ start, detail: error instanceof Error ? error.message : '量值无法解析' });
      continue;
    }
    hits.push({
      start, end, raw: match[0], operator, amount, firstUnit, separator: separator ?? undefined,
      secondAmount, lastUnit, range: parsed.range, qualified: parsed.qualified,
      segmentStart: segment.start, segmentEnd: segment.end,
      sentenceStart: sentence.start, sentenceEnd: sentence.end
    });
  }
  return { hits, errors };
}

interface PartHit {
  code: ComponentCode;
  start: number;
  end: number;
  word: string;
}

function partWordsIn(text: string, base: number): PartHit[] {
  const found: PartHit[] = [];
  for (const { code, source } of PART_WORDS) {
    for (const match of text.matchAll(new RegExp(source, 'g'))) {
      found.push({
        code, start: base + match.index!, end: base + match.index! + match[0].length, word: match[0]
      });
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

const CHAIN_SOURCE =
  '(主石|裸石|配石|副石|侧石|镶座|托座|底座|挂绳|链条|绳)' +
  '((?:\\s*[与和及、]\\s*(?:主石|裸石|配石|副石|侧石|镶座|托座|底座|挂绳|链条|绳)){1,3})';

interface ObjectGuess {
  object: ObjectSpec;
  role: WeightRole;
  whole: boolean;
}

function codeOfWord(word: string): ComponentCode | undefined {
  return PART_WORDS.find(({ source }) => new RegExp(source).test(word))?.code;
}

function guessObject(value: string, hit: MeasureHit): ObjectGuess | undefined {
  // 主语可能在同一sentence的前一个逗号分句中（“主石与镶座一同称量，合计5.4克”），
  // 因此前缀窗口按句子起点放宽，而不是只取当前分句。
  const prefixStart = Math.max(hit.sentenceStart, hit.start - 48);
  const prefix = value.slice(prefixStart, hit.start);
  // 后置对象只允许紧邻单位（“克的镶座”“克挂绳”），且不越过句子/分句边界。
  const suffixLimit = Math.min(value.length, hit.end + 14, hit.sentenceEnd);
  const suffix = value.slice(hit.end, suffixLimit);
  const prefixHits = partWordsIn(prefix, prefixStart);
  const suffixHits = partWordsIn(suffix, hit.end);

  // 组合对象：“主石与镶座一同称量，合计” / “主石与配石合计”。
  const chainMatch = new RegExp(CHAIN_SOURCE).exec(prefix);
  if (chainMatch && hit.start - (prefixStart + chainMatch.index + chainMatch[0].length) < 26) {
    const words = [chainMatch[1], ...chainMatch[2].split(/[与和及、\s]+/).filter(Boolean)];
    const codes: ComponentCode[] = [];
    for (const word of words) {
      const code = codeOfWord(word);
      if (code && !codes.includes(code)) {
        codes.push(code);
      }
    }
    if (codes.length >= 2) {
      return {
        object: { parts: codes, label: chainMatch[0].replace(/\s+/g, ''), composition: 'explicit' },
        role: 'composite', whole: false
      };
    }
  }

  // 后置对象：“1.4至1.6克的镶座” / “0.5克挂绳”；间隔只能是“的”或空白。
  const after = suffixHits.find((p) => /^的?\s*$/.test(value.slice(hit.end, p.start)));
  if (after) {
    return singleGuess(after.code, after.word);
  }

  // 前置最近部件词：“镶座重1.4至1.6克”。
  const before = prefixHits.filter((p) => p.end <= hit.start).at(-1);
  if (before && hit.start - before.end <= 18) {
    const around = prefix.slice(Math.max(0, before.start - prefixStart - 6),
      before.end - prefixStart + 2);
    const isGross = new RegExp(GROSS_SOURCE).test(around);
    if (!isGross) {
      return singleGuess(before.code, before.word);
    }
  }

  // 整体/总重对象（组成先按默认三件套，随后由“含……”分解补全为明确组成）。
  const grossPrefix = [...prefix.matchAll(new RegExp(GROSS_SOURCE, 'g'))].at(-1);
  if (grossPrefix && hit.start - (prefixStart + grossPrefix.index + grossPrefix[0].length) <= 10) {
    return {
      object: { parts: ['main', 'mount', 'cord'], label: grossPrefix[0], composition: 'assumed' },
      role: 'gross', whole: true
    };
  }
  const grossSuffix = [...suffix.matchAll(new RegExp(GROSS_SOURCE, 'g'))][0];
  if (grossSuffix) {
    return {
      object: { parts: ['main', 'mount', 'cord'], label: grossSuffix[0], composition: 'assumed' },
      role: 'gross', whole: true
    };
  }

  // “主石净重不少于4克”这类紧邻主石/裸石的数量。
  const netBefore = prefixHits.find((p) => p.code === 'main');
  if (netBefore && hit.start - netBefore.end <= 12) {
    return singleGuess('main', '主石净重');
  }
  return undefined;
}

function singleGuess(code: ComponentCode, word: string): ObjectGuess {
  if (code === 'main') {
    const net = new RegExp(NET_CUE_SOURCE).test(word) || word.includes('裸');
    return {
      object: { parts: ['main'], label: net ? '主石净重' : word, composition: 'explicit' },
      role: 'net', whole: false
    };
  }
  return {
    object: { parts: [code], label: word, composition: 'explicit' },
    role: 'attachment', whole: false
  };
}

interface Block {
  key?: string;
  start: number;
  end: number;
  text: string;
}

function buildBlocks(value: string, labels: LabelHit[]): Block[] {
  const headers = labels.filter((label) => label.header).sort((a, b) => a.start - b.start);
  if (headers.length === 0) {
    return [{ start: 0, end: value.length, text: value }];
  }
  const blocks: Block[] = [];
  if (headers[0].start > 0) {
    blocks.push({ start: 0, end: headers[0].start, text: value.slice(0, headers[0].start) });
  }
  headers.forEach((header, i) => {
    const end = i + 1 < headers.length ? headers[i + 1].start : value.length;
    blocks.push({ key: header.key, start: header.start, end, text: value.slice(header.start, end) });
  });
  return blocks;
}

function classifyCondition(blockText: string): SameWeighing {
  if (new RegExp(NEGATED_CUE_SOURCE).test(blockText)) {
    return 'not-stated';
  }
  if (new RegExp(DIFFERENT_CUE_SOURCE).test(blockText)) {
    return 'explicit-different';
  }
  if (new RegExp(SAME_CUE_SOURCE).test(blockText)) {
    return 'explicit-same';
  }
  return 'not-stated';
}

interface RefHit {
  target: string;
  cueStart: number;
  cueEnd: number;
}

function findRefs(block: Block): RefHit[] {
  const refs: RefHit[] = [];
  for (const match of block.text.matchAll(new RegExp(REF_CUE_SOURCE, 'g'))) {
    refs.push({
      target: normalizeKey(match[1]),
      cueStart: block.start + match.index!,
      cueEnd: block.start + match.index! + match[0].length
    });
  }
  return refs;
}

interface RawRecord {
  record: WeightRecord;
  hit: MeasureHit;
  block: Block;
  guess: ObjectGuess;
}

function safeSpan(source: Source, start: number, end: number): Span | undefined {
  try {
    return source.span(start, end);
  } catch {
    return undefined;
  }
}

function isInsideQuotes(text: string, point: number): boolean {
  const openers = new Map<string, string>([['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['"', '"']]);
  const stack: string[] = [];
  for (let i = 0; i < point; i += 1) {
    const char = text[i];
    const close = openers.get(char);
    if (close) {
      stack.push(close);
    } else if (char === stack.at(-1)) {
      stack.pop();
    }
  }
  return stack.length > 0;
}

const COMPONENT_ORDER_INDEX: Record<ComponentCode, number> = { main: 0, accent: 1, mount: 2, cord: 3 };

function linkInclusions(value: string, raw: RawRecord[], issues: WeightIssue[]): void {
  for (const whole of raw.filter((item) => item.guess.whole)) {
    const sentenceRecords = raw.filter((item) =>
      item.hit.sentenceStart === whole.hit.sentenceStart &&
      item.hit.sentenceEnd === whole.hit.sentenceEnd && item !== whole);
    const sentenceText = value.slice(whole.hit.sentenceStart, whole.hit.sentenceEnd);
    const inclusion = new RegExp(INCLUSION_SOURCE).exec(sentenceText);
    if (!inclusion) {
      continue;
    }
    const cuePosition = whole.hit.sentenceStart + inclusion.index;
    const parts: ComponentCode[] = ['main'];
    let linked = 0;
    for (const component of sentenceRecords) {
      if (component.hit.start < cuePosition) {
        continue;
      }
      if (component.guess.object.parts.length !== 1 || component.guess.role === 'composite') {
        continue;
      }
      const code = component.guess.object.parts[0];
      if (!parts.includes(code)) {
        parts.push(code);
      }
      component.record.inclusionOf = whole.record.id;
      linked += 1;
    }
    if (linked > 0) {
      whole.record.object = {
        parts: parts.sort((a, b) => COMPONENT_ORDER_INDEX[a] - COMPONENT_ORDER_INDEX[b]),
        label: whole.record.object.label,
        composition: 'explicit'
      };
    } else {
      issues.push({
        rule: 'ambiguous-object', span: whole.record.span,
        detail: '整体重量“' + whole.record.text + '”后有包含措辞，但未在同句识别出带量值的附件分项'
      });
    }
  }
}

function extractDocument(side: 'listing' | 'certificate', text: string, version: string,
  idPrefix: string): { records: WeightRecord[]; commitments: WeightCommitment[]; issues: WeightIssue[] } {
  const source = new Source(text);
  const value = source.value;
  const issues: WeightIssue[] = [];
  const scan = scanMeasures(source);
  for (const error of scan.errors) {
    issues.push({
      rule: 'unparseable-measure',
      span: safeSpan(source, error.start, error.start + 1),
      detail: error.detail
    });
  }
  const labels = findLabels(value);
  const blocks = buildBlocks(value, labels);
  const raw: RawRecord[] = [];
  const commitments: WeightCommitment[] = [];
  let ordinal = 0;
  let commitmentOrdinal = 0;

  for (const hit of scan.hits) {
    const block = blocks.find((b) => hit.start >= b.start && hit.start < b.end) ?? blocks[0];
    const guess = guessObject(value, hit);
    const span = source.span(hit.start, hit.end);
    const clauseEnd = Math.max(hit.segmentStart + 1, hit.segmentEnd);
    const clause = source.span(hit.segmentStart, clauseEnd);
    if (!guess) {
      issues.push({
        rule: 'ambiguous-object', span, clause,
        detail: '数量“' + hit.raw + '”附近无法唯一绑定总重/净重/附件对象'
      });
      continue;
    }
    if (!hit.qualified) {
      issues.push({
        rule: 'unqualified-approx', span, clause,
        detail: '“' + hit.raw + '”是未注明明确公差的约数，不进入精确净重推导'
      });
    }
    const sameWeighing = classifyCondition(block.text);

    if (side === 'listing') {
      commitmentOrdinal += 1;
      const quoted = isInsideQuotes(value, hit.start);
      const uncertain = /疑似|可能为|可能是|暂无法确认|待核实/.test(
        value.slice(Math.max(hit.segmentStart, hit.start - 12), hit.start));
      commitments.push({
        id: 'wc-' + commitmentOrdinal,
        side: 'listing',
        source: version,
        span, clause,
        object: guess.object,
        range: hit.range,
        raw: span.text,
        mode: quoted ? 'quoted' : uncertain ? 'uncertain' : 'asserted',
        evaluable: hit.qualified && !quoted && !uncertain
      });
      continue;
    }

    ordinal += 1;
    const record: WeightRecord = {
      id: idPrefix + ordinal,
      side: 'certificate',
      role: guess.role,
      source: version,
      span, text: span.text, clause,
      object: guess.object,
      range: hit.range,
      qualified: hit.qualified,
      session: block.key,
      sameWeighing
    };
    raw.push({ record, hit, block, guess });
  }

  // 共享测量引用：块内引用线索绑定到同块最近的数量记录。
  for (const block of blocks) {
    const refs = findRefs(block);
    const inBlock = raw.filter((item) => item.block === block);
    for (const ref of refs) {
      if (inBlock.length === 0) {
        continue;
      }
      const nearest = inBlock
        .map((item) => ({
          item,
          distance: Math.min(Math.abs(item.hit.start - ref.cueStart), Math.abs(item.hit.end - ref.cueEnd))
        }))
        .sort((a, b) => a.distance - b.distance)[0].item;
      if (!nearest.record.refKey) {
        nearest.record.refKey = ref.target;
        nearest.record.refRole = 'references';
      }
    }
  }

  // 被引用的块定义记录：其块标签键正是某个引用目标时，标记为共享测量的定义处。
  const referencedKeys = new Set<string>();
  for (const item of raw) {
    if (item.record.refKey) {
      referencedKeys.add(item.record.refKey);
    }
  }
  for (const item of raw) {
    if (item.record.session && referencedKeys.has(item.record.session) && !item.record.refKey) {
      item.record.refKey = item.record.session;
      item.record.refRole = 'defines';
    }
  }

  linkInclusions(value, raw, issues);

  return { records: raw.map((item) => item.record), commitments, issues };
}

/** 从一件待核对件的两段原文提取净重相关记录与承诺。 */
export function extractWeightCase(input: WeightTextInput): WeightExtraction {
  const listing = extractDocument('listing', input.listing, input.listingVersion ?? 'listing', '');
  const certificate = extractDocument('certificate', input.certificate,
    input.certificateVersion ?? 'certificate', 'cert-r');
  return {
    records: certificate.records,
    commitments: listing.commitments,
    issues: [...listing.issues, ...certificate.issues]
  };
}
