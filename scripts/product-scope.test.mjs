import test from 'node:test';
import assert from 'node:assert/strict';
import { computeScope, describeScope, hasPartialScopeFlag } from './product-scope.mjs';

const sku = (color, size, flagged = false) => ({
  color: { displayCode: color },
  size: { displayCode: size },
  flags: { priceFlags: flagged ? [{ code: 'discount' }, { code: 'colorSizeLimitedPrice' }] : [{ code: 'discount' }] },
});
const grid = (colors, sizes, flagged) => colors.flatMap((c) => sizes.map((s) => sku(c, s, flagged)));
const regularGrid = (colors, sizes) => colors.flatMap((c) => sizes.map((s) => ({ color: { displayCode: c }, size: { displayCode: s }, flags: { priceFlags: [] } })));

test('フラグが無ければ全色全サイズ(全体が取れていなくても判定できる)', () => {
  const group = grid(['01', '02'], ['003', '004'], false);
  assert.deepEqual(computeScope({ groupL2s: group, allL2s: null }), { kind: 'all', detail: null });
});

test('メリノVネック型: 5色中の2色だけが対象 → color', () => {
  const group = grid(['35', '55'], ['002', '003', '004'], true);
  const all = [...group, ...regularGrid(['03', '05', '09', '39', '69'], ['002', '003', '004'])];
  const item = { colors: [{ displayCode: '35', name: 'NAVY' }, { displayCode: '55', name: 'GREEN' }], sizes: [{ displayCode: '002', name: 'XS' }] };
  const scope = computeScope({ groupL2s: group, allL2s: all, item });
  assert.equal(scope.kind, 'color');
  assert.deepEqual(scope.detail.colors, [{ code: '35', name: 'NAVY' }, { code: '55', name: 'GREEN' }]);
  assert.equal(scope.detail.total_colors, 7);
  assert.equal(describeScope(scope.kind, scope.detail), '一部の色のみ(2/7色)');
});

test('ポロセーター型: S〜XL以外のサイズだけが対象 → size', () => {
  const colors = ['08', '10'];
  const group = grid(colors, ['002', '007', '008', '009'], true);
  const all = [...group, ...regularGrid(colors, ['003', '004', '005', '006'])];
  const item = { sizes: [{ displayCode: '002', name: 'XS' }, { displayCode: '007', name: 'XXL' }, { displayCode: '008', name: '3XL' }, { displayCode: '009', name: '4XL' }] };
  const scope = computeScope({ groupL2s: group, allL2s: all, item });
  assert.equal(scope.kind, 'size');
  assert.equal(describeScope(scope.kind, scope.detail), '一部のサイズのみ(XS・XXL・3XL・4XL)');
});

test('色もサイズも一部 → color_size', () => {
  const group = grid(['01'], ['002'], true);
  const all = [...group, ...regularGrid(['01', '02'], ['002', '003'])].filter((l2, i, a) => a.findIndex((x) => x.color.displayCode === l2.color.displayCode && x.size.displayCode === l2.size.displayCode) === i);
  assert.equal(computeScope({ groupL2s: group, allL2s: all }).kind, 'color_size');
});

test('一部対象フラグがあるのに、比べる全体が無いときは推測せず null', () => {
  assert.equal(computeScope({ groupL2s: grid(['01'], ['002'], true), allL2s: null }), null);
});

test('フラグがあっても実際は全SKUが対象なら all', () => {
  const group = grid(['01', '02'], ['002', '003'], true);
  assert.deepEqual(computeScope({ groupL2s: group, allL2s: group }), { kind: 'all', detail: null });
});

test('一覧APIの項目側にフラグがあっても検出する', () => {
  const item = { representative: { flags: { priceFlags: [{ code: 'colorSizeLimitedPrice' }] } } };
  assert.equal(hasPartialScopeFlag([], item), true);
  assert.equal(hasPartialScopeFlag([], {}), false);
});

test('色ごとに対象サイズが違う(各色は全サイズを持たない)なら color ではなく color_size', () => {
  // 対象: 色01 は 002・003、色02 は 004・005。サイズ全種(002〜005)は揃うが、色ごとには欠けている。
  const mk = (c, s) => sku(c, s, true);
  const group = [mk('01', '002'), mk('01', '003'), mk('02', '004'), mk('02', '005')];
  const all = [...group, ...regularGrid(['01', '02', '03'], ['002', '003', '004', '005'])];
  assert.equal(computeScope({ groupL2s: group, allL2s: all }).kind, 'color_size');
});

test('サイズ軸も同様: 選ばれたサイズが全色を持たないなら color_size', () => {
  const mk = (c, s) => sku(c, s, true);
  const group = [mk('01', '002'), mk('02', '002'), mk('01', '003')];
  const all = [...group, ...regularGrid(['01', '02'], ['002', '003', '004'])];
  assert.equal(computeScope({ groupL2s: group, allL2s: all }).kind, 'color_size');
});
