import test from 'node:test';
import assert from 'node:assert/strict';
import { lineTagsFrom, productLineRows } from './product-lines.mjs';

test('lineTagsFrom: ライン用のグループだけを取り出す', () => {
  const tags = [
    { groupName: 'category', values: [{ name: 'tops', localizationName: 'トップス' }] },
    { groupName: 'special-collection', values: [{ name: 'uniqlo-c', localizationName: 'UNIQLO : C' }, { name: 'uniqlo-u', localizationName: 'Uniqlo U' }] },
    { groupName: 'ut', values: [{ name: 'yoasobi-26ss', localizationName: 'YOASOBI（UT）' }] },
  ];
  assert.deepEqual(lineTagsFrom(tags), [
    { group: 'special-collection', value: 'uniqlo-c', label: 'UNIQLO : C' },
    { group: 'special-collection', value: 'uniqlo-u', label: 'Uniqlo U' },
    { group: 'ut', value: 'yoasobi-26ss', label: 'YOASOBI（UT）' },
  ]);
});

test('lineTagsFrom: タグが無くても空を返す', () => {
  assert.deepEqual(lineTagsFrom(undefined), []);
});

test('productLineRows: price_events と同じ product_id で、重複を除く', () => {
  const tag = { group: 'special-collection', value: 'uniqlo-c', label: 'UNIQLO : C' };
  const items = [
    { productId: 'E487258-000', priceGroup: '00' },
    { productId: 'E487258-000', priceGroup: '00' },
    { productId: 'E492123-000', priceGroup: '00' },
    {},
  ];
  const rows = productLineRows({ brand: 'uniqlo', items, tag, nowIso: '2026-11-05T00:00:00Z' });
  assert.deepEqual(rows.map((r) => r.product_id), ['uniqlo-E487258-000-00', 'uniqlo-E492123-000-00']);
  assert.equal(rows[0].line_key, 'special-collection:uniqlo-c');
  assert.equal(rows[0].line_label, 'UNIQLO : C');
});

import { linesFromDetail, groupProductIdsByCode } from './product-lines.mjs';

test('linesFromDetail: 特徴の説明文の「JW ANDERSONのロゴ入り」で見分ける(E484249)', () => {
  const detail = {
    breadcrumbs: { gender: { name: 'MEN', locale: 'Men' }, subcategory: { name: 'blouson', locale: 'ブルゾン・パーカ' } },
    longDescription: '- ややゆったりしたシルエット。',
    images: { features: [{ image: 'x.jpg', text: 'フロントファスナーのスライダーや左前裾にJW ANDERSONのロゴ入り。' }] },
  };
  assert.deepEqual(linesFromDetail(detail), [{ key: 'special-collection:uniqlo-and-jw-anderson', label: 'UNIQLO and JW ANDERSON' }]);
});

test('linesFromDetail: パンくずの「uniqlo and ○○」は知らないラインでも拾う', () => {
  const detail = { breadcrumbs: { subcategory: { name: 'uniqlo and new designer', locale: 'UNIQLO and NEW DESIGNER' } } };
  assert.deepEqual(linesFromDetail(detail), [{ key: 'special-collection:uniqlo-and-new-designer', label: 'UNIQLO and NEW DESIGNER' }]);
});

test('linesFromDetail: 既知のラインはパンくずでも公式タグと同じ key・名前にする', () => {
  const detail = { breadcrumbs: { subcategory: { name: 'uniqlo and cecilie bahnsen', locale: 'UNIQLO and Cecilie bahnsen' } } };
  assert.deepEqual(linesFromDetail(detail), [{ key: 'special-collection:uniqlo-and-cecilie-bahnsen', label: 'UNIQLO and Cecilie Bahnsen' }]);
});

test('linesFromDetail: 特集ページへのリンクで見分ける', () => {
  const detail = { images: { features: [{ text: '<a href="https://www.uniqlo.com/jp/ja/women/special-collaboration/uniqlo-c">商品ラインナップはこちら</a>' }] } };
  assert.deepEqual(linesFromDetail(detail), [{ key: 'special-collection:uniqlo-c', label: 'UNIQLO : C' }]);
});

test('linesFromDetail: UT・ふつうの商品・手がかりの無い「コラボ」は拾わない', () => {
  assert.deepEqual(linesFromDetail({ longDescription: 'UNIQLO UTのグラフィック。' }), []);
  assert.deepEqual(linesFromDetail({ longDescription: '- 当時、大人気のコラボレーション商品を復刻。' }), []);
  assert.deepEqual(linesFromDetail({ breadcrumbs: { subcategory: { name: 'blouson', locale: 'ブルゾン' } } }), []);
  assert.deepEqual(linesFromDetail(undefined), []);
});

test('groupProductIdsByCode: 価格グループ違いを商品コードでまとめる', () => {
  const groups = groupProductIdsByCode(['uniqlo-E484249-000-01', 'uniqlo-E484249-000-00', 'gu-E361142-000-01', 'bad']);
  assert.deepEqual(groups, [
    { brand: 'uniqlo', code: 'E484249-000', priceGroup: '01', productIds: ['uniqlo-E484249-000-01', 'uniqlo-E484249-000-00'] },
    { brand: 'gu', code: 'E361142-000', priceGroup: '01', productIds: ['gu-E361142-000-01'] },
  ]);
});
