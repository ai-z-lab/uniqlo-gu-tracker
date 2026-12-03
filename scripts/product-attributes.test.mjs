import test from 'node:test';
import assert from 'node:assert/strict';
import { parseComposition, compositionTerms, attributesFromDetail, detailRefOf } from './product-attributes.mjs';

test('parseComposition: UNIQLO・GUの表記ゆれを読む', () => {
  assert.deepEqual(parseComposition('100％ 毛'), [{ material: '毛', pct: 100 }]);
  assert.deepEqual(parseComposition('ポリエステル74%・綿24%・ポリウレタン2%'), [
    { material: 'ポリエステル', pct: 74 },
    { material: '綿', pct: 24 },
    { material: 'ポリウレタン', pct: 2 },
  ]);
  assert.deepEqual(parseComposition('本体: 100% 綿/ ポケット布: 100% 綿'), [
    { material: '綿', pct: 100 },
    { material: '綿', pct: 100 },
  ]);
  const mixed = parseComposition('62% アクリル, 30% ポリエステル, 5% 毛, 3% ポリウレタン ( 30% リサイクルポリエステル繊維を使用 )');
  assert.deepEqual(mixed.slice(0, 4).map((x) => x.material), ['アクリル', 'ポリエステル', '毛', 'ポリウレタン']);
});

test('compositionTerms: 100%は「ウール100」「綿100」の形でも入る', () => {
  const t = compositionTerms('100％ 毛');
  assert.ok(t.includes('ウール100') && t.includes('毛100') && t.includes('ウール'));
  const c = compositionTerms('本体: 100% 綿/ ポケット布: 100% 綿');
  assert.ok(c.includes('コットン100') && c.includes('綿100'));
  assert.ok(!compositionTerms('62% アクリル, 5% 毛').includes('ウール100'));
});

test('attributesFromDetail: 素材タグ・パンくず・説明・洗濯可を検索用にまとめる', () => {
  const a = attributesFromDetail({
    composition: '100％ 毛',
    tags: [
      { group: 'material', tagName: 'メリノ' },
      { group: 'sleeve', tagName: '長袖' },
      { group: 'pattern', tagName: 'なし' },
    ],
    breadcrumbs: { class: { locale: 'セーター・カーディガン' }, category: { locale: 'ニット・セーター' }, subcategory: { locale: 'メリノ' } },
    washingInformation: '洗濯機可・ネット使用, ドライクリーニング可',
    shortDescription: '極細メリノウール100%の光沢感。',
    longDescription: '- ベーシックなデザイン。<br>- 着回しやすい。',
    designDetail: '- 透け感：なし<br>- フィット感：普通',
    colors: [{ displayCode: '03', name: 'GRAY' }, { displayCode: '09', name: 'BLACK' }],
  });
  assert.equal(a.composition, '100％ 毛');
  for (const w of ['ウール100', 'メリノ', '長袖', 'ニット・セーター', '洗える', '極細メリノウール']) {
    assert.ok(a.search_text.includes(w), w);
  }
  assert.ok(!a.search_text.includes('<br>'));
  assert.ok(!/(^| )なし( |$)/.test(a.search_text));
  assert.deepEqual(a.colors, [{ code: '03', name: 'GRAY' }, { code: '09', name: 'BLACK' }]);
});

test('detailRefOf: product_id を詳細APIの単位にする', () => {
  assert.deepEqual(detailRefOf('uniqlo-E484249-000-01'), { brand: 'uniqlo', code: 'E484249-000', priceGroup: '01' });
  assert.deepEqual(detailRefOf('gu-E351181-000'), { brand: 'gu', code: 'E351181-000', priceGroup: '00' });
  assert.equal(detailRefOf('bad'), null);
});

test('compositionTerms: ポケット布やリブなど付属の部位は素材に数えない', () => {
  const t = compositionTerms('本体: 86% ポリエステル, 14% ポリウレタン/ ポケット布: 100% 綿');
  assert.ok(!t.includes('綿100') && !t.includes('コットン'));
  assert.ok(t.includes('ポリエステル'));
  const d = compositionTerms('表地: 100% ナイロン/ 中わた: 90% ダウン, 10% フェザー/ 裏地: 100% ポリエステル');
  assert.ok(d.includes('ダウン') && d.includes('ナイロン100') && !d.includes('ポリエステル100'));
});
