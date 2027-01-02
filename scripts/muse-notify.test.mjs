import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildNotice, jstDate, noticeHeading, newLimitedRows } from './muse-notify.mjs';

test('jstDate：日本時間の日付', () => {
  assert.equal(jstDate(new Date('2026-12-27T18:49:00Z')), '2026-12-28');
});

test('newLimitedRows：前日に無い商品・終了日だけ（号外で終了日が変わったものも入る）', () => {
  const y = [{ product_id: 'A', limited_price_end_date: '2026-12-31' }, { product_id: 'B', limited_price_end_date: '2026-12-27' }];
  const t = [
    { product_id: 'A', limited_price_end_date: '2026-12-31' },
    { product_id: 'B', limited_price_end_date: '2026-12-29' },
    { product_id: 'C', limited_price_end_date: '2026-12-29' },
    { product_id: 'C', limited_price_end_date: '2026-12-29' },
  ];
  assert.deepEqual(newLimitedRows(t, y).map((r) => r.product_id), ['B', 'C']);
});

test('buildNotice：月曜の期間限定は臨時として出す', () => {
  const limited = [
    { product_name: 'A', limited_price_end_date: '2026-12-31' },
    { product_name: 'B', limited_price_end_date: '2026-12-29' },
    { product_name: 'C', limited_price_end_date: '2026-12-31' },
  ];
  const s = buildNotice('2026-12-28', 'uniqlo', { limited, markdown: [{ product_name: 'D' }] });
  assert.ok(s.startsWith(noticeHeading('2026-12-28', 'uniqlo')));
  assert.match(s, /新しい期間限定3件（12\/29まで1・12\/31まで2）、値下げの始まり1件/);
  assert.match(s, /12\/28\(月\)/);
  assert.match(s, /臨時/);
  assert.match(s, /⑤状態：未対応/);
});

test('buildNotice：火曜は臨時と書かない・何も無ければ出さない', () => {
  const s = buildNotice('2026-12-29', 'gu', { markdown: [{ product_name: 'E' }] });
  assert.doesNotMatch(s, /臨時/);
  assert.equal(buildNotice('2026-12-29', 'gu', {}), null);
});

test('readAllRows：1,000行で切れずに最後まで辿る(Issue #175 のレビュー指摘)', async () => {
  const { readAllRows } = await import('./muse-notify.mjs');
  const all = Array.from({ length: 2345 }, (_, i) => ({ i }));
  const seen = [];
  const rows = await readAllRows(async (a, b) => { seen.push([a, b]); return { data: all.slice(a, b + 1), error: null }; });
  assert.equal(rows.length, 2345);
  assert.deepEqual(seen, [[0, 999], [1000, 1999], [2000, 2999]]);
});
