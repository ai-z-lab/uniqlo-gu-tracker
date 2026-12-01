import test from 'node:test';
import assert from 'node:assert/strict';
import {
  categoryFromTags,
  categoryFromBreadcrumbs,
  productCodeOf,
  tagValuesToFetch,
} from './official-category.mjs';

const crumbs = (cls, category, subcategory) => ({
  gender: { name: 'X' },
  class: { name: cls },
  category: { name: category },
  subcategory: { name: subcategory },
});

test('タグ: 複数付いた商品を優先順で1つに決める(UNIQLO)', () => {
  const t = (categories, lineups = []) => categoryFromTags('uniqlo', { categories, lineups });
  assert.equal(t(['outerwear', 'tops']), 'アウター'); // フリースジャケット
  assert.equal(t(['bottoms', 'tops']), 'パンツ'); // スウェットパンツ
  assert.equal(t(['bottoms', 'loungewear-and-homewear']), 'パンツ'); // フリースジョガーパンツ
  assert.equal(t(['innerwear', 'tops']), 'トップス'); // ヒートテックのTシャツ
  assert.equal(t(['accessories', 'tops']), 'その他'); // キャップ
  assert.equal(t(['accessories', 'innerwear']), 'その他'); // ソックス
  assert.equal(t(['tops'], ['casual-shirts']), 'シャツ');
  assert.equal(t(['tops'], ['polo-shirts']), 'トップス');
  assert.equal(t(['outerwear'], ['shirts-and-blouses']), 'アウター'); // シャツジャケット
  assert.equal(t(['skirts-and-dresses'], ['dreses-and-jumpsuits']), 'ワンピース');
  assert.equal(t(['skirts-and-dresses']), 'パンツ'); // スカート
  assert.equal(t(['innerwear', 'loungewear-and-homewear']), 'インナー・ルームウェア');
  assert.equal(t(['newborn']), null); // 年齢のタグだけでは決めない
  assert.equal(t([]), null);
});

test('タグ: GU', () => {
  const t = (categories) => categoryFromTags('gu', { categories });
  assert.equal(t(['outer']), 'アウター・パンツ');
  assert.equal(t(['skirt']), 'アウター・パンツ');
  assert.equal(t(['onepiece']), 'ワンピース');
  assert.equal(t(['tops', 'roomwear']), 'トップス');
  assert.equal(t(['roomwear', 'bottoms']), 'アウター・パンツ');
  assert.equal(t(['underwear']), 'グッズ・その他');
  assert.equal(t(['clean']), null); // きれいめ(服の種類ではない)
});

test('パンくず: 実データの例(UNIQLO)', () => {
  const c = (...a) => categoryFromBreadcrumbs('uniqlo', crumbs(...a));
  assert.equal(c('newborn2', 'bodysuits', 'short sleeve'), 'インナー・ルームウェア'); // ボディスーツ
  assert.equal(c('newborn2', 'one piece outfit', 'longsleeves'), 'ワンピース'); // カバーオール
  assert.equal(c('newborn2', 'childbirth', 'cotton bodysuits'), 'インナー・ルームウェア'); // 出産準備のボディスーツ
  assert.equal(c('newborn2', 'childbirth', 'one piece outfit'), 'ワンピース');
  assert.equal(c('shirts and polo shirts', 'casual shirts', 'efc bloadcloth'), 'シャツ'); // ボタンダウン
  assert.equal(c('shirts and polo shirts', 'polo shirts', 'short sleeve'), 'トップス');
  assert.equal(c('shirts and polo shirts', 'dress shirts', 'regular'), 'シャツ'); // dress でワンピースにしない
  assert.equal(c('outerwear', 'blouson and parkas', 'parka'), 'アウター');
  assert.equal(c('kids', 'tops', 'sweatshirts and hoodies'), 'トップス');
  assert.equal(c('tops', 'sweatshirts and hoodies', 'parka'), 'トップス'); // キッズのエアリズムUVカットパーカ
  // スウェットの段は、スウェットシャツとスウェットパンツが同居している
  assert.equal(
    categoryFromBreadcrumbs('uniqlo', crumbs('tops', 'sweatshirts and hoodies', 'sweat others'), 'ヒートテックボアスウェットパンツ'),
    'パンツ'
  );
  assert.equal(categoryFromBreadcrumbs('uniqlo', crumbs('tops', 'sweatshirts and hoodies', 'bottoms'), 'GIRLS ドライスウェット'), 'パンツ');
  assert.equal(categoryFromBreadcrumbs('uniqlo', crumbs('tops', 'sweatshirts and hoodies', 'sweatshirts'), 'スウェットシャツ'), 'トップス');
  assert.equal(c('special collaboration', 'comptoir des cotonniers', 'jackets'), 'アウター');
  assert.equal(c('heattech', 'socks', 'regular'), 'その他');
  assert.equal(c('heattech', 'tops', 'long sleeve'), 'トップス');
  assert.equal(c('innerwear', 'bratop', 'airism'), 'インナー・ルームウェア');
  assert.equal(c('dresses and skirts', 'skirts', 'long'), 'パンツ');
  assert.equal(c('girls', 'dresses and skirts', 'skorts'), 'パンツ');
  assert.equal(c('loungewear and homeware', 'room pants', 'cotton'), 'パンツ');
  assert.equal(c('loungewear and homeware', 'loungewear', 'pajamas'), 'インナー・ルームウェア');
  assert.equal(c('toddler', 'bottoms', 'leggings'), 'パンツ');
  assert.equal(c('outerwear', 'pufftech', 'jacket'), 'アウター');
  assert.equal(categoryFromBreadcrumbs('uniqlo', null), null);
  assert.equal(categoryFromBreadcrumbs('uniqlo', crumbs('', '', '')), null);
});

test('パンくず: GU', () => {
  const c = (...a) => categoryFromBreadcrumbs('gu', crumbs(...a));
  assert.equal(c('tops', 'cutsewn', 'basic t-shirt'), 'トップス');
  assert.equal(c('knit-and-cardigan', 'cardigan', 'v neck'), 'トップス');
  assert.equal(c('pantsskirt', 'pants', 'wide'), 'アウター・パンツ');
  assert.equal(c('onepiece', 'onepiece', 'long'), 'ワンピース');
  assert.equal(c('underwear', 'bra', 'wireless'), 'グッズ・その他');
  assert.equal(c('shirts and blouses', 'dress shirt', 'long'), 'トップス');
});

test('productCodeOf', () => {
  assert.deepEqual(productCodeOf('uniqlo-E479755-000-01'), { brand: 'uniqlo', code: 'E479755-000', priceGroup: '01' });
  assert.deepEqual(productCodeOf('gu-E359538-000'), { brand: 'gu', code: 'E359538-000', priceGroup: '00' });
  assert.equal(productCodeOf('uniqlo-aHR0cHM6'), null);
});

test('tagValuesToFetch: 年齢やスタイルのタグは引かない', () => {
  const v = tagValuesToFetch('uniqlo');
  assert.ok(v.category.includes('outerwear'));
  assert.ok(!v.category.includes('newborn'));
  assert.ok(v.lineup.includes('casual-shirts'));
});
