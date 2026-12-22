import test from 'node:test';
import assert from 'node:assert/strict';
import { referencePriceOf, referenceLabelOf, groupByBase, maxRecordedByBase } from '../docs/original-price.mjs';

const sourcesOf = ({ regular = {}, historical = {}, rows = [] } = {}) => {
  const regularPrices = new Map(Object.entries(regular));
  return {
    regularPrices,
    regularByBase: groupByBase(regularPrices),
    historicalRegular: new Map(Object.entries(historical)),
    maxByBase: maxRecordedByBase([rows]),
  };
};

test('定価欄が今より高ければ通常価格(GU の会員価格など)', () => {
  assert.deepEqual(referencePriceOf({ product_id: 'gu-E1-000-00', price: 990, list_price: 1490 }, sourcesOf()), { price: 1490, kind: 'regular' });
});

test('その価格グループの通常価格の記録を使う', () => {
  const s = sourcesOf({ regular: { 'uniqlo-E1-000-00': 7990 } });
  assert.deepEqual(referencePriceOf({ product_id: 'uniqlo-E1-000-00', price: 5990, list_price: 5990 }, s), { price: 7990, kind: 'regular' });
});

test('/01 に分かれたグループは、/00 の通常価格で補う(Issue #142 ヒートテックライニングミトン)', () => {
  const s = sourcesOf({ regular: { 'uniqlo-E488817-000-00': 1990 } });
  assert.deepEqual(referencePriceOf({ product_id: 'uniqlo-E488817-000-01', price: 990, list_price: 990 }, s), { price: 1990, kind: 'regular' });
});

test('通常価格の記録が今の価格以下なら、そこで止めずに次の出どころを見る', () => {
  const s = sourcesOf({
    regular: { 'uniqlo-E488693-000-00': 2990 },
    rows: [{ product_id: 'uniqlo-E488693-000-00', price: 4990 }, { product_id: 'uniqlo-E488693-000-00', price: 2990 }],
  });
  assert.deepEqual(referencePriceOf({ product_id: 'uniqlo-E488693-000-00', price: 2990, list_price: 2990 }, s), { price: 4990, kind: 'recorded_max' });
});

test('履歴の定価欄から分かる値下げ前の価格は通常価格', () => {
  const s = sourcesOf({ historical: { 'gu-E2-000-00': 1990 } });
  assert.deepEqual(referencePriceOf({ product_id: 'gu-E2-000-00', price: 990 }, s), { price: 1990, kind: 'regular' });
});

test('記録を始めた時点で値下げ中だった商品は、記録の最高値(通常とは呼ばない)', () => {
  const rows = [7990, 6990, 5990, 4990, 3990].map((price) => ({ product_id: 'uniqlo-E487830-000-00', price }));
  const ref = referencePriceOf({ product_id: 'uniqlo-E487830-000-00', price: 3990, list_price: 3990 }, sourcesOf({ rows }));
  assert.deepEqual(ref, { price: 7990, kind: 'recorded_max' });
  assert.equal(referenceLabelOf(ref.kind), '記録の最高');
  assert.equal(referenceLabelOf('regular'), '通常');
});

test('記録の最高値は別の価格グループの記録も含める', () => {
  const s = sourcesOf({ rows: [{ product_id: 'uniqlo-E9-000-00', price: 5990 }, { product_id: 'uniqlo-E9-000-01', price: 3990 }] });
  assert.deepEqual(referencePriceOf({ product_id: 'uniqlo-E9-000-01', price: 3990 }, s), { price: 5990, kind: 'recorded_max' });
});

test('どれも今の価格以下なら null(0%OFF を出さない)', () => {
  const s = sourcesOf({ regular: { 'gu-E3-000-00': 990 }, rows: [{ product_id: 'gu-E3-000-00', price: 990 }] });
  assert.equal(referencePriceOf({ product_id: 'gu-E3-000-00', price: 990, list_price: 990 }, s), null);
});

test('通常価格の記録が記録の最高値より安いときは、記録の最高値を出す(値下げ中の価格を記録していた)', () => {
  const rows = [7990, 6990, 5990, 4990].map((price) => ({ product_id: 'uniqlo-E484513-000-01', price }));
  const s = sourcesOf({ regular: { 'uniqlo-E484513-000-00': 5990 }, rows });
  assert.deepEqual(referencePriceOf({ product_id: 'uniqlo-E484513-000-01', price: 4990 }, s), { price: 7990, kind: 'recorded_max' });
});
