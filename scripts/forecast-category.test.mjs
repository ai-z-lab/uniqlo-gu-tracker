// 期間限定予想(チラシ・先行公開)の商品が、カテゴリの絞り込みで「その他」に落ちていないかの点検(Issue #167)。
// Museが置いた muse-inbox/*.json と docs/preview.json の全商品を、公開ページと同じ規則で分類する。
// 小物(帽子・手袋・マフラー)以外で「その他」になる商品があれば失敗する。新しいチラシが入るたびに走る(.github/workflows/check.yml)。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { categorizeProduct, previewCategoryFor, isGoodsName, FALLBACK_CATEGORY } from './categorize.mjs';

const root = new URL('../', import.meta.url);
function itemsOf(file) {
  const data = JSON.parse(readFileSync(new URL(file, root), 'utf8'));
  const sets = [data, ...(data.extra ?? [])];
  return sets.flatMap((set) => (set.items ?? []).map((it) => ({ brand: set.brand ?? data.brand, name: it.name })));
}
const files = [
  'docs/preview.json',
  ...readdirSync(new URL('muse-inbox/', root)).filter((f) => /^(uniqlo|gu)\.json$/.test(f)).map((f) => `muse-inbox/${f}`),
];

test('チラシ・先行公開の商品は、小物以外「その他」に落ちない', () => {
  const bad = [];
  for (const file of files) {
    for (const it of itemsOf(file)) {
      if (!it.brand || !it.name) continue;
      const category = categorizeProduct(it.brand, it.name);
      if (category === FALLBACK_CATEGORY[it.brand] && !isGoodsName(it.name)) bad.push(`${file}: ${it.name} → ${category}`);
    }
  }
  assert.deepEqual(bad, [], `分類の規則(docs/category-rules.mjs)に無い商品があります:\n${bad.join('\n')}`);
});

test('#167 のセット・小物・フリースT・スウェットシャツ', () => {
  const c = (name) => categorizeProduct('uniqlo', name);
  assert.equal(c('ウルトラストレッチセット'), 'インナー・ルームウェア');
  assert.equal(c('KIDS ウルトラストレッチセット'), 'インナー・ルームウェア');
  assert.equal(c('フリースセット'), 'インナー・ルームウェア');
  assert.equal(c('ファーリーフリースセット'), 'インナー・ルームウェア');
  assert.equal(c('ウルトラストレッチスウェットセット'), 'インナー・ルームウェア');
  assert.equal(c('ウールブレンドセットアップジャケット'), 'アウター');
  assert.equal(c('ヒートテックビーニー'), 'その他');
  assert.equal(c('ヒートテックマフラー'), 'その他');
  assert.equal(c('ヒートテックライニンググローブ'), 'その他');
  assert.equal(c('キャップスリーブT'), 'トップス');
  assert.equal(c('ソフトニットフリースクルーネックT'), 'トップス');
  assert.equal(c('フリースフルジップジャケット'), 'アウター');
  assert.equal(c('スウェットシャツ'), 'トップス');
  assert.equal(c('パフテックパーカ'), 'アウター');
  assert.equal(c('KIDS パフテックウォッシャブルパーカ'), 'アウター');
  assert.equal(c('極暖ヒートテックカシミヤブレンドT (UNIQLO:C)'), 'インナー・ルームウェア');
  assert.equal(c('ヒートテックウォームイージーパンツ'), 'パンツ');
});

test('巡回データに同じ商品があれば、その分類を使う(「その他」は他が無いときだけ)', () => {
  assert.equal(previewCategoryFor('uniqlo', 'ウルトラストレッチセット', ['インナー・ルームウェア']), 'インナー・ルームウェア');
  assert.equal(previewCategoryFor('uniqlo', 'ウルトラストレッチアクティブT', ['その他', 'その他', 'トップス']), 'トップス');
  assert.equal(previewCategoryFor('uniqlo', 'ヒートテックソックス', ['その他']), 'その他');
  assert.equal(previewCategoryFor('uniqlo', 'フリースセット', []), 'インナー・ルームウェア');
  assert.equal(previewCategoryFor('uniqlo', 'フリースセット', [null]), 'インナー・ルームウェア');
});
