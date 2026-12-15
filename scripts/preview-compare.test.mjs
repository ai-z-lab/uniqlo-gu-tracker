import test from 'node:test';
import assert from 'node:assert/strict';
import { previewComparisonOf, previewComparisonLines } from '../docs/preview-compare.mjs';

// JST 9時 = UTC 0時
const row = (day, price, event_type, extra = {}) => ({ scraped_at: `${day}T00:00:00Z`, price, event_type, ...extra });

test('前回の期間限定と、いまの値下げを拾う(パフィータッチVネックの形)', () => {
  const history = [
    row('2026-10-16', 2490, 'first_limited', { limited_price_end_date: '2026-10-22' }),
    row('2026-11-20', 1990, 'limited', { limited_price_end_date: '2026-11-26' }),
    row('2026-11-26', 1990, 'limited', { limited_price_end_date: '2026-11-26' }),
    row('2026-12-08', 1990, 'first_markdown'),
    row('2026-12-16', 1990, 'markdown'),
  ];
  const c = previewComparisonOf(history, { start: '2026-12-18', lastCrawlDay: '2026-12-16' });
  assert.deepEqual(c.previousLimited, { price: 1990, from: '2026-11-20', until: '2026-11-26' });
  assert.deepEqual(c.currentMarkdown, { price: 1990, scope: null });
  const lines = previewComparisonLines(1990, c).map((l) => l.text);
  assert.deepEqual(lines, ['前回の期間限定 ¥1,990(11/20〜11/26)・今回と同じ価格', 'いま値下げで ¥1,990・今回と同じ価格']);
});

test('始まる日以降の期間限定は「前回」に入れない', () => {
  const history = [
    row('2026-11-06', 3990, 'limited', { limited_price_end_date: '2026-11-12' }),
    row('2026-12-18', 4990, 'limited', { limited_price_end_date: '2026-12-24' }),
  ];
  const c = previewComparisonOf(history, { start: '2026-12-18', lastCrawlDay: '2026-12-18' });
  assert.equal(c.previousLimited.price, 3990);
  assert.equal(previewComparisonLines(4990, c)[0].text, '前回の期間限定 ¥3,990(11/6〜11/12)・今回は¥1,000高い');
});

test('最新の巡回で見えない値下げや、今回より高い値下げは出さない', () => {
  const history = [row('2026-12-10', 2990, 'markdown'), row('2026-12-16', 3490, 'markdown', { scope_kind: 'color' })];
  const c = previewComparisonOf(history, { start: '2026-12-18', lastCrawlDay: '2026-12-16' });
  assert.deepEqual(c.currentMarkdown, { price: 3490, scope: 'color' });
  assert.deepEqual(previewComparisonLines(2990, c), []);
});

test('一部の色だけの値下げはそう書く', () => {
  const c = { previousLimited: null, currentMarkdown: { price: 2990, scope: 'color' } };
  assert.equal(previewComparisonLines(2990, c)[0].text, 'いま一部の色が値下げで ¥2,990・今回と同じ価格');
  const sized = previewComparisonOf([row('2026-12-16', 2990, 'markdown', { scope_kind: 'size' })], { lastCrawlDay: '2026-12-16' });
  assert.equal(previewComparisonLines(2990, sized)[0].text, 'いま一部のサイズが値下げで ¥2,990・今回と同じ価格');
});

test('記録が無ければ何も出さない', () => {
  assert.deepEqual(previewComparisonLines(1990, previewComparisonOf([], { start: '2026-12-18', lastCrawlDay: '2026-12-16' })), []);
});

test('在庫なしの値下げは「いま」に入れない', () => {
  const history = [
    row('2026-12-16', 1490, 'markdown', { stock_status: 'stock_out' }),
    row('2026-12-16', 1990, 'markdown', { stock_status: 'in_stock' }),
  ];
  const c = previewComparisonOf(history, { lastCrawlDay: '2026-12-16' });
  assert.equal(c.currentMarkdown.price, 1990);
  assert.equal(previewComparisonOf([history[0]], { lastCrawlDay: '2026-12-16' }).currentMarkdown, null);
});
