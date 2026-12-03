import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMuseExport, changePoints, markdownStageCount, limitedPeriodCount, stageLabel, jstMinute } from './muse-export.mjs';

const row = (day, price, event_type, extra = {}) => ({
  product_id: 'uniqlo-E450536-000-01',
  brand: 'uniqlo',
  product_name: 'メリノクルーネックセーター',
  scraped_at: `2026-11-${String(day).padStart(2, '0')}T18:10:00Z`,
  price,
  list_price: 3990,
  event_type,
  price_type: 'promo',
  scope_kind: 'all',
  limited_price_end_date: null,
  ...extra,
});

test('jstMinute は日本時間の分までを返す', () => {
  assert.equal(jstMinute('2026-12-02T18:07:30Z'), '2026-12-03T03:07');
});

test('changePoints は同じ値の行をまとめる', () => {
  const h = [row(1, 2990, 'first_markdown'), row(2, 2990, 'markdown'), row(3, 2990, 'markdown'), row(4, 1990, 'markdown')];
  const c = changePoints(h);
  assert.deepEqual(c.map((x) => [x.price, x.event_type]), [[2990, 'first_markdown'], [2990, 'markdown'], [1990, 'markdown']]);
});

test('changePoints は対象の色が変わった行も残し、範囲の中身を持つ', () => {
  const one = { colors: [{ code: '09' }] };
  const two = { colors: [{ code: '09' }, { code: '03' }] };
  const h = [
    row(1, 1990, 'markdown', { scope_kind: 'color', scope_detail: one }),
    row(2, 1990, 'markdown', { scope_kind: 'color', scope_detail: { ...one } }),
    row(3, 1990, 'markdown', { scope_kind: 'color', scope_detail: two }),
  ];
  const c = changePoints(h);
  assert.equal(c.length, 2);
  assert.deepEqual(c[1].scope_detail, two);
});

test('最新の行に写真が無ければ、最後に分かっていた写真を使う', () => {
  const h = [row(1, 1990, 'markdown', { image_url: 'https://example.com/a.jpg' }), row(2, 2990, 'price_up', { image_url: null })];
  const out = buildMuseExport(h, {}, new Date('2026-11-20T00:00:00Z'));
  assert.equal(out.uniqlo.products[0].image_url, 'https://example.com/a.jpg');
});

test('値下げ段階は公開ページと同じく値上げで数え直す', () => {
  assert.equal(markdownStageCount([row(1, 2990, 'first_markdown'), row(2, 1990, 'markdown')]), 2);
  assert.equal(markdownStageCount([row(1, 1990, 'markdown'), row(2, 2990, 'price_up'), row(3, 2990, 'markdown')]), 0);
  assert.equal(stageLabel([row(1, 1990, 'markdown'), row(2, 2990, 'price_up'), row(3, 2990, 'markdown')]), '値上げ後');
});

test('期間限定は終了日ごとに1回と数える', () => {
  const h = [
    row(1, 1990, 'first_limited', { limited_price_end_date: '2026-11-05' }),
    row(2, 1990, 'limited', { limited_price_end_date: '2026-11-05' }),
    row(9, 1990, 'limited', { limited_price_end_date: '2026-11-12' }),
  ];
  assert.equal(limitedPeriodCount(h), 2);
  assert.equal(stageLabel(h), '期間限定2回目');
});

test('buildMuseExport はブランドごとにまとめ、補足と段階を付ける', () => {
  const rows = [row(2, 1990, 'markdown'), row(1, 2990, 'first_markdown'), { ...row(1, 990, 'first_markdown'), product_id: 'gu-1', brand: 'gu' }];
  const out = buildMuseExport(rows, {
    lines: new Map([['uniqlo-E450536-000-01', ['JW ANDERSON']]]),
    attributes: new Map([['uniqlo-E450536-000-01', { composition: '100％ 毛', colors: [{ code: '09', name: 'BLACK' }] }]]),
  }, new Date('2026-11-20T00:00:00Z'));
  assert.equal(out.uniqlo.product_count, 1);
  assert.equal(out.gu.product_count, 1);
  const p = out.uniqlo.products[0];
  assert.equal(p.current.price, 1990);
  assert.equal(p.current.stage, '2段階目');
  assert.equal(p.first_seen, '2026-11-02T03:10');
  assert.deepEqual(p.lines, ['JW ANDERSON']);
  assert.equal(p.composition, '100％ 毛');
  assert.equal(p.changes.length, 2);
  assert.equal(out.uniqlo.generated_at_jst, '2026-11-20T09:00');
});
