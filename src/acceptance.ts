import assert from 'node:assert/strict';
import { auditBatch, netWeightBatch, searchBatch } from './io/workbench.js';

const dictionary = 'fixtures/dictionary.json';
const input = 'fixtures/cases.jsonl';
const result = await auditBatch(input,dictionary);
const [header,...rows] = result.trim().split('\n').map((line) => JSON.parse(line));
assert.equal(header.summary.accepted,4);
assert.equal(header.summary.rejected,0);
const green = rows.find((row) => row.report.caseId === 'green-main').report;
assert.equal(green.decision,'consistent');
assert.equal(green.totals.supported,4);
const carat = rows.find((row) => row.report.caseId === 'exact-carat').report;
assert.equal(carat.decision,'mismatch');
assert.equal(carat.totals.contradicted,2);
const uncertain = rows.find((row) => row.report.caseId === 'uncertain-look').report;
assert.equal(uncertain.decision,'review');
assert.equal(uncertain.listing.claims[0].mode,'quoted');
const index = JSON.parse(await searchBatch(input,dictionary,'硬玉',
  { caseId:'green-main', side:'certificate', limit:5 }));
assert.equal(index.hits[0].caseId,'green-main');
assert.ok(index.hits[0].matched.includes('@jada'));
assert.match(index.hits[0].span.text,/翡翠/);

// 净重核对：pq-20261207-005-007 三件合成材料覆盖分解、共享公差与同口径冲突。
const nwBase = JSON.parse(await netWeightBatch('fixtures/netweight-cases.jsonl', dictionary));
assert.equal(nwBase.format, 'stone-netweight-batch-1');
assert.equal(nwBase.accepted, 3);
assert.deepEqual(nwBase.totals, {
  supported: 2, contradicted: 0, partial: 1, unresolved: 1, conflicted: 1, skipped: 1
});
const nw005 = nwBase.cases.find((row: { caseId: string }) => row.caseId === 'pq-20261207-005');
assert.equal(nw005.results[0].verdict, 'partial');
assert.deepEqual(nw005.results[0].envelope, {
  min: 3900, max: 5100, minClosed: true, maxClosed: true
});
assert.equal(nw005.results[0].proven.min, 3900);
const nw006 = nwBase.cases.find((row: { caseId: string }) => row.caseId === 'pq-20261207-006');
assert.equal(nw006.decision, 'consistent');
assert.deepEqual(nw006.results[0].envelope, {
  min: 4400, max: 4400, minClosed: true, maxClosed: true
});
assert.equal(nw006.sharedMeasurements[0].refKey, 'w3');
assert.deepEqual(nw006.sharedMeasurements[0].recordIds, ['cert-r3', 'cert-r4']);
const nw007 = nwBase.cases.find((row: { caseId: string }) => row.caseId === 'pq-20261207-007');
assert.equal(nw007.results[0].verdict, 'conflicted');
assert.equal(nw007.results[1].verdict, 'unresolved');
assert.equal(nw007.groups.some((group: { id: string; conflict: boolean }) =>
  group.id === 'cal:main+mount' && group.conflict), true);

const nwSupplemented = JSON.parse(await netWeightBatch(
  'fixtures/netweight-cases.jsonl', dictionary, 'fixtures/weight-measurements.jsonl'));
assert.equal(nwSupplemented.deltas.length, 2);
assert.deepEqual(nwSupplemented.deltas.map((delta: { caseId: string; before: { verdict: string }; after: { verdict: string } }) =>
  [delta.caseId, delta.before.verdict, delta.after.verdict]), [
  ['pq-20261207-005', 'partial', 'supported'],
  ['pq-20261207-007', 'conflicted', 'supported']
]);
const nw007After = nwSupplemented.cases.find((row: { caseId: string }) => row.caseId === 'pq-20261207-007');
assert.equal(nw007After.results[0].verdict, 'supported');
assert.equal(nw007After.results[1].verdict, 'unresolved');
process.stdout.write(JSON.stringify(header.summary,null,2) + '\n');
process.stdout.write(JSON.stringify({
  netweight: {
    cases: nwBase.accepted,
    baseTotals: nwBase.totals,
    supplementDeltas: nwSupplemented.deltas.length
  }
}, null, 2) + '\n');
