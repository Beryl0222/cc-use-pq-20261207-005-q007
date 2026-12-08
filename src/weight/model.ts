import type { Range } from '../claims/model.js';
import type { Span } from '../text/source.js';

/**
 * 净重核对的领域模型。
 *
 * 重量以毫克（mg）为内部统一单位。一条量测记录描述“某个对象表达式”的一次称量：
 * 对象是若干物理部件的可加和（例如 主石+镶座），而不是一段自由文字。
 * 同一份物理部件只有一个变量；两条文字记录引用同一个测量时通过 refKey 合并，
 * 不能把同一附件的公差当成两个相互独立的自由量。
 */

export type ComponentCode = 'main' | 'accent' | 'mount' | 'cord';

export const COMPONENT_ORDER: readonly ComponentCode[] = ['main', 'accent', 'mount', 'cord'];

export const COMPONENT_LABELS: Record<ComponentCode, string> = {
  main: '主石裸石',
  accent: '配石',
  mount: '镶座',
  cord: '挂绳/链条'
};

/** 被称量对象的可加表达式；parts 去重并按 COMPONENT_ORDER 排序。 */
export interface ObjectSpec {
  parts: ComponentCode[];
  /** 原文中的对象称呼，如“项链整体”“主石与镶座”。 */
  label: string;
  /** explicit=对象组成由原文明确给出；assumed=由“整体/项链”默认补全。 */
  composition: 'explicit' | 'assumed';
}

export type WeightSide = 'listing' | 'certificate' | 'supplement';
export type SameWeighing = 'explicit-same' | 'explicit-different' | 'not-stated';
export type WeightRole = 'gross' | 'net' | 'attachment' | 'composite';

export interface WeightRecord {
  id: string;
  side: WeightSide;
  /** 总重/净重/附件分项/组合称量。 */
  role: WeightRole;
  /** 来源版本（商品/证书版本或补测行编号）。 */
  source: string;
  /** 数量短语在原文中的坐标（UTF-16 原坐标，可直接切片核对）。 */
  span?: Span;
  /** 数量短语原文，如“6至7克”。 */
  text: string;
  clause?: Span;
  object: ObjectSpec;
  /** 毫克区间，保留上下限与开闭边界。 */
  range: Range;
  /** 约数且没有明确公差时为 false，不进入硬约束，只作为已识别文本保留。 */
  qualified: boolean;
  /** 记录/称量标签，如 W1、记录A。 */
  session?: string;
  /** 称量条件原文摘要，如“镶座已取下，单独称量”。 */
  condition?: string;
  sameWeighing: SameWeighing;
  /** 共享测量引用键（如 W3）：同一键的多条文字记录是同一个测量。 */
  refKey?: string;
  refRole?: 'defines' | 'references';
  /** 若该分量属于某条整体记录的“含……”分解，指向该记录 id。 */
  inclusionOf?: string;
  note?: string;
}

export type CommitmentMode = 'asserted' | 'quoted' | 'uncertain';

export interface WeightCommitment {
  id: string;
  side: 'listing';
  source: string;
  span: Span;
  clause: Span;
  /** 承诺指向的对象表达式（出售页通常是主石裸石净重）。 */
  object: ObjectSpec;
  /** 承诺要求的量值区间，如“不少于4克”=> [4000, null] 闭下限。 */
  range: Range;
  raw: string;
  mode: CommitmentMode;
  /** 约数无公差等不能直接核对的承诺仍保留，但不参与裁定。 */
  evaluable: boolean;
}

export interface WeightIssue {
  rule:
    | 'unqualified-approx'
    | 'ambiguous-object'
    | 'shared-ref-mismatch'
    | 'range-inverted'
    | 'unparseable-measure'
    | 'duplicate-record-id'
    | 'supplement-error';
  span?: Span;
  clause?: Span;
  detail: string;
}

export type WeightVerdict =
  | 'supported'      // 证据共同成立的包络完全落在承诺内
  | 'contradicted'    // 包络与承诺不相交
  | 'partial'         // 部分可证：能给出更弱但确定的界限
  | 'unresolved'      // 缺少测量关系，无法建立推导
  | 'conflicted'      // 同口径组内记录互斥，且该承诺依赖该组
  | 'skipped';        // 引用/不确定/无公差约数，不进入核对

export interface PathStep {
  kind: 'measure' | 'subtract' | 'add';
  detail: string;
  recordId?: string;
  range: Range;
}

export interface EvidencePath {
  id: string;
  title: string;
  target: ObjectSpec;
  /** 沿该路径用区间算术得到的目标包络（路径内每条记录只使用一次）。 */
  range: Range;
  recordIds: string[];
  steps: PathStep[];
  /** 路径混合了明确不同条件的称量。 */
  crossCondition: boolean;
  /** 路径使用了处于同口径冲突组中的记录。 */
  conflictedGroupIds: string[];
}

export interface CaliberGroup {
  id: string;
  objectKey: string;
  object: ObjectSpec;
  recordIds: string[];
  ranges: Range[];
  intersection?: Range;
  conflict: boolean;
  reason?: string;
}

export interface MissingRelation {
  kind: 'direct-component' | 'aggregate-decomposition' | 'same-caliber-adjudication' | 'shared-measurement';
  object: ObjectSpec;
  label: string;
  reason: string;
}

export interface CandidateChange {
  /** 模拟新增一条该对象的量测后得到的裁定（数值区间用典型端点？——这里只给关系与模拟结果由调用方给出）。 */
  candidate: ObjectSpec;
  label: string;
  verdict: WeightVerdict;
  envelope?: Range;
  changed: boolean;
}

export interface CommitmentResult {
  claimId: string;
  raw: string;
  span?: Span;
  object: ObjectSpec;
  required: Range;
  mode: CommitmentMode;
  evaluable: boolean;
  verdict: WeightVerdict;
  /** 全部可共同成立记录（隔离冲突组、合并共享引用后）对目标的联合包络。 */
  envelope?: Range;
  /** 即使不能满足承诺，证据仍能确定证明的界限。 */
  proven?: Range;
  reason: string;
  paths: EvidencePath[];
  evidenceRecordIds: string[];
  conflictGroupIds: string[];
  missing: MissingRelation[];
  /** 若本次运行带了补测，相对无补测基线的变化。 */
  change?: {
    fromVerdict: WeightVerdict;
    fromEnvelope?: Range;
    addedRecordIds: string[];
    explanation: string;
  };
}

export interface CaseWeightReport {
  format: 'stone-netweight-1';
  caseId: string;
  input: {
    listingVersion: string;
    certificateVersion: string;
    listingDigest: string;
    certificateDigest: string;
    dictionaryRevision: string;
    dictionaryDigest: string;
    measurementsDigest?: string;
    measurementsRows?: number;
  };
  records: WeightRecord[];
  commitments: WeightCommitment[];
  groups: CaliberGroup[];
  sharedMeasurements: Array<{
    refKey: string;
    recordIds: string[];
    range: Range;
    conflict: boolean;
  }>;
  issues: WeightIssue[];
  results: CommitmentResult[];
  totals: Record<WeightVerdict, number>;
  decision: 'consistent' | 'review' | 'mismatch';
  reportDigest: string;
}

export interface WeightDelta {
  caseId: string;
  claimId: string;
  raw: string;
  before: { verdict: WeightVerdict; envelope?: Range };
  after: { verdict: WeightVerdict; envelope?: Range };
  changed: boolean;
  addedRecordIds: string[];
  explanation: string;
}

export interface NetWeightBatchReport {
  format: 'stone-netweight-batch-1';
  dictionaryRevision: string;
  dictionaryDigest: string;
  measurements?: { digest: string; rows: number };
  accepted: number;
  cases: CaseWeightReport[];
  deltas: WeightDelta[];
  totals: Record<WeightVerdict, number>;
}
