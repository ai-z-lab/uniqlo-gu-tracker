import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { forecastItemStartOf, forecastItemStarted, forecastItemVisible, forecastLaterStartOf } from '../docs/forecast-start.mjs';

const at1230 = { name: 'A', price: 1290, until: '2026-12-31' };
const at0101 = { name: 'B', price: 990, until: '2027-01-03', scope: '1/1から。3日間だけの半額以下' };

test('商品の開始日：from、注記の「1/1から」(翌年)、まとまりの開始日の順', () => {
  assert.equal(forecastItemStartOf({ from: '2027-01-02' }, '2026-12-30'), '2027-01-02');
  assert.equal(forecastItemStartOf(at0101, '2026-12-30'), '2027-01-01');
  assert.equal(forecastItemStartOf({ scope: '１/１から', price: 1 }, '2026-12-30'), '2027-01-01');
  assert.equal(forecastItemStartOf(at1230, '2026-12-30'), '2026-12-30');
  assert.equal(forecastItemStartOf({ scope: 'サイズ110〜160cm' }, '2026-12-30'), '2026-12-30');
});

test('開始日を迎え、その商品の期間限定が記録されたら消える。ほかの商品の記録では消えない(Issue #160・#175)', () => {
  const recorded = new Set(['A']);
  const arrived = (it) => recorded.has(it.name);
  const opts = { setStart: '2026-12-30', setUntil: '2026-12-31', today: '2026-12-30', arrived };
  assert.equal(forecastItemVisible(at1230, opts), false);
  // 1/1開始の商品は、12/30に同じ名前の記録があっても開始日前なので残る
  assert.equal(forecastItemVisible(at0101, { ...opts, arrived: () => true }), true);
  // 1/1になっても、その商品の期間限定が記録されるまでは残る(切り替え前の0時台の巡回で消さない。Issue #175)
  assert.equal(forecastItemVisible(at0101, { ...opts, today: '2027-01-01' }), true);
  // 記録されたら消える
  recorded.add('B');
  assert.equal(forecastItemVisible(at0101, { ...opts, today: '2027-01-01' }), false);
});

test('巡回前(12/29)は両方出る。終了日を過ぎたら出ない', () => {
  const opts = { setStart: '2026-12-30', setUntil: '2026-12-31', today: '2026-12-29', arrived: () => true };
  assert.equal(forecastItemVisible(at1230, opts), true);
  assert.equal(forecastItemVisible(at0101, opts), true);
  assert.equal(forecastItemVisible(at0101, { ...opts, today: '2027-01-04', arrived: () => false }), false);
});

test('開始日を迎えたか(切り替え待ちの印)', () => {
  assert.equal(forecastItemStarted(at0101, { setStart: '2026-12-30', today: '2026-12-31' }), false);
  assert.equal(forecastItemStarted(at0101, { setStart: '2026-12-30', today: '2027-01-01' }), true);
  assert.equal(forecastItemStarted(at1230, { setStart: '2026-12-30', today: '2026-12-30' }), true);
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
