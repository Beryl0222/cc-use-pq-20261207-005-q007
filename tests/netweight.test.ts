import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { main } from '../src/cli.js';
import { netWeightBatch } from '../src/io/workbench.js';
import { extractWeightCase } from '../src/weight/extract.js';
import { evaluateExtraction } from '../src/weight/verify.js';
import { simplexMax, Rat } from '../src/weight/solver.js';
import { supplementToRecord, weightSupplement } from '../src/io/weight-schema.js';
import { asLines } from '../src/io/documents.js';
import type { BatchItem } from '../src/io/schema.js';
import type { CaseWeightReport } from '../src/weight/model.js';

const dictionary = 'fixtures/dictionary.json';
const casesPath = 'fixtures/netweight-cases.jsonl';
const measurementsPath = 'fixtures/weight-measurements.jsonl';

function loadCases(path: string): BatchItem[] {
  return readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as BatchItem);
}

const pqCases = loadCases(casesPath);
const byId = (id: string): BatchItem => {
  const item = pqCases.find((row) => row.caseId === id);
  if (!item) {
    throw new Error('缺少夹具件 ' + id);
  }
  return item;
};

const meta = {
  caseId: 'unit', listingVersion: 'l1', certificateVersion: 'c1',
  listingDigest: 'a'.repeat(64), certificateDigest: 'b'.repeat(64),
  dictionaryRevision: 'sample-zh-v1', dictionaryDigest: 'c'.repeat(64)
};

function runWeight(listing: string, certificate: string, extraRows: unknown[] = []): CaseWeightReport {
  const extraction = extractWeightCase({ listing, certificate, listingVersion: 'l', certificateVersion: 'c' });
  const extra = extraRows.map((row) => supplementToRecord(weightSupplement(row)));
  return evaluateExtraction(extraction, meta, extra);
}

test('pq-005：同份报告的总重减去镶座与挂绳，只能证明净重下限 3.9 克', async () => {
  const batch = JSON.parse(await netWeightBatch(casesPath, dictionary)) as {
    cases: CaseWeightReport[];
  };
  const report = batch.cases.find((row) => row.caseId === 'pq-20261207-005')!;
  assert.equal(report.decision, 'review');
  assert.equal(report.totals.partial, 1);
  const claim = report.results[0];
  assert.equal(claim.verdict, 'partial');
  assert.deepEqual(claim.envelope, {
    min: 3900, max: 5100, minClosed: true, maxClosed: true
  });
  assert.deepEqual(claim.proven, { min: 3900, max: null, minClosed: true, maxClosed: false });
  assert.match(claim.reason, /3\.9克/);
  // 分解关系与原文坐标保留。
  const whole = report.records.find((record) => record.text === '6至7克')!;
  const mount = report.records.find((record) => record.text === '1.4至1.6克' && record.role === 'attachment')!;
  const cord = report.records.find((record) => record.text === '0.5克')!;
  assert.equal(whole.object.parts.join('+'), 'main+mount+cord');
  assert.equal(mount.inclusionOf, whole.id);
  assert.equal(cord.inclusionOf, whole.id);
  assert.equal(byId('pq-20261207-005').certificate.slice(whole.span!.start, whole.span!.end), '6至7克');
  assert.equal(byId('pq-20261207-005').certificate.slice(mount.span!.start, mount.span!.end), '1.4至1.6克');
  assert.ok(claim.paths[0].title.includes('项链整体'));
  assert.deepEqual(claim.paths[0].range, { min: 3900, max: 5100, minClosed: true, maxClosed: true });
  assert.equal(claim.paths[0].crossCondition, false);
  assert.deepEqual(claim.missing.map((item) => item.kind), ['direct-component']);
});

test('pq-006：同一镶座公差被两条记录引用时合并为一个变量，多路径联合把净重钉在 4.4 克', async () => {
  const batch = JSON.parse(await netWeightBatch(casesPath, dictionary)) as { cases: CaseWeightReport[] };
  const report = batch.cases.find((row) => row.caseId === 'pq-20261207-006')!;
  assert.equal(report.decision, 'consistent');
  const mainClaim = report.results.find((row) => row.raw === '不少于4克')!;
  const accentSumClaim = report.results.find((row) => row.raw === '不少于5克')!;
  assert.equal(mainClaim.verdict, 'supported');
  assert.deepEqual(mainClaim.envelope, { min: 4400, max: 4400, minClosed: true, maxClosed: true });
  assert.equal(accentSumClaim.verdict, 'supported');
  assert.deepEqual(accentSumClaim.envelope, { min: 5200, max: 5200, minClosed: true, maxClosed: true });
  // 两个文字出现的 1.4–1.6 克通过 refKey=w3 合并为同一个共享测量。
  assert.deepEqual(report.sharedMeasurements, [{
    refKey: 'w3',
    recordIds: ['cert-r3', 'cert-r4'],
    range: { min: 1400, max: 1600, minClosed: true, maxClosed: true },
    conflict: false
  }]);
  const pathRanges = mainClaim.paths.map((path) => [path.title.slice(0, 12), path.range.min, path.range.max]);
  assert.ok(pathRanges.some((row) => row[1] === 3800 && row[2] === 4400));
  assert.ok(pathRanges.some((row) => row[1] === 4400 && row[2] === 5000));
  // 每条路径的出处都保留了记录编号。
  for (const path of mainClaim.paths) {
    assert.ok(path.recordIds.length >= 2);
    for (const id of path.recordIds) {
      assert.ok(report.records.some((record) => record.id === id) || id.startsWith('ref:'));
    }
  }
});

test('pq-007：同口径记录互斥只影响依赖它的主石承诺，配石承诺仍为缺关系', async () => {
  const batch = JSON.parse(await netWeightBatch(casesPath, dictionary)) as { cases: CaseWeightReport[] };
  const report = batch.cases.find((row) => row.caseId === 'pq-20261207-007')!;
  const group = report.groups.find((row) => row.id === 'cal:main+mount')!;
  assert.equal(group.conflict, true);
  assert.deepEqual(group.recordIds, ['cert-r1', 'cert-r4']);
  const mainClaim = report.results.find((row) => row.raw === '不少于4克')!;
  const accentClaim = report.results.find((row) => row.raw === '不少于0.6克')!;
  const approxClaim = report.results.find((row) => row.raw === '约6克')!;
  assert.equal(mainClaim.verdict, 'conflicted');
  assert.deepEqual(mainClaim.conflictGroupIds, ['cal:main+mount']);
  // 两条候选路径对同一承诺给出相反裁定，报告保留两端出处。
  const candidateText = mainClaim.reason;
  assert.match(candidateText, /\[4\.3克,4\.9克\].*supported/);
  assert.match(candidateText, /\[3\.5克,3\.9克\].*contradicted/);
  assert.ok(mainClaim.paths.some((path) => path.crossCondition === true));
  // 不相关的配石承诺不被拖入冲突。
  assert.equal(accentClaim.verdict, 'unresolved');
  assert.deepEqual(accentClaim.conflictGroupIds, []);
  assert.deepEqual(accentClaim.missing.map((item) => item.kind), ['direct-component']);
  // 无公差约数被识别但跳过裁定，并保留问题与坐标。
  assert.equal(approxClaim.verdict, 'skipped');
  assert.equal(approxClaim.evaluable, false);
  assert.ok(report.issues.some((issue) => issue.rule === 'unqualified-approx'));
  const approxRecord = report.commitments.find((claim) => claim.raw === '约6克')!;
  assert.equal(byId('pq-20261207-007').listing.slice(approxRecord.span.start, approxRecord.span.end), '约6克');
});

test('补录裸石量测后，005 与 007 的目标承诺获得可复查的裁定变化，其余结论不变', async () => {
  const batch = JSON.parse(await netWeightBatch(casesPath, dictionary, measurementsPath)) as {
    cases: CaseWeightReport[];
    deltas: Array<{ caseId: string; claimId: string; changed: boolean;
      before: { verdict: string }; after: { verdict: string }; addedRecordIds: string[]; explanation: string }>;
  };
  assert.equal(batch.deltas.length, 2);
  const d005 = batch.deltas.find((delta) => delta.caseId === 'pq-20261207-005')!;
  const d007 = batch.deltas.find((delta) => delta.caseId === 'pq-20261207-007')!;
  assert.equal(d005.before.verdict, 'partial');
  assert.equal(d005.after.verdict, 'supported');
  assert.deepEqual(d005.addedRecordIds, ['sup-add-bare-main-1']);
  assert.equal(d007.before.verdict, 'conflicted');
  assert.equal(d007.after.verdict, 'supported');
  assert.deepEqual(d007.addedRecordIds, ['sup-add-bare-main-2']);
  const r005 = batch.cases.find((row) => row.caseId === 'pq-20261207-005')!;
  const c005 = r005.results[0];
  assert.equal(c005.verdict, 'supported');
  assert.deepEqual(c005.envelope, { min: 4000, max: 4200, minClosed: true, maxClosed: true });
  assert.equal(c005.change?.fromVerdict, 'partial');
  const r007 = batch.cases.find((row) => row.caseId === 'pq-20261207-007')!;
  const c007Main = r007.results.find((row) => row.raw === '不少于4克')!;
  const c007Accent = r007.results.find((row) => row.raw === '不少于0.6克')!;
  assert.equal(c007Main.verdict, 'supported');
  assert.deepEqual(c007Main.envelope, { min: 4200, max: 4300, minClosed: true, maxClosed: true });
  assert.equal(c007Main.change?.fromVerdict, 'conflicted');
  // 新裸石路径独立成立，但同口径 A/D 冲突仍作为组问题保留。
  assert.ok(r007.groups.some((group) => group.id === 'cal:main+mount' && group.conflict));
  assert.ok(c007Main.paths.some((path) => path.recordIds.includes('sup-add-bare-main-2')));
  // 只有目标承诺变化：配石仍缺关系，006 无补测且结论不变。
  assert.equal(c007Accent.verdict, 'unresolved');
  const r006 = batch.cases.find((row) => row.caseId === 'pq-20261207-006')!;
  assert.equal(r006.results.every((row) => row.verdict === 'supported'), true);
});

test('净重核对可重复：同输入两次批次报告指纹一致', async () => {
  const first = await netWeightBatch(casesPath, dictionary);
  const second = await netWeightBatch(casesPath, dictionary);
  assert.equal(first, second);
  const parsed = JSON.parse(first) as { cases: CaseWeightReport[] };
  for (const report of parsed.cases) {
    assert.match(report.reportDigest, /^[a-f0-9]{64}$/);
  }
});

test('只有下限或上限信息时仍给出能证明的部分', () => {
  const lowerOnly = runWeight('主石净重不少于4克。', '主石鉴定重量至少4.2克。');
  const lowerClaim = lowerOnly.results[0];
  assert.equal(lowerClaim.verdict, 'supported');
  assert.deepEqual(lowerClaim.envelope, { min: 4200, max: null, minClosed: true, maxClosed: false });

  const upperContradiction = runWeight('主石净重不少于4克。', '主石重量不超过3.8克。');
  assert.equal(upperContradiction.results[0].verdict, 'contradicted');

  const strictBoundary = runWeight('主石净重不少于4克。', '主石重量超过4克。');
  // 证据是严格大于 4000，承诺闭下限 >=4000：包络 (4000, ∞) 仍满足承诺。
  assert.equal(strictBoundary.results[0].verdict, 'supported');
});

test('不同口径的组合记录通过共享部件联合求解，不产生跨对象直接相减的路径', () => {
  const report = runWeight(
    '主石净重不少于4克。',
    '记录1：项链整体重6至7克，含1.4至1.6克的镶座、0.5克挂绳。记录2：主石与镶座一同称量5.4至5.8克。'
  );
  const claim = report.results[0];
  // 两条分解路径分别给出 [3900,5100] 与 [3800,4400]，联合包络收敛到 [3900,4400]。
  assert.deepEqual(claim.envelope, { min: 3900, max: 4400, minClosed: true, maxClosed: true });
  assert.equal(claim.verdict, 'partial');
  const titles = claim.paths.map((path) => path.title);
  assert.ok(titles.some((title) => title.includes('项链整体')));
  assert.ok(titles.some((title) => title.includes('主石与镶座')));
  // 没有任何路径把“整体”与“主石+镶座”两条不同口径记录直接相减。
  for (const path of claim.paths) {
    assert.ok(!path.title.includes('主石与镶座(') || path.steps.length <= 3);
  }
});

test('精确有理数单纯形覆盖有界、无界与不可行', () => {
  const bounded = simplexMax(1, [
    { coeff: [Rat.one()], rhs: Rat.integer(10) }
  ], [Rat.one()]);
  assert.equal(bounded.status, 'optimal');
  assert.equal(bounded.status === 'optimal' && bounded.value.toNumber(), 10);

  const infeasible = simplexMax(1, [
    { coeff: [Rat.one()], rhs: Rat.integer(1) },
    { coeff: [Rat.one().neg()], rhs: Rat.integer(-2) }
  ], [Rat.one()]);
  assert.equal(infeasible.status, 'infeasible');

  const unbounded = simplexMax(1, [], [Rat.one()]);
  assert.equal(unbounded.status, 'unbounded');
  const atOrigin = simplexMax(1, [], [Rat.one().neg()]);
  assert.equal(atOrigin.status, 'optimal');
  assert.equal(atOrigin.status === 'optimal' && atOrigin.value.toNumber(), 0);
});

test('补测行合同拒绝字段漂移、无法识别对象和缺少量值', () => {
  assert.throws(() => weightSupplement({
    caseId: 'pq-20261207-005', id: 'x1', object: 'main', range: [4, 4.2], unit: 'g', extra: 1
  }), /未识别的字段/);
  assert.throws(() => weightSupplement({
    caseId: 'pq-20261207-005', id: 'x1', object: '不存在部件', value: 4
  }), /无法识别补测对象/);
  assert.throws(() => weightSupplement({
    caseId: 'pq-20261207-005', id: 'x1', object: 'main'
  }), /恰好提供/);
  assert.throws(() => weightSupplement({
    caseId: '../bad', id: 'x1', object: 'main', value: 4
  }), /编号/);
  const row = weightSupplement({
    caseId: 'pq-20261207-005', id: 'x1', object: '主石', operator: 'gte', value: 4, unit: 'g'
  });
  const record = supplementToRecord(row);
  assert.equal(record.id, 'sup-x1');
  assert.deepEqual(record.range, { min: 4000, max: null, minClosed: true, maxClosed: false });
});

test('CLI netweight 输出 JSON 批次，--case 聚焦单件，--output 原子写出', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'netweight-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const stdout: string[] = [];
  await main(['netweight', '--input', casesPath, '--dictionary', dictionary,
    '--measurements', measurementsPath], (value) => stdout.push(value));
  const batch = JSON.parse(stdout.join('')) as { format: string; deltas: unknown[] };
  assert.equal(batch.format, 'stone-netweight-batch-1');
  assert.equal(batch.deltas.length, 2);

  const focused: string[] = [];
  await main(['netweight', '--input', casesPath, '--dictionary', dictionary, '--case', 'pq-20261207-006'],
    (value) => focused.push(value));
  const focusedBatch = JSON.parse(focused.join('')) as { accepted: number; cases: CaseWeightReport[] };
  assert.equal(focusedBatch.accepted, 1);
  assert.equal(focusedBatch.cases[0].caseId, 'pq-20261207-006');

  const output = join(home, 'nw.json');
  await main(['netweight', '--input', casesPath, '--dictionary', dictionary, '--output', output]);
  const written = JSON.parse(await readFile(output, 'utf8')) as { accepted: number };
  assert.equal(written.accepted, 3);
  await assert.rejects(() => main(['netweight', '--input', casesPath, '--dictionary', dictionary, '--query', 'x']),
    /参数组合无效/);
});

test('补测文件行错误按行隔离抛出并指出行号', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'netweight-bad-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bad = join(home, 'bad-measurements.jsonl');
  await writeFile(bad, asLines([
    { caseId: 'pq-20261207-005', id: 'good-1', object: 'main', value: 4 },
    { caseId: 'pq-20261207-005', id: 'bad-1', object: '??', value: 4 }
  ]));
  await assert.rejects(
    () => netWeightBatch(casesPath, dictionary, bad),
    /补测量测 第 2 行/
  );
});
