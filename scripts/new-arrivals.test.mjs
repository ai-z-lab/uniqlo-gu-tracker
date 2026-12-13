import test from 'node:test';
import assert from 'node:assert/strict';
import { parseComingSoon, resolveReleaseMonth, releaseRowsFromProduct, mergeReleaseRow, jstDateOf } from './new-arrivals-lib.mjs';

const NOW = '2026-12-13T22:00:00.000Z'; // 12/14(月) 07:00 JST

const flag = (code, name, start, extra = {}) => ({ code, name, effectiveTime: { start, end: start }, ...extra });

test('近日販売予定の「1月中旬」を月と上旬・中旬・下旬に分ける', () => {
  const f = flag('comingSoon', '1月中旬販売予定', 1799600400, {
    nameWording: { flagWithTime: 'text_csoon_mid', substitutions: { month: '1月' } },
  });
  assert.deepEqual(parseComingSoon(f), { month: 1, period: '中旬', label: '1月中旬' });
  assert.deepEqual(parseComingSoon({ code: 'comingSoon', name: '12月下旬販売予定' }), { month: 12, period: '下旬', label: '12月下旬' });
  assert.equal(parseComingSoon({ code: 'comingSoon', name: '近日販売予定' }), null);
  assert.equal(parseComingSoon({ code: 'salesStart', name: '新作' }), null);
});

test('12月に見た「1月」は翌年の1月、「12月」はその年の12月', () => {
  assert.equal(resolveReleaseMonth(1, NOW), '2027-01-01');
  assert.equal(resolveReleaseMonth(12, NOW), '2026-12-01');
  assert.equal(resolveReleaseMonth(4, NOW), '2027-04-01');
});

test('発売時刻は日本時間の日付にする(UNIQLOは月曜02:00、GUは月曜05:00)', () => {
  assert.equal(jstDateOf('2026-12-13T17:00:00.000Z'), '2026-12-14');
  assert.equal(jstDateOf('2026-12-13T20:00:00.000Z'), '2026-12-14');
});

const item = {
  productId: 'E491588-000',
  priceGroup: '00',
  name: 'スムースコットンクルーネックセーター',
  genderName: '男女兼用',
  colors: [
    { displayCode: '01', name: 'OFF WHITE' },
    { displayCode: '53', name: 'GREEN' },
    { displayCode: '34', name: 'BROWN' },
  ],
  sizes: [
    { displayCode: '002', name: 'XS' },
    { displayCode: '003', name: 'S' },
  ],
  images: { main: { '53': { image: 'https://image.uniqlo.com/UQ/ST3/jp/imagesgoods/491588/item/jpgoods_53_491588_3x4.jpg' } } },
};
const l2 = (id, color, size, flags, sales = true) => ({
  l2Id: id,
  communicationCode: `491588-${color}-${size}-000`,
  color: { displayCode: color },
  size: { displayCode: size },
  sales,
  flags: { productFlags: flags },
});
const l2sBody = {
  result: {
    l2s: [
      l2('a1', '01', '002', []),
      l2('a2', '53', '002', [flag('newSKU', '新色・新柄', 1797181200), flag('onlineOnly', 'オンライン商品', 1797181200)]),
      l2('a3', '53', '003', [flag('newSKU', '新色・新柄', 1797181200)]),
      l2('a4', '34', '002', [flag('comingSoon', '1月中旬販売予定', 1799600400, { nameWording: { flagWithTime: 'text_csoon_mid', substitutions: { month: '1月' } } })], false),
    ],
    prices: {
      a2: { guest: { base: { value: 3990 }, promo: null } },
      a3: { guest: { base: { value: 3990 }, promo: null } },
      a4: { guest: { base: { value: 3990 }, promo: null } },
    },
  },
};

test('印の付いた色だけを行にし、前からある色は入れない', () => {
  const rows = releaseRowsFromProduct({ brand: 'uniqlo', item, l2sBody, nowIso: NOW });
  assert.deepEqual(rows.map((r) => r.color_code).sort(), ['34', '53']);
  const green = rows.find((r) => r.color_code === '53');
  assert.equal(green.product_id, 'uniqlo-E491588-000-00');
  assert.equal(green.release_kind, 'new_color');
  assert.equal(green.release_date, '2026-12-14');
  assert.equal(green.first_price, 3990);
  assert.deepEqual(green.sizes, ['XS', 'S']);
  assert.equal(green.color_name, 'GREEN');
  assert.equal(green.online_only, true);
  assert.equal(green.item_code, '491588');
  assert.match(green.image_url, /^https:\/\/image\.uniqlo\.com\//);
});

test('近日販売予定の色は発売日を空のまま、月と上旬・中旬・下旬を別の列に入れる', () => {
  const rows = releaseRowsFromProduct({ brand: 'uniqlo', item, l2sBody, nowIso: NOW });
  const brown = rows.find((r) => r.color_code === '34');
  assert.equal(brown.release_kind, 'coming_soon');
  assert.equal(brown.release_date, null);
  assert.equal(brown.release_at, null);
  assert.equal(brown.release_period_label, '1月中旬');
  assert.equal(brown.release_month, '2027-01-01');
  assert.equal(brown.release_period, '中旬');
  assert.equal(brown.coming_soon_at, '2027-01-10T17:00:00.000Z');
  assert.equal(brown.on_sale, false);
});

test('価格が出ていなければ初値は null(推定しない)', () => {
  const body = { result: { l2s: l2sBody.result.l2s, prices: {} } };
  const rows = releaseRowsFromProduct({ brand: 'uniqlo', item, l2sBody: body, nowIso: NOW });
  assert.ok(rows.every((r) => r.first_price === null && r.first_price_at === null));
});

test('合わせるとき、初めて見た日・初値・発売日は残し、予定の表示は新しいものにする', () => {
  const before = {
    release_kind: 'coming_soon',
    release_at: null,
    release_date: null,
    release_period_label: '1月上旬',
    release_month: '2027-01-01',
    release_period: '上旬',
    coming_soon_first_seen_at: '2026-12-10T00:00:00.000Z',
    first_price: 3990,
    first_price_at: '2026-12-10T00:00:00.000Z',
    first_seen_at: '2026-12-10T00:00:00.000Z',
    category: 'トップス',
  };
  const released = {
    release_kind: 'new',
    release_at: '2027-01-11T17:00:00.000Z',
    release_date: '2027-01-12',
    release_period_label: null,
    release_month: null,
    release_period: null,
    coming_soon_first_seen_at: null,
    first_price: 2990,
    first_price_at: '2027-01-12T00:00:00.000Z',
    first_seen_at: '2027-01-12T00:00:00.000Z',
    category: null,
  };
  const merged = mergeReleaseRow(before, released);
  assert.equal(merged.release_kind, 'new');
  assert.equal(merged.release_date, '2027-01-12');
  assert.equal(merged.release_period_label, '1月上旬');
  assert.equal(merged.first_price, 3990);
  assert.equal(merged.first_seen_at, '2026-12-10T00:00:00.000Z');
  assert.equal(merged.coming_soon_first_seen_at, '2026-12-10T00:00:00.000Z');
  assert.equal(merged.category, 'トップス');

  const back = mergeReleaseRow(merged, { ...before, release_kind: 'coming_soon', first_seen_at: NOW });
  assert.equal(back.release_kind, 'new');
  assert.equal(back.release_date, '2027-01-12');
});
