import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forecastArrivalGaps, buildArrivalNotice, arrivalHeading } from './forecast-arrival.mjs';

// 1/3〜1/7号外(Issue #175)の形。1/3開始の商品と、前から続く商品。
const inbox = {
  from: '2027-01-03',
  until: '2027-01-07',
  items: [
    { name: '3Dクルーネックセーター', price: 2990, gender: 'men', scope: '1/3から', from: '2027-01-03', until: '2027-01-07' },
    { name: 'コンパクトベスト', price: 3990, gender: 'women', from: '2027-01-03', until: '2027-01-07' },
    { name: 'KIDS ドライスウェットシャツ', price: 1290, from: '2027-01-03', until: '2027-01-07' },
    { name: 'ヒートテックソックス', price: 390, until: '2027-01-07' },
    { name: 'パフテックジャケット', price: 4990, gender: 'men', until: '2027-01-03' },
    { name: '次の号の商品', price: 990, from: '2027-01-08', until: '2027-01-14' },
  ],
};
const row = (id, name, gender, price, until, at, type = 'limited') => ({
  brand: 'uniqlo', product_id: id, product_name: name, gender, price, limited_price_end_date: until, event_type: type, scraped_at: at,
});
// 1/3 0:49(切り替え前)の巡回：1/3開始分は通常価格のまま、ほかの期間限定は続いている
const before = [
  row('u-1', '3Dクルーネックセーター', 'men', 3990, null, '2027-01-02T15:55:00Z', 'normal'),
  row('u-2', 'コンパクトベスト', 'women', 5990, null, '2027-01-02T15:55:00Z', 'normal'),
  row('u-3', 'ヒートテックソックス', 'unisex', 390, '2027-01-07', '2027-01-02T15:55:00Z'),
  row('u-4', 'パフテックジャケット', 'men', 4990, '2027-01-03', '2027-01-02T15:55:00Z'),
];

test('切り替え前の巡回では、1/3開始の予想が記録されていない商品として見つかる', () => {
  const gaps = forecastArrivalGaps('uniqlo', inbox, before, { today: '2027-01-03' });
  assert.deepEqual(gaps.map((it) => it.name), ['3Dクルーネックセーター', 'コンパクトベスト', 'KIDS ドライスウェットシャツ']);
});

test('切り替え後の巡回で期間限定が記録されたら、見つからない商品は無くなる', () => {
  const after = [
    ...before,
    row('u-1', '3Dクルーネックセーター', 'men', 2990, '2027-01-07', '2027-01-02T18:20:00Z', 'first_limited'),
    row('u-2', 'コンパクトベスト', 'women', 3990, '2027-01-07', '2027-01-02T18:20:00Z', 'first_limited'),
    row('u-5', 'KIDS ドライスウェットシャツ', 'kids', 1290, '2027-01-07', '2027-01-02T18:20:00Z', 'first_limited'),
  ];
  assert.deepEqual(forecastArrivalGaps('uniqlo', inbox, after, { today: '2027-01-03' }), []);
});

test('開始日前・終了後の商品は見ない。要対応の文に品名と価格が入る', () => {
  assert.deepEqual(forecastArrivalGaps('uniqlo', inbox, before, { today: '2027-01-02' }), []);
  assert.deepEqual(forecastArrivalGaps('uniqlo', inbox, before, { today: '2027-01-15' }), []);
  const gaps = forecastArrivalGaps('uniqlo', inbox, before, { today: '2027-01-03' });
  const text = buildArrivalNotice('2027-01-03', 'uniqlo', gaps);
  assert.ok(text.startsWith(arrivalHeading('2027-01-03', 'uniqlo')));
  assert.match(text, /メンズ 3Dクルーネックセーター 2,990円/);
  assert.match(text, /⑤状態：未対応/);
  assert.equal(buildArrivalNotice('2027-01-03', 'uniqlo', []), null);
});
