import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { forecastItemStartOf, forecastItemVisible, forecastLaterStartOf } from '../docs/forecast-start.mjs';

const at1230 = { name: 'A', price: 1290, until: '2026-12-31' };
const at0101 = { name: 'B', price: 990, until: '2027-01-03', scope: '1/1から。3日間だけの半額以下' };

test('商品の開始日：from、注記の「1/1から」(翌年)、まとまりの開始日の順', () => {
  assert.equal(forecastItemStartOf({ from: '2027-01-02' }, '2026-12-30'), '2027-01-02');
  assert.equal(forecastItemStartOf(at0101, '2026-12-30'), '2027-01-01');
  assert.equal(forecastItemStartOf({ scope: '１/１から', price: 1 }, '2026-12-30'), '2027-01-01');
  assert.equal(forecastItemStartOf(at1230, '2026-12-30'), '2026-12-30');
  assert.equal(forecastItemStartOf({ scope: 'サイズ110〜160cm' }, '2026-12-30'), '2026-12-30');
});

test('12/30の巡回で期間限定が入っても、1/1開始の商品は残る', () => {
  const opts = { setStart: '2026-12-30', setUntil: '2026-12-31', today: '2026-12-30', latestLimitedDay: '2026-12-30' };
  assert.equal(forecastItemVisible(at1230, opts), false);
  assert.equal(forecastItemVisible(at0101, opts), true);
  // 1/1の巡回が入ったら消える
  assert.equal(forecastItemVisible(at0101, { ...opts, today: '2027-01-01', latestLimitedDay: '2027-01-01' }), false);
  // まとまりの until(12/31)を過ぎても、商品の until(1/3)までは巡回前なら残る
  assert.equal(forecastItemVisible(at0101, { ...opts, today: '2027-01-01', latestLimitedDay: '2026-12-31' }), true);
});

test('巡回前(12/29)は両方出る。終了日を過ぎたら出ない', () => {
  const opts = { setStart: '2026-12-30', setUntil: '2026-12-31', today: '2026-12-29', latestLimitedDay: '2026-12-29' };
  assert.equal(forecastItemVisible(at1230, opts), true);
  assert.equal(forecastItemVisible(at0101, opts), true);
  assert.equal(forecastItemVisible(at0101, { ...opts, today: '2027-01-04' }), false);
});

test('まとまりより後に始まる商品だけ開始日の印が付く', () => {
  assert.equal(forecastLaterStartOf(at0101, '2026-12-30'), '2027-01-01');
  assert.equal(forecastLaterStartOf(at1230, '2026-12-30'), null);
});

test('いまの muse-inbox/uniqlo.json：「1/1から」の商品は1/1開始、ほかは12/30開始', () => {
  const inbox = JSON.parse(readFileSync(new URL('../muse-inbox/uniqlo.json', import.meta.url)));
  if (inbox.from !== '2026-12-30') return; // 次のチラシに上書きされたら見ない
  for (const it of inbox.items) {
    const marked = /^\s*1\/1\s*から/.test(String(it.scope ?? '').normalize('NFKC'));
    assert.equal(forecastItemStartOf(it, inbox.from), marked ? '2027-01-01' : '2026-12-30', it.name);
  }
});
