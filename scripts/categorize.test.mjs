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

test('GU: アウターとパンツを分ける(Issue #133)', () => {
  assert.equal(categorizeProduct('gu', 'コージーメルトンバルマカーンコート'), 'アウター');
  assert.equal(categorizeProduct('gu', 'ウォームパデッドステッチレスコート'), 'アウター');
  assert.equal(categorizeProduct('gu', 'フェイクレザーカバーオールジャケット'), 'アウター');
  assert.equal(categorizeProduct('gu', 'バレルレッグジーンズ'), 'パンツ');
  assert.equal(categorizeProduct('gu', 'ボックスプリーツスカート MN'), 'パンツ');
  assert.equal(categorizeProduct('gu', 'GIRLSプリーツラップミニスコート'), 'パンツ');
  assert.equal(categorizeProduct('gu', 'ティアードスコートOS'), 'パンツ');
  assert.equal(categorizeProduct('gu', 'ウォッシャブルテーパードトラウザー(丈長め)'), 'パンツ');
  assert.equal(categorizeProduct('gu', 'ウォームフリースワイドパンツ ENGINEERED GARMENTS'), 'パンツ');
  assert.equal(categorizeProduct('gu', 'フリースジャケット(バイカラー) by rokh'), 'アウター');
});
