import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasPromoPrice, isUndiscountedOnPage } from './listing-staleness.mjs';

const price = (base, promo) => ({ guest: { base: { value: base }, promo: promo == null ? null : { value: promo } } });

test('promo 価格の有無(1/3 2:11に一覧は期間限定のまま、商品ページは定価だったミラノリブクルーネックセーター)', () => {
  assert.equal(hasPromoPrice({ result: { prices: { a: price(3990, null), b: price(3990, null) } } }), false);
  assert.equal(hasPromoPrice({ result: { prices: { a: price(3990, null), b: price(2990, 2990) } } }), true);
  assert.equal(hasPromoPrice({ result: { prices: {} } }), false);
});

test('値引きの印も promo 価格も無ければ、一覧に載っていても記録しない', () => {
  assert.equal(isUndiscountedOnPage({ priceFlagCode: null, hasPromo: false }), true);
  // 期間限定・値下げ中(印あり、または promo あり)は記録する
  assert.equal(isUndiscountedOnPage({ priceFlagCode: 'limitedOffer', hasPromo: false }), false);
  assert.equal(isUndiscountedOnPage({ priceFlagCode: null, hasPromo: true }), false);
  assert.equal(isUndiscountedOnPage({ priceFlagCode: 'discount', hasPromo: true }), false);
  // 判定材料が無いときは今までどおり記録する
  assert.equal(isUndiscountedOnPage({ priceFlagCode: null }), false);
  assert.equal(isUndiscountedOnPage(null), false);
});

test('自動点検：終了日も期間限定の印も無い「期間限定」の行を見つける', async () => {
  const { limitedRowsWithoutFlag, buildStaleLimitedNotice } = await import('./listing-staleness.mjs');
  const rows = [
    { product_name: 'ミラノリブクルーネックセーター/ウォッシャブル', event_type: 'limited', price: 3990, price_type: 'markdown', limited_price_end_date: null },
    { product_name: '3Dクルーネックセーター/ウォッシャブル', event_type: 'limited', price: 2990, price_type: 'limited', limited_price_end_date: '2027-01-07' },
    { product_name: 'GU会員', event_type: 'limited', price: 1990, price_type: 'member', limited_price_end_date: null },
    { product_name: '値下げ', event_type: 'markdown', price: 990, price_type: 'markdown', limited_price_end_date: null },
  ];
  const hit = limitedRowsWithoutFlag(rows);
  assert.deepEqual(hit.map((r) => r.product_name), ['ミラノリブクルーネックセーター/ウォッシャブル']);
  assert.match(buildStaleLimitedNotice('2027-01-03', 'uniqlo', hit), /ミラノリブクルーネックセーター\/ウォッシャブル ¥3,990/);
  assert.equal(buildStaleLimitedNotice('2027-01-03', 'uniqlo', []), null);
});
