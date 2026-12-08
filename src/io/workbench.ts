import { collectPacket, readPacket } from '../casebook/dossier.js';
import { regression } from '../casebook/regression.js';
import { reviewQueue } from '../casebook/summary.js';
import { vocabularyHealth } from '../text/vocabulary.js';
import { Auditor, verifyEvidence } from '../casebook/audit.js';
import type { AuditReport, FindingTotals } from '../casebook/audit.js';
import { annotation, score } from '../casebook/annotations.js';
import { PassageIndex } from '../casebook/retrieval.js';
import type { SearchFilter } from '../casebook/retrieval.js';
import { applyReview, readReview } from '../casebook/review.js';
import { Lexicon } from '../text/lexicon.js';
import { batchItem, dictionary } from './schema.js';
import type { BatchItem } from './schema.js';
import { asLines, enforceDistinct, fileJson, fileRows } from './documents.js';
import type { FileRows } from './documents.js';
import { extractWeightCase } from '../weight/extract.js';
import { buildDeltas, evaluateExtraction, summarizeBatch } from '../weight/verify.js';
import { supplementToRecord, weightSupplement } from './weight-schema.js';
import type { WeightSupplementInput } from './weight-schema.js';
import { digest, fingerprintDictionary } from '../casebook/audit.js';
import type { CaseWeightReport, WeightDelta } from '../weight/model.js';

interface AuditedInput {
  dictionaryRevision: string;
  dictionaryDigest: string;
  input: FileRows<BatchItem>;
  reports: AuditReport[];
}

export interface BatchSummary {
  dictionaryRevision: string;
  dictionaryDigest: string;
  accepted: number;
  rejected: number;
  consistent: number;
  mismatch: number;
  review: number;
  totals: FindingTotals;
}

async function cases(path: string): Promise<FileRows<BatchItem>> {
  return enforceDistinct(await fileRows(path, batchItem), (item) => item.caseId);
}

async function audited(path: string, dictionaryPath: string): Promise<AuditedInput> {
  const data = dictionary(await fileJson(dictionaryPath));
  const auditor = new Auditor(data);
  const input = await cases(path);
  return {
    dictionaryRevision: data.revision,
    dictionaryDigest: auditor.dictionaryDigest,
    input,
    reports: input.values.map(({ value }) => {
      const report = auditor.audit(value);
      verifyEvidence(report, value);
      return report;
    })
  };
}

export function summarize(data: AuditedInput): BatchSummary {
  const counts = { consistent: 0, mismatch: 0, review: 0 };
  const totals: FindingTotals = { supported: 0, contradicted: 0, inconclusive: 0, unasserted: 0 };
  for (const row of data.reports) {
    counts[row.decision] += 1;
    for (const key of Object.keys(totals) as Array<keyof FindingTotals>) {
      totals[key] += row.totals[key];
    }
  }
  return {
    dictionaryRevision: data.dictionaryRevision, dictionaryDigest: data.dictionaryDigest,
    accepted: data.reports.length, rejected: data.input.errors.length,
    ...counts, totals
  };
}

export async function auditBatch(path: string, dictionaryPath: string): Promise<string> {
  const data = await audited(path, dictionaryPath);
  const ordered = data.reports.map((report, index) => ({
    line: data.input.values[index].line, type: 'report', report
  }));
  const rejected = data.input.errors.map((entry) => ({ ...entry, type: 'error' }));
  const records = [...ordered, ...rejected].sort((a, b) => a.line - b.line);
  return asLines([{ type: 'summary', summary: summarize(data) }, ...records]);
}

function noInputErrors<T>(result: FileRows<T>, source: string): T[] {
  if (result.errors.length) {
    throw new Error(source + ' 第 ' + result.errors[0].line + ' 行：' + result.errors[0].message);
  }
  return result.values.map((row) => row.value);
}

export async function evaluateBatch(path: string, dictionaryPath: string, goldPath: string): Promise<string> {
  const data = await audited(path, dictionaryPath);
  noInputErrors(data.input, '核对件');
  const expected = enforceDistinct(await fileRows(goldPath, annotation), (item) => item.caseId);
  return JSON.stringify(score(data.reports, noInputErrors(expected, '人工标注')), null, 2) + '\n';
}

export async function searchBatch(
  path: string, dictionaryPath: string, query: string, filter: SearchFilter
): Promise<string> {
  const data = dictionary(await fileJson(dictionaryPath));
  const found = new PassageIndex(noInputErrors(await cases(path), '核对件'),
    new Lexicon(data.revision, data.entries)).search(query, filter);
  return JSON.stringify({ dictionaryRevision: data.revision, hits: found }, null, 2) + '\n';
}

export async function reviewBatch(path: string, dictionaryPath: string, reviewPath: string): Promise<string> {
  const data = await audited(path, dictionaryPath);
  noInputErrors(data.input, '核对件');
  const files = await fileRows(reviewPath, readReview);
  const reviews = noInputErrors(enforceDistinct(files, (item) => item.caseId), '复核单');
  const lookup = new Map(data.reports.map((report) => [report.caseId, report]));
  const decided = reviews.map((review) => {
    const report = lookup.get(review.caseId);
    if (!report) {
      throw new Error('复核件不在提交范围：' + review.caseId);
    }
    return { type: 'review', ...applyReview(report, review) };
  });
  return asLines(decided);
}

export async function queueBatch(path: string, dictionaryPath: string, limit: number): Promise<string> {
  const data = await audited(path,dictionaryPath);
  noInputErrors(data.input,'核对件');
  return JSON.stringify(reviewQueue(data.reports,limit),null,2) + '\n';
}

export async function coverageBatch(path: string, dictionaryPath: string): Promise<string> {
  const data = dictionary(await fileJson(dictionaryPath));
  const input = noInputErrors(await cases(path),'核对件');
  return JSON.stringify(vocabularyHealth(input,data),null,2) + '\n';
}

export async function regressionBatch(path: string, dictionaryPath: string, previous: string): Promise<string> {
  const before = await audited(path,previous);
  const after = await audited(path,dictionaryPath);
  noInputErrors(before.input,'旧词表核对件');
  noInputErrors(after.input,'新词表核对件');
  return JSON.stringify(regression(before.reports,after.reports),null,2) + '\n';
}

export async function explainBatch(path: string, dictionaryPath: string, caseId: string, claim?: string): Promise<string> {
  const data = await audited(path,dictionaryPath);
  noInputErrors(data.input,'核对件');
  const input = data.input.values.find((row) => row.value.caseId === caseId);
  const report = data.reports.find((row) => row.caseId === caseId);
  if (!input || !report) {
    throw new Error('核对件不在提交范围：' + caseId);
  }
  const packet = collectPacket(report,input.value);
  return JSON.stringify(claim ? readPacket(packet,claim,10) : packet,null,2) + '\n';
}

/**
 * 可重复办理的净重核对：从商品页与鉴定文字识别总重/净重/附件及计入关系，
 * 在共享变量的区间约束下求联合包络、证据路径与缺失关系；
 * 可选 --measurements 补录新的附件或裸石量测，输出基线到补测后的可复查变化。
 */
export async function netWeightBatch(
  path: string,
  dictionaryPath: string,
  measurementsPath?: string,
  caseFilter?: string
): Promise<string> {
  const dictData = dictionary(await fileJson(dictionaryPath));
  const dictionaryDigest = fingerprintDictionary(dictData);
  const inputRows = enforceDistinct(await fileRows(path, batchItem), (item) => item.caseId);
  const items = noInputErrors(inputRows, '净重核对件');
  const selected = caseFilter ? items.filter((item) => item.caseId === caseFilter) : items;
  if (caseFilter && selected.length === 0) {
    throw new Error('核对件不在提交范围：' + caseFilter);
  }

  let supplements: WeightSupplementInput[] = [];
  let measurementsMeta: { digest: string; rows: number } | undefined;
  if (measurementsPath) {
    const rows = enforceDistinct(
      await fileRows(measurementsPath, weightSupplement), (row) => row.id);
    supplements = noInputErrors(rows, '补测量测');
    const unknown = supplements.find((row) => !items.some((item) => item.caseId === row.caseId));
    if (unknown) {
      throw new Error('补测指向不在提交范围的件：' + unknown.caseId + '（补测编号 ' + unknown.id + '）');
    }
    const fingerprintSource = supplements.map((row) => [
      row.caseId, row.id, row.object ?? '', row.parts ?? [], row.value ?? null,
      row.range ?? null, row.operator ?? '', row.boundValue ?? null, row.unit ?? ''
    ]);
    measurementsMeta = { digest: digest(JSON.stringify(fingerprintSource)), rows: supplements.length };
  }

  const cases: CaseWeightReport[] = [];
  const deltas: WeightDelta[] = [];
  for (const item of selected) {
    const extraction = extractWeightCase({
      listing: item.listing,
      certificate: item.certificate,
      listingVersion: item.listingVersion,
      certificateVersion: item.certificateVersion
    });
    const meta = {
      caseId: item.caseId,
      listingVersion: item.listingVersion,
      certificateVersion: item.certificateVersion,
      listingDigest: digest(item.listing),
      certificateDigest: digest(item.certificate),
      dictionaryRevision: dictData.revision,
      dictionaryDigest
    };
    const base = evaluateExtraction(extraction, meta);
    const rowsForCase = supplements.filter((row) => row.caseId === item.caseId);
    if (rowsForCase.length === 0) {
      cases.push(base);
      continue;
    }
    const extra = rowsForCase.map(supplementToRecord);
    const after = evaluateExtraction(extraction, {
      ...meta,
      measurementsDigest: measurementsMeta?.digest,
      measurementsRows: measurementsMeta?.rows
    }, extra);
    deltas.push(...buildDeltas(base, after, extra.map((record) => record.id)));
    cases.push(after);
  }

  const batch = summarizeBatch(cases, deltas, dictData.revision, dictionaryDigest, measurementsMeta);
  return JSON.stringify(batch, null, 2) + '\n';
}
