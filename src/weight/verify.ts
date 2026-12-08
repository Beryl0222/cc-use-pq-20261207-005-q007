import { digest } from '../casebook/audit.js';
import { contained, disjoint } from '../compare/ranges.js';
import type { Range } from '../claims/model.js';
import { COMPONENT_LABELS, COMPONENT_ORDER } from './model.js';
import {
  canonicalObject, describeRange, intersectRanges, objectKey, subtractRanges
} from './mass.js';
import { Rat, simplexMax } from './solver.js';
import type { RatRow } from './solver.js';
import type { WeightExtraction } from './extract.js';
import type {
  CaliberGroup, CandidateChange, CaseWeightReport, CommitmentResult, EvidencePath,
  MissingRelation, WeightCommitment, WeightRecord, WeightVerdict, ObjectSpec,
  WeightDelta, NetWeightBatchReport
} from './model.js';

export interface EvaluateMeta {
  caseId: string;
  listingVersion: string;
  certificateVersion: string;
  listingDigest: string;
  certificateDigest: string;
  dictionaryRevision: string;
  dictionaryDigest: string;
  measurementsDigest?: string;
  measurementsRows?: number;
}

interface SolveNode {
  nodeKey: string;
  recordIds: string[];
  records: WeightRecord[];
  object: ObjectSpec;
  range: Range;
  conflict: boolean;
  conflictReason?: string;
  crossCondition: boolean;
}

interface EnvelopeRat {
  feasible: boolean;
  min: Rat | null;
  max: Rat | null;
  minClosed: boolean;
  maxClosed: boolean;
}

const VERDICT_KEYS: WeightVerdict[] =
  ['supported', 'contradicted', 'partial', 'unresolved', 'conflicted', 'skipped'];

function emptyTotals(): Record<WeightVerdict, number> {
  return { supported: 0, contradicted: 0, partial: 0, unresolved: 0, conflicted: 0, skipped: 0 };
}

/** 把记录整理成求解节点：共享引用合并为一个测量，同对象区间留给口径组检查。 */
function buildNodes(records: WeightRecord[], issues: WeightExtraction['issues']): SolveNode[] {
  const nodes: SolveNode[] = [];
  const refGroups = new Map<string, WeightRecord[]>();
  for (const record of records) {
    if (!record.qualified) {
      continue;
    }
    if (record.refKey) {
      const group = refGroups.get(record.refKey) ?? [];
      group.push(record);
      refGroups.set(record.refKey, group);
    } else {
      nodes.push(toNode('node:' + record.id, [record]));
    }
  }
  for (const [key, groupRecords] of refGroups) {
    let merged: Range = groupRecords[0].range;
    let conflict = false;
    let conflictReason: string | undefined;
    for (const record of groupRecords.slice(1)) {
      const next = intersectRanges(merged, record.range);
      if (!next) {
        conflict = true;
        conflictReason = `共享测量 ${key} 的文字记录区间互不相交`;
        issues.push({
          rule: 'shared-ref-mismatch', span: record.span,
          detail: `同一引用测量 ${key} 出现冲突量值：${describeRange(merged)} 与 ${describeRange(record.range)}`
        });
        break;
      }
      merged = next;
    }
    nodes.push({
      nodeKey: 'ref:' + key,
      recordIds: groupRecords.map((record) => record.id),
      records: groupRecords,
      object: groupRecords[0].object,
      range: merged,
      conflict,
      conflictReason,
      crossCondition: groupRecords.some((record) => record.sameWeighing === 'explicit-different')
    });
  }
  return nodes;
}

function toNode(nodeKey: string, recordList: WeightRecord[]): SolveNode {
  const first = recordList[0];
  return {
    nodeKey,
    recordIds: recordList.map((record) => record.id),
    records: recordList,
    object: first.object,
    range: first.range,
    conflict: false,
    crossCondition: recordList.some((record) => record.sameWeighing === 'explicit-different')
  };
}

/** 同口径组：对象表达式完全相同的节点必须能共同成立（区间相交）。 */
function buildCaliberGroups(nodes: SolveNode[]): CaliberGroup[] {
  const byKey = new Map<string, SolveNode[]>();
  for (const node of nodes) {
    const key = objectKey(node.object);
    const list = byKey.get(key) ?? [];
    list.push(node);
    byKey.set(key, list);
  }
  const groups: CaliberGroup[] = [];
  for (const [key, groupNodes] of byKey) {
    let intersection: Range | undefined = groupNodes[0].range;
    for (const node of groupNodes.slice(1)) {
      intersection = intersection ? intersectRanges(intersection, node.range) : undefined;
      if (!intersection) {
        break;
      }
    }
    const conflict = !intersection || groupNodes.some((node) => node.conflict);
    groups.push({
      id: 'cal:' + key,
      object: groupNodes[0].object,
      objectKey: key,
      recordIds: groupNodes.flatMap((node) => node.recordIds),
      ranges: groupNodes.map((node) => node.range),
      intersection: intersection ?? undefined,
      conflict,
      reason: conflict
        ? (intersection ? '共享引用组内部冲突' : `同口径记录 ${groupNodes.map((n) => n.recordIds[0]).join('、')} 的量值区间不能同时成立`)
        : undefined
    });
  }
  // 共享引用自身冲突的节点也要有独立组位。
  for (const node of nodes.filter((n) => n.conflict && n.nodeKey.startsWith('ref:'))) {
    if (!groups.some((group) => group.recordIds.some((id) => node.recordIds.includes(id)))) {
      groups.push({
        id: 'ref-group:' + node.nodeKey,
        object: node.object,
        objectKey: objectKey(node.object),
        recordIds: node.recordIds,
        ranges: [node.range],
        conflict: true,
        reason: node.conflictReason
      });
    }
  }
  return groups.sort((a, b) => a.id.localeCompare(b.id));
}

interface BoundRow {
  row: RatRow;
  strict: boolean;
}

function envelopeFor(target: ObjectSpec, nodes: SolveNode[]): EnvelopeRat {
  const usedParts = new Set<(typeof COMPONENT_ORDER)[number]>();
  for (const node of nodes) {
    node.object.parts.forEach((part) => usedParts.add(part));
  }
  target.parts.forEach((part) => usedParts.add(part));
  const parts = COMPONENT_ORDER.filter((part) => usedParts.has(part));
  const k = parts.length;
  const boundRows: BoundRow[] = [];
  for (const node of nodes) {
    const coeff = (sign: 1 | -1): Rat[] =>
      parts.map((part) => node.object.parts.includes(part) ? Rat.integer(sign) : Rat.zero());
    if (node.range.max !== null) {
      boundRows.push({
        row: { coeff: coeff(1), rhs: Rat.integer(node.range.max) },
        strict: !node.range.maxClosed
      });
    }
    if (node.range.min !== null) {
      boundRows.push({
        row: { coeff: coeff(-1), rhs: Rat.integer(-node.range.min) },
        strict: !node.range.minClosed
      });
    }
  }
  const targetCoeff = parts.map((part) => target.parts.includes(part) ? Rat.one() : Rat.zero());
  const maxOutcome = simplexMax(k, boundRows.map((b) => b.row), targetCoeff);
  const minOutcome = simplexMax(k, boundRows.map((b) => b.row), targetCoeff.map((c) => c.neg()));
  if (maxOutcome.status === 'infeasible' || minOutcome.status === 'infeasible') {
    return { feasible: false, min: null, max: null, minClosed: false, maxClosed: false };
  }
  const maxRat = maxOutcome.status === 'optimal' ? maxOutcome.value : null;
  const minRat = minOutcome.status === 'optimal' ? minOutcome.value.neg() : null;
  const minClosed = minRat === null || endpointClosed(k, boundRows, targetCoeff, minRat, 'min');
  const maxClosed = maxRat === null || endpointClosed(k, boundRows, targetCoeff, maxRat, 'max');
  return { feasible: true, min: minRat, max: maxRat, minClosed, maxClosed };
}

/**
 * 端点是否真正可达（严格不等式可能把最优端点排除）。
 * 用统一正余量 δ 把所有严格界写成 f+δ<=b，最大化 δ：δ>0 说明端点可在全部严格条件下取得。
 */
function endpointClosed(k: number, bounds: BoundRow[], targetCoeff: Rat[], value: Rat,
  side: 'min' | 'max'): boolean {
  if (!bounds.some((b) => b.strict)) {
    return true;
  }
  const rows: RatRow[] = bounds.map((bound) => ({
    coeff: [...bound.row.coeff, bound.strict ? Rat.one() : Rat.zero()],
    rhs: bound.row.rhs
  }));
  const fixedCoeff = [...targetCoeff, Rat.zero()];
  if (side === 'min') {
    rows.push({ coeff: fixedCoeff, rhs: value });
    rows.push({ coeff: fixedCoeff.map((c) => c.neg()), rhs: value.neg() });
  } else {
    rows.push({ coeff: fixedCoeff, rhs: value });
    rows.push({ coeff: fixedCoeff.map((c) => c.neg()), rhs: value.neg() });
  }
  const objective = [...Array.from({ length: k }, () => Rat.zero()), Rat.one()];
  const outcome = simplexMax(k + 1, rows, objective);
  if (outcome.status !== 'optimal') {
    return outcome.status === 'unbounded';
  }
  return outcome.value.cmp(Rat.zero()) > 0;
}

function envelopeToRange(env: EnvelopeRat): Range | undefined {
  if (!env.feasible) {
    return undefined;
  }
  return {
    min: env.min === null ? null : env.min.toNumber(),
    max: env.max === null ? null : env.max.toNumber(),
    // 无界一侧的开闭标记按 Range 约定置 false。
    minClosed: env.min === null ? false : env.minClosed,
    maxClosed: env.max === null ? false : env.maxClosed
  };
}

interface Fragment {
  range: Range;
  steps: EvidencePath['steps'];
  nodeKeys: string[];
  recordIds: string[];
  crossCondition: boolean;
  groupIds: string[];
  title: string;
}

const MAX_FRAGMENTS = 6;
const MAX_PATHS = 20;

/** 枚举以测量节点为基础、通过可加分解推导指定对象的全部（有上限的）证据路径。 */
function enumeratePaths(target: ObjectSpec, nodes: SolveNode[], nodeGroups: Map<string, string[]>): EvidencePath[] {
  const paths: EvidencePath[] = [];
  const seen = new Set<string>();
  let sequence = 0;

  const tagsOf = (node: SolveNode): string[] => nodeGroups.get(node.nodeKey) ?? [];

  function fragmentsFor(spec: ObjectSpec, used: Set<string>, depth: number): Fragment[] {
    if (depth > 5) {
      return [];
    }
    const key = objectKey(spec);
    const fragments: Fragment[] = [];
    // 直接称量同对象。
    for (const node of nodes) {
      if (used.has(node.nodeKey) || objectKey(node.object) !== key) {
        continue;
      }
      fragments.push({
        range: node.range,
        steps: [{
          kind: 'measure',
          detail: `直接称量“${node.object.label}”：${describeRange(node.range)}`,
          recordId: node.recordIds[0], range: node.range
        }],
        nodeKeys: [node.nodeKey],
        recordIds: [...node.recordIds],
        crossCondition: node.crossCondition,
        groupIds: tagsOf(node),
        title: `${spec.label} = 直接称量 ${describeRange(node.range)}`
      });
      if (fragments.length >= MAX_FRAGMENTS) {
        return fragments;
      }
    }
    // 单部件目标可由“包含它的组合记录 − 其余部件”分解得到。
    if (spec.parts.length === 1) {
      const targetPart = spec.parts[0];
      for (const agg of nodes) {
        if (used.has(agg.nodeKey) || agg.object.parts.length < 2 ||
          !agg.object.parts.includes(targetPart)) {
          continue;
        }
        const otherParts = agg.object.parts.filter((part) => part !== targetPart);
        const childOptions: Fragment[][] = otherParts.map((part) =>
          fragmentsFor(canonicalObject([part], COMPONENT_LABELS[part]),
            new Set([...used, agg.nodeKey]), depth + 1));
        if (childOptions.some((options) => options.length === 0)) {
          continue;
        }
        const combos = cartesian(childOptions).slice(0, 8);
        for (const children of combos) {
          let range = agg.range;
          const steps: EvidencePath['steps'] = [{
            kind: 'measure',
            detail: `组合称量“${agg.object.label}”：${describeRange(agg.range)}`,
            recordId: agg.recordIds[0], range: agg.range
          }];
          const nodeKeys = [agg.nodeKey];
          const recordIds = [...agg.recordIds];
          let cross = agg.crossCondition;
          const groupIds = [...tagsOf(agg)];
          const titles: string[] = [`${agg.object.label}(${describeRange(agg.range)})`];
          let valid = true;
          for (const child of children) {
            try {
              range = subtractRanges(range, child.range);
            } catch {
              valid = false;
              break;
            }
            steps.push({
              kind: 'subtract',
              detail: `减去${child.title}`,
              range: child.range
            });
            nodeKeys.push(...child.nodeKeys);
            recordIds.push(...child.recordIds);
            cross = cross || child.crossCondition;
            groupIds.push(...child.groupIds);
            titles.push(`− ${child.title}`);
          }
          if (!valid) {
            continue;
          }
          fragments.push({
            range, steps, nodeKeys: [...new Set(nodeKeys)], recordIds: [...new Set(recordIds)],
            crossCondition: cross, groupIds: [...new Set(groupIds)],
            title: `${spec.label} = ${titles.join(' ')}`
          });
          if (fragments.length >= MAX_FRAGMENTS) {
            break;
          }
        }
      }
    }
    return fragments;
  }

  let targetFragments: Fragment[];
  const direct = fragmentsFor(target, new Set(), 0);
  if (target.parts.length > 1 && direct.length === 0) {
    // 组合承诺：分别推导各部件后相加。
    const partOptions = target.parts.map((part) =>
      fragmentsFor(canonicalObject([part], COMPONENT_LABELS[part]), new Set(), 1));
    if (partOptions.some((options) => options.length === 0)) {
      targetFragments = [];
    } else {
      targetFragments = cartesian(partOptions).slice(0, MAX_PATHS).map((children) => {
        let range = children[0].range;
        const steps: EvidencePath['steps'] = [...children[0].steps];
        const nodeKeys: string[] = [...children[0].nodeKeys];
        const recordIds: string[] = [...children[0].recordIds];
        let cross = children[0].crossCondition;
        const groupIds = [...children[0].groupIds];
        const titles = [children[0].title];
        for (const child of children.slice(1)) {
          range = addRangeSafe(range, child.range);
          steps.push({ kind: 'add', detail: `加上${child.title}`, range: child.range });
          nodeKeys.push(...child.nodeKeys);
          recordIds.push(...child.recordIds);
          cross = cross || child.crossCondition;
          groupIds.push(...child.groupIds);
          titles.push(`+ ${child.title}`);
        }
        return {
          range, steps, nodeKeys: [...new Set(nodeKeys)], recordIds: [...new Set(recordIds)],
          crossCondition: cross, groupIds: [...new Set(groupIds)], title: titles.join(' ')
        };
      });
    }
  } else {
    targetFragments = direct;
  }

  for (const fragment of targetFragments.slice(0, MAX_PATHS)) {
    const pathId = 'path-' + (sequence += 1);
    if (seen.has(fragment.title + JSON.stringify(fragment.range))) {
      continue;
    }
    seen.add(fragment.title + JSON.stringify(fragment.range));
    paths.push({
      id: pathId,
      title: fragment.title,
      target,
      range: fragment.range,
      recordIds: fragment.recordIds,
      steps: fragment.steps,
      crossCondition: fragment.crossCondition,
      conflictedGroupIds: fragment.groupIds
    });
  }
  return paths;
}

function addRangeSafe(a: Range, b: Range): Range {
  const min = (a.min ?? Number.NEGATIVE_INFINITY) + (b.min ?? Number.NEGATIVE_INFINITY);
  const max = (a.max ?? Number.POSITIVE_INFINITY) + (b.max ?? Number.POSITIVE_INFINITY);
  return {
    min: Number.isFinite(min) ? min : null,
    max: Number.isFinite(max) ? max : null,
    minClosed: (a.min === null ? false : a.minClosed) && (b.min === null ? false : b.minClosed),
    maxClosed: (a.max === null ? false : a.maxClosed) && (b.max === null ? false : b.maxClosed)
  };
}

function cartesian<T>(options: T[][]): T[][] {
  let combos: T[][] = [[]];
  for (const list of options) {
    const next: T[][] = [];
    for (const combo of combos) {
      for (const item of list) {
        next.push([...combo, item]);
      }
    }
    combos = next;
  }
  return combos;
}

function verdictFromEnvelope(envelope: Range, required: Range): WeightVerdict {
  if (contained(envelope, required)) {
    return 'supported';
  }
  if (disjoint(envelope, required)) {
    return 'contradicted';
  }
  return 'partial';
}

function buildMissing(claim: WeightCommitment, cleanNodes: SolveNode[],
  touchedConflictGroups: CaliberGroup[]): MissingRelation[] {
  const missing: MissingRelation[] = [];
  for (const part of claim.object.parts) {
    const directKey = objectKey(canonicalObject([part], COMPONENT_LABELS[part]));
    const hasDirect = cleanNodes.some((node) => !node.conflict && objectKey(node.object) === directKey);
    if (!hasDirect) {
      missing.push({
        kind: 'direct-component',
        object: canonicalObject([part], COMPONENT_LABELS[part]),
        label: COMPONENT_LABELS[part] + '单独量测',
        reason: `现有可共同成立的记录中没有${COMPONENT_LABELS[part]}的直接称量；新增一条该部件（或含它的同口径组合）量测后，净重推导可获得独立支点`
      });
    }
  }
  for (const group of touchedConflictGroups) {
    missing.push({
      kind: 'same-caliber-adjudication',
      object: group.object,
      label: '裁定同口径组 ' + group.id,
      reason: `同口径记录 ${group.recordIds.join('、')} 的区间不能同时成立（${group.reason ?? '区间不相交'}），需要重新称量或出具条件说明`
    });
  }
  return missing;
}

function reasonFor(verdict: WeightVerdict, claim: WeightCommitment, envelope: Range | undefined,
  paths: EvidencePath[], conflictGroups: CaliberGroup[]): string {
  const requiredText = describeRange(claim.range);
  switch (verdict) {
    case 'supported':
      return `联合包络 ${envelope ? describeRange(envelope) : '?'} 完全落入承诺“${claim.raw}”（要求 ${requiredText}）；推导路径 ${paths.length} 条，出处已保留`;
    case 'contradicted':
      return `联合包络 ${envelope ? describeRange(envelope) : '?'} 与承诺“${claim.raw}”（要求 ${requiredText}）不相交，现有可共同成立的量值排除该承诺`;
    case 'partial': {
      const proven = envelope ? describeRange(envelope) : '无';
      return `承诺“${claim.raw}”（要求 ${requiredText}）不能被全部满足：全部量值共同成立的目标包络为 ${proven}；证据仍能证明其中更弱的确定界限（见 proven）`;
    }
    case 'unresolved':
      return `承诺“${claim.raw}”缺少可建立分解的测量关系：现有记录没有覆盖 ${claim.object.label} 的同口径量测，不能从总重/附件反推`;
    case 'conflicted': {
      const candidate = paths.filter((path) => path.conflictedGroupIds.length > 0)
        .map((path) => `${path.title} => ${describeRange(path.range)}（${verdictFromEnvelope(path.range, claim.range)}）`);
      return `承诺“${claim.raw}”的可用推导依赖同口径冲突组 ${conflictGroups.map((g) => g.id).join('、')}，组内记录不能同时成立；各候选路径给出不同裁定（${candidate.join('；') || '无路径'}），不能择一结论`;
    }
    case 'skipped':
      return `“${claim.raw}”为引用、不确定陈述或无公差约数，按核对约定不进入净重裁定`;
  }
}

export function evaluateExtraction(extraction: WeightExtraction, meta: EvaluateMeta,
  extraRecords: WeightRecord[] = []): CaseWeightReport {
  const issues = [...extraction.issues];
  const records = [...extraction.records, ...extraRecords];
  const nodes = buildNodes(records, issues);
  const groups = buildCaliberGroups(nodes);
  const conflictObjectKeys = new Set(groups.filter((group) => group.conflict).map((group) => group.objectKey));
  const nodeGroups = new Map<string, string[]>();
  for (const group of groups) {
    if (!group.conflict) {
      continue;
    }
    for (const node of nodes) {
      if (group.recordIds.some((id) => node.recordIds.includes(id))) {
        const list = nodeGroups.get(node.nodeKey) ?? [];
        list.push(group.id);
        nodeGroups.set(node.nodeKey, list);
      }
    }
  }
  const cleanNodes = nodes.filter((node) =>
    !node.conflict && !conflictObjectKeys.has(objectKey(node.object)));

  const results: CommitmentResult[] = extraction.commitments.map((claim) => {
    const allPaths = enumeratePaths(claim.object, nodes, nodeGroups);
    const cleanPaths = allPaths.filter((path) => path.conflictedGroupIds.length === 0);
    const envelopeRat = envelopeFor(claim.object, cleanNodes);
    const envelope = envelopeToRange(envelopeRat);
    const touchingGroups = groups.filter((group) =>
      group.conflict && allPaths.some((path) =>
        path.conflictedGroupIds.includes(group.id) ||
        path.recordIds.some((id) => group.recordIds.includes(id))));
    const touchingIds = touchingGroups.map((group) => group.id);

    if (!claim.evaluable || claim.mode !== 'asserted') {
      return {
        claimId: claim.id, raw: claim.raw, span: claim.span, object: claim.object,
        required: claim.range, mode: claim.mode, evaluable: false, verdict: 'skipped',
        reason: reasonFor('skipped', claim, undefined, allPaths, []),
        paths: allPaths, evidenceRecordIds: [...new Set(allPaths.flatMap((p) => p.recordIds))],
        conflictGroupIds: [], missing: []
      };
    }

    const touchesClean = cleanNodes.some((node) =>
      node.object.parts.some((part) => claim.object.parts.includes(part)) || cleanPaths.length > 0);
    let verdict: WeightVerdict;
    let proven: Range | undefined;
    if (!touchesClean || !envelope) {
      verdict = touchingIds.length > 0 ? 'conflicted' : 'unresolved';
    } else {
      const cleanVerdict = verdictFromEnvelope(envelope, claim.range);
      if (touchingIds.length > 0 && cleanVerdict === 'partial') {
        verdict = 'conflicted';
      } else if (touchingIds.length > 0 && cleanVerdict === 'unresolved') {
        verdict = 'conflicted';
      } else {
        verdict = cleanVerdict;
      }
      if (verdict === 'partial' && envelope) {
        if (claim.range.min !== null && envelope.min !== null && envelope.min < claim.range.min) {
          proven = {
            min: envelope.min, max: null,
            minClosed: envelope.minClosed, maxClosed: false
          };
        } else if (claim.range.max !== null && envelope.max !== null && envelope.max > claim.range.max) {
          proven = {
            min: null, max: envelope.max,
            minClosed: false, maxClosed: envelope.maxClosed
          };
        } else {
          proven = intersectRanges(envelope, claim.range);
        }
      }
    }

    const missing = verdict === 'supported' ? [] : buildMissing(claim, cleanNodes, touchingGroups);
    const evidenceRecordIds = [...new Set([
      ...cleanNodes.filter((node) => node.object.parts.some((p) => claim.object.parts.includes(p)))
        .flatMap((node) => node.recordIds),
      ...allPaths.flatMap((path) => path.recordIds)
    ])];

    let reason = reasonFor(verdict, claim, envelope, allPaths, touchingGroups);
    if (verdict === 'supported' && touchingIds.length > 0) {
      reason += `；同口径冲突组 ${touchingIds.join('、')} 的候选路径已隔离，本结论由不依赖该组的可共同成立证据给出`;
    }

    return {
      claimId: claim.id, raw: claim.raw, span: claim.span, object: claim.object,
      required: claim.range, mode: claim.mode, evaluable: true, verdict,
      envelope,
      proven,
      reason,
      paths: allPaths, evidenceRecordIds,
      conflictGroupIds: touchingIds, missing
    };
  });

  const totals = emptyTotals();
  for (const result of results) {
    totals[result.verdict] += 1;
  }
  const sharedMeasurements = [...refGroupsSummary(nodes)];
  const decision: CaseWeightReport['decision'] =
    totals.contradicted > 0 ? 'mismatch'
      : totals.partial + totals.unresolved + totals.conflicted > 0 || issues.length > 0
        ? 'review' : 'consistent';

  const reportWithoutDigest = {
    format: 'stone-netweight-1' as const,
    caseId: meta.caseId,
    input: {
      listingVersion: meta.listingVersion,
      certificateVersion: meta.certificateVersion,
      listingDigest: meta.listingDigest,
      certificateDigest: meta.certificateDigest,
      dictionaryRevision: meta.dictionaryRevision,
      dictionaryDigest: meta.dictionaryDigest,
      ...(meta.measurementsDigest ? {
        measurementsDigest: meta.measurementsDigest,
        measurementsRows: meta.measurementsRows ?? 0
      } : {})
    },
    records,
    commitments: extraction.commitments,
    groups,
    sharedMeasurements,
    issues,
    results,
    totals,
    decision
  };
  return { ...reportWithoutDigest, reportDigest: digest(JSON.stringify(reportWithoutDigest)) };
}

function refGroupsSummary(nodes: SolveNode[]): CaseWeightReport['sharedMeasurements'] {
  return nodes.filter((node) => node.nodeKey.startsWith('ref:')).map((node) => ({
    refKey: node.nodeKey.slice(4),
    recordIds: node.recordIds,
    range: node.range,
    conflict: node.conflict
  }));
}

/** 比较基线报告与补测后报告，生成每条承诺的可复查变化。 */
export function buildDeltas(base: CaseWeightReport, supplemented: CaseWeightReport,
  addedIds: string[]): WeightDelta[] {
  const baseById = new Map(base.results.map((result) => [result.claimId, result]));
  const deltas: WeightDelta[] = [];
  for (const after of supplemented.results) {
    const before = baseById.get(after.claimId);
    if (!before) {
      continue;
    }
    const verdictChanged = before.verdict !== after.verdict;
    const envelopeChanged = JSON.stringify(before.envelope ?? null) !== JSON.stringify(after.envelope ?? null);
    if (!verdictChanged && !envelopeChanged) {
      continue;
    }
    const explanation = verdictChanged
      ? `补入 ${addedIds.join('、')} 后裁定由 ${before.verdict} 变为 ${after.verdict}`
      : `补入 ${addedIds.join('、')} 后联合包络发生变化`;
    deltas.push({
      caseId: base.caseId,
      claimId: after.claimId,
      raw: after.raw,
      before: { verdict: before.verdict, envelope: before.envelope },
      after: { verdict: after.verdict, envelope: after.envelope },
      changed: true,
      addedRecordIds: addedIds,
      explanation
    });
    after.change = {
      fromVerdict: before.verdict,
      fromEnvelope: before.envelope,
      addedRecordIds: addedIds,
      explanation
    };
  }
  return deltas;
}

/** 批量报告汇总。 */
export function summarizeBatch(cases: CaseWeightReport[], deltas: WeightDelta[],
  dictionaryRevision: string, dictionaryDigest: string,
  measurements?: { digest: string; rows: number }): NetWeightBatchReport {
  const totals = emptyTotals();
  for (const report of cases) {
    for (const key of VERDICT_KEYS) {
      totals[key] += report.totals[key];
    }
  }
  return {
    format: 'stone-netweight-batch-1',
    dictionaryRevision,
    dictionaryDigest,
    ...(measurements ? { measurements } : {}),
    accepted: cases.length,
    cases,
    deltas,
    totals
  };
}

/** 供审阅台做“假设新增某对象量测”的模拟（不落盘），返回候选裁定变化。 */
export function simulateAddition(report: CaseWeightReport, extraction: WeightExtraction,
  meta: EvaluateMeta, candidate: WeightRecord): CandidateChange | undefined {
  const claim = report.results.find((result) => result.evaluable &&
    result.verdict !== 'supported');
  if (!claim) {
    return undefined;
  }
  const before = report.results.find((result) => result.claimId === claim.claimId)!;
  const simulated = evaluateExtraction(extraction, meta, [candidate]);
  const after = simulated.results.find((result) => result.claimId === claim.claimId)!;
  return {
    candidate: candidate.object,
    label: candidate.object.label,
    verdict: after.verdict,
    envelope: after.envelope,
    changed: after.verdict !== before.verdict ||
      JSON.stringify(after.envelope) !== JSON.stringify(before.envelope)
  };
}
