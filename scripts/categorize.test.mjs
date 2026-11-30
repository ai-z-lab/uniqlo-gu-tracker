import test from 'node:test';
import assert from 'node:assert/strict';
import { categorizeProduct } from './categorize.mjs';

test('ボタンダウンのシャツは、ダウンに引っ張られずシャツ', () => {
  for (const name of [
    'ブロードシャツ/ボタンダウン',
    'ブロードシャツ/チェック/ボタンダウン',
    'スーパーノンアイロンスリムシャツ/ボタンダウン',
    'ファインクロスオックスフォードスリムシャツ/ボタンダウン/ポケット無',
    'ドライノンアイロンジャージーシャツ/ボタンダウン/ストライプ',
  ]) {
    assert.equal(categorizeProduct('uniqlo', name), 'シャツ', name);
  }
});

test('本物のダウンやシャツジャケットはアウターのまま', () => {
  assert.equal(categorizeProduct('uniqlo', 'ウルトラライトダウンジャケット'), 'アウター');
  assert.equal(categorizeProduct('uniqlo', 'コットンリネンシャツジャケット'), 'アウター');
  assert.equal(categorizeProduct('uniqlo', 'ハイブリッドダウンパーカ'), 'アウター');
});

test('フリースジョガーパンツはパンツ。フリースのジャケット・ベストはアウター', () => {
  assert.equal(categorizeProduct('uniqlo', 'フリースジョガーパンツ'), 'パンツ');
  assert.equal(categorizeProduct('uniqlo', 'フリースジョガーパンツ(丈長め)'), 'パンツ');
  assert.equal(categorizeProduct('uniqlo', 'フリースフルジップジャケット'), 'アウター');
  assert.equal(categorizeProduct('uniqlo', 'フリースベスト'), 'アウター');
});

test('これまでの分類は変わらない', () => {
  assert.equal(categorizeProduct('uniqlo', 'ワッフルヘンリーネックTシャツ'), 'トップス');
  assert.equal(categorizeProduct('uniqlo', 'リブニットワンピース'), 'ワンピース');
  assert.equal(categorizeProduct('gu', 'ウォームパデッドパーカ'), 'トップス');
  assert.equal(categorizeProduct('uniqlo', ''), 'その他');
});
