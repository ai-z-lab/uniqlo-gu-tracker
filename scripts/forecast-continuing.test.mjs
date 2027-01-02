import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { continuingCandidatesOf, continuingMatchOf, forecastNameParts } from '../docs/forecast-continuing.mjs';

// 2026-12-27 07:46〜07:57(日本時間)の巡回で、期間限定中かつ12/28以降も続く UNIQLO の商品(Issue #155)。
// [商品名, 性別, 価格, 終了日, ライン名]
const fixture = JSON.parse(readFileSync(new URL('./fixtures/limited-2026-12-27.json', import.meta.url)));
const rows = fixture.map(([name, gender, price, until], i) => ({
  product_id: `P${i}`, brand: 'uniqlo', product_name: name, gender, price, limited_price_end_date: until,
  event_type: 'limited', scraped_at: '2026-12-26T22:47:00Z',
}));
const lines = new Map(fixture.map((r, i) => [`P${i}`, r[4] ? [r[4]] : []]));
const candidates = continuingCandidatesOf(rows, { lastCrawlDay: '2026-12-27', linesOf: (id) => lines.get(id) });
const isContinuing = (it, setUntil = '2026-12-29') => Boolean(continuingMatchOf('uniqlo', it, setUntil, candidates));

test('名前を部分に分ける(KIDS/BABY・コラボ名・「・」「/」)', () => {
  assert.deepEqual(forecastNameParts('KIDS 極暖ヒートテックコットンT・タイツ'), { audience: 'kids', labels: [], parts: ['極暖ヒートテックコットンt', 'タイツ'] });
  assert.deepEqual(forecastNameParts('極暖ヒートテックカシミヤブレンドT (UNIQLO:C)').labels, ['uniqlo:c']);
  assert.deepEqual(forecastNameParts('BABY ヒートテックコットンT(長袖)'), { audience: 'baby', labels: [], parts: ['ヒートテックコットンt'] });
});

test('12/28号外チラシの43品のうち、いま期間限定中でそのまま続く17品を継続品として外す', () => {
  const inbox = JSON.parse(readFileSync(new URL('../muse-inbox/uniqlo.json', import.meta.url)));
  if (inbox.from !== '2026-12-28') return; // チラシが次の号に替わったら、この確認は飛ばす
  const continuing = inbox.items.filter((it) => isContinuing(it, inbox.until)).map((it) => `${it.gender ?? ''}|${it.name}`);
  assert.equal(continuing.length, 17);
  assert.ok(continuing.includes('|ヒートテックT・レギンス/タイツ'));
  assert.ok(continuing.includes('men|フリースセット'));
  assert.ok(continuing.includes('|KIDS フリースセット'));
  assert.equal(inbox.items.length - continuing.length, 26);
});

test('価格・終了日・対象・コラボ名が違えば継続品にしない', () => {
  // 価格が下がる(新しい値引き)
  assert.equal(isContinuing({ name: 'ヒートテックT・レギンス/タイツ', price: 790, until: '2027-01-07' }), false);
  // 終了日が違う(別の回)
  assert.equal(isContinuing({ name: 'ヒートテックT・レギンス/タイツ', price: 990, until: '2027-01-03' }), false);
  // 大人の商品に、キッズの記録を当てない
  assert.equal(isContinuing({ name: 'フリースセット', price: 1990, until: '2026-12-31' }), false);
  assert.equal(isContinuing({ name: 'KIDS フリースセット', price: 1990, until: '2026-12-31' }), true);
  // 性別が違う
  assert.equal(isContinuing({ name: 'ファーリーフリースセット', price: 2990, until: '2026-12-31', gender: 'men' }), false);
  // コラボ名つきは、同じライン名の商品とだけ
  assert.equal(isContinuing({ name: '極暖ヒートテックカシミヤブレンドT (UNIQLO:C)', price: 1990, until: '2026-12-31' }), true);
  assert.equal(isContinuing({ name: '極暖ヒートテックカシミヤブレンドT (JW ANDERSON)', price: 1990, until: '2026-12-31' }), false);
  // コラボ名の無い商品に、ライン名つきの記録を当てない
  assert.equal(isContinuing({ name: 'ラムハイネックリラックスセーター', price: 5990, until: '2026-12-31' }), false);
  // 商品の until が無ければ、まとまりの until で比べる
  assert.equal(isContinuing({ name: 'メリノタートルネックセーター', price: 2990, gender: 'men' }, '2026-12-31'), true);
});

test('最新の巡回日でない記録・期間限定でない記録は候補にしない', () => {
  const old = continuingCandidatesOf(
    [{ product_id: 'A', brand: 'uniqlo', product_name: 'フリースセット', gender: 'men', price: 2990, limited_price_end_date: '2026-12-31', event_type: 'limited', scraped_at: '2026-12-25T22:00:00Z' }],
    { lastCrawlDay: '2026-12-27' },
  );
  assert.equal(old.length, 0);
  const markdown = continuingCandidatesOf(
    [{ product_id: 'B', brand: 'uniqlo', product_name: 'フリースセット', gender: 'men', price: 2990, limited_price_end_date: null, event_type: 'markdown', scraped_at: '2026-12-26T22:00:00Z' }],
    { lastCrawlDay: '2026-12-27' },
  );
  assert.equal(markdown.length, 0);
});

// 2027-01-02 08:47(日本時間)の巡回で期間限定中・1/3まで続く商品(Issue #173)。
// 1/3号外チラシの「リブハイネックT (UNIQLO and PRINCESSE tam.tam)」「KIDS ウルトラストレッチセット」が、継続品なのに予想に出ていた。
test('コラボ名の記号の違い・チラシが省く素材名(エアリズム)でも継続品と見分ける', () => {
  const rows0102 = [
    ['P1', '極暖ヒートテックカシミヤブレンドリブハイネックT', 'women', 1990, 'PRINCESSE tam tam'],
    ['P2', 'エアリズムウルトラストレッチセット', 'kids', 1990, null],
    ['P3', 'サンエックスユニバース エアリズムウルトラストレッチセット', 'kids', 1990, 'サンエックスユニバース（UT）'],
  ].map(([id, name, gender, price]) => ({
    product_id: id, brand: 'uniqlo', product_name: name, gender, price, limited_price_end_date: '2027-01-03',
    event_type: 'limited', scraped_at: '2027-01-01T23:47:00Z',
  }));
  const lines0102 = { P1: ['PRINCESSE tam tam'], P3: ['サンエックスユニバース（UT）'] };
  const c = continuingCandidatesOf(rows0102, { lastCrawlDay: '2027-01-02', linesOf: (id) => lines0102[id] ?? [] });
  const cont = (it) => Boolean(continuingMatchOf('uniqlo', it, '2027-01-07', c));
  assert.equal(cont({ name: '極暖ヒートテックカシミヤブレンド リブハイネックT (UNIQLO and PRINCESSE tam.tam)', price: 1990, gender: 'women', until: '2027-01-03' }), true);
  assert.equal(cont({ name: 'KIDS ウルトラストレッチセット', price: 1990, until: '2027-01-03' }), true);
  // 別のコラボ名・大人向け・別の終了日には当てない
  assert.equal(cont({ name: '極暖ヒートテックカシミヤブレンド リブハイネックT (JW ANDERSON)', price: 1990, gender: 'women', until: '2027-01-03' }), false);
  assert.equal(cont({ name: 'ウルトラストレッチセット', price: 1990, until: '2027-01-03' }), false);
  assert.equal(cont({ name: 'KIDS ウルトラストレッチセット', price: 1990, until: '2027-01-07' }), false);
  // 素材名の無いチラシ名を、別の素材の商品に当てない
  assert.equal(cont({ name: 'KIDS ヒートテックT・タイツ', price: 1990, until: '2027-01-03' }), false);
});

test('1/3号外：チラシが素材名・型名を省いた名前でも、切り替え後の期間限定に当たる(Issue #175)', () => {
  const rows = [
    ['パフテックコンパクトベスト', 'men', 3990, '2027-01-07'],
    ['パフテックコンパクトベスト', 'women', 3990, '2027-01-07'],
    ['EZYワイドストレートジーンズ', 'women', 3990, '2027-01-07'],
    ['EZYジーンズ', 'men', 3990, '2027-01-07'],
  ].map(([name, gender, price, until], i) => ({
    product_id: `Q${i}`, brand: 'uniqlo', product_name: name, gender, price, limited_price_end_date: until,
    event_type: 'limited', scraped_at: '2027-01-02T17:45:00Z',
  }));
  const cands = continuingCandidatesOf(rows, { lastCrawlDay: '2027-01-03', linesOf: () => [] });
  const hit = (it) => Boolean(continuingMatchOf('uniqlo', it, '2027-01-07', cands));
  assert.ok(hit({ name: 'コンパクトベスト', gender: 'women', price: 3990 }));
  assert.ok(hit({ name: 'コンパクトベスト', gender: 'men', price: 3990 }));
  assert.ok(hit({ name: 'EZYジーンズ', gender: 'women', price: 3990 }));
  assert.ok(hit({ name: 'EZYジーンズ', gender: 'men', price: 3990 }));
  // 価格や種類が違えば当たらない
  assert.ok(!hit({ name: 'コンパクトベスト', gender: 'women', price: 2990 }));
  assert.ok(!hit({ name: 'EZYワイドパンツ', gender: 'women', price: 3990 }));
});
