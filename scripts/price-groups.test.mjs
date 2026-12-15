import test from 'node:test';
import assert from 'node:assert/strict';
import {
  baseProductId,
  markdownSiblingPrefix,
  limitedSiblingPrefix,
  isFirstSeenForProduct,
  firstRowsToRelabel,
} from '../docs/price-groups.mjs';
import { stageLabel } from './muse-export.mjs';

const at = (day, h = 0) => `2026-${day}T${String(h).padStart(2, '0')}:00:00Z`;
const row = (product_id, day, price, event_type, extra = {}) => ({ product_id, scraped_at: at(day), price, event_type, ...extra });

test('baseProductId は末尾の価格グループだけ外す', () => {
  assert.equal(baseProductId('uniqlo-E486818-000-01'), 'uniqlo-E486818-000');
  assert.equal(baseProductId('uniqlo-E486818-000-00'), 'uniqlo-E486818-000');
  assert.equal(baseProductId('gu-E359538-000'), 'gu-E359538-000');
});

// Issue #132: ウールブレンドショートコート。/00 が 10/29 から ¥7,990、12/15 に /01 が ¥6,990 で現れた。
const coat00 = [row('u-1-000-00', '10-29', 7990, 'first_markdown'), row('u-1-000-00', '12-15', 7990, 'markdown')];
const coat01 = [row('u-1-000-01', '12-15', 6990, 'first_markdown')];

test('新しく現れたグループの前に、別グループの値下げを段階として足す', () => {
  const prefix = markdownSiblingPrefix(coat01, [coat00]);
  assert.deepEqual(prefix.map((r) => [r.price, r.event_type]), [[7990, 'markdown']]);
  assert.equal(stageLabel(coat01, [coat00]), '2段階目');
  // 先にあった /00 は、後から現れた /01 の影響を受けない。
  assert.equal(stageLabel(coat00, [coat01]), '1段階目');
});

test('別グループがもっと安くなっていても、このグループより安い価格は道筋に入れない', () => {
  // パデッドショートジャケット: /01 が 11/10 ¥6,990 → 12/1 ¥5,990、12/15 に /00 が ¥6,990 で現れた。
  const j01 = [row('u-2-000-01', '11-10', 6990, 'first_markdown'), row('u-2-000-01', '12-01', 5990, 'markdown')];
  const j00 = [row('u-2-000-00', '12-15', 6990, 'first_markdown')];
  const prefix = markdownSiblingPrefix(j00, [j01]);
  assert.deepEqual(prefix.map((r) => [r.price, r.scraped_at]), [[6990, at('11-10')]]);
  assert.equal(stageLabel(j00, [j01]), '1段階目');
});

test('別グループが同時に違う価格で並んでも、上下を段階に数えない', () => {
  const a = [row('u-3-000-00', '11-01', 3990, 'first_markdown'), row('u-3-000-00', '11-03', 3990, 'markdown')];
  const b = [row('u-3-000-01', '11-02', 2990, 'first_markdown'), row('u-3-000-01', '11-04', 2990, 'markdown')];
  const c = [row('u-3-000-02', '12-01', 1990, 'first_markdown')];
  assert.deepEqual(markdownSiblingPrefix(c, [a, b]).map((r) => r.price), [3990, 2990]);
  assert.equal(stageLabel(c, [a, b]), '3段階目');
});

test('同じ日に現れたグループどうしは前に足さない(新商品の初値下げのまま)', () => {
  const a = [row('u-4-000-00', '12-15', 2990, 'first_markdown')];
  const b = [row('u-4-000-01', '12-15', 1990, 'first_markdown')];
  assert.deepEqual(markdownSiblingPrefix(b, [a]), []);
  assert.equal(stageLabel(b, [a]), '1段階目');
});

test('期間限定は別グループの周期を終了日ごとに1回として足す', () => {
  const a = [
    row('g-5-000-00', '11-06', 1990, 'first_limited', { limited_price_end_date: '2026-11-12' }),
    row('g-5-000-00', '11-07', 1990, 'limited', { limited_price_end_date: '2026-11-12' }),
  ];
  const b = [row('g-5-000-01', '11-06', 1990, 'first_limited', { limited_price_end_date: '2026-11-12' })];
  const c = [row('g-5-000-02', '12-04', 1490, 'first_limited', { limited_price_end_date: '2026-12-10' })];
  assert.equal(limitedSiblingPrefix(c, [a, b]).length, 1);
  assert.equal(stageLabel(c, [a, b]), '期間限定2回目');
});

test('値下げの記録しかない別グループは、期間限定の回数に足さない', () => {
  const md = [row('g-6-000-00', '11-01', 1990, 'first_markdown')];
  const lim = [row('g-6-000-01', '12-04', 1490, 'first_limited', { limited_price_end_date: '2026-12-10' })];
  assert.deepEqual(limitedSiblingPrefix(lim, [md]), []);
  assert.equal(stageLabel(lim, [md]), '期間限定1回目');
});

test('巡回の判定: 別グループに同じ種類の記録があれば first_* にしない', () => {
  assert.equal(isFirstSeenForProduct({ isNewGroup: true, listingType: 'sale', siblingFamilies: new Set(['markdown']) }), false);
  assert.equal(isFirstSeenForProduct({ isNewGroup: true, listingType: 'limited', siblingFamilies: new Set(['markdown']) }), true);
  assert.equal(isFirstSeenForProduct({ isNewGroup: true, listingType: 'sale', siblingFamilies: null }), true);
  assert.equal(isFirstSeenForProduct({ isNewGroup: false, listingType: 'sale', siblingFamilies: null }), false);
});

test('過去の行の付け直し: 前日までに別グループがあれば markdown / limited に', () => {
  const rows = [
    { id: 1, ...coat00[0] },
    { id: 2, ...coat00[1] },
    { id: 3, ...coat01[0] },
    { id: 4, ...row('u-4-000-00', '12-15', 2990, 'first_markdown') },
    { id: 5, ...row('u-4-000-01', '12-15', 1990, 'first_markdown') },
    { id: 6, ...row('g-6-000-00', '11-01', 1990, 'first_markdown') },
    { id: 7, ...row('g-6-000-01', '12-04', 1490, 'first_limited') },
  ];
  assert.deepEqual(firstRowsToRelabel(rows), [{ id: 3, product_id: 'u-1-000-01', from: 'first_markdown', to: 'markdown' }]);
});

test('別グループに値上げがあれば、そこで数え直した後の値下げだけを足す(Codexの指摘)', () => {
  const sib = [
    row('u-7-000-00', '09-01', 3990, 'first_markdown'),
    row('u-7-000-00', '09-10', 2990, 'markdown'),
    row('u-7-000-00', '10-01', 4990, 'price_up'),
    row('u-7-000-00', '10-10', 3990, 'markdown'),
  ];
  const own = [row('u-7-000-01', '12-15', 1990, 'first_markdown')];
  const prefix = markdownSiblingPrefix(own, [sib]);
  assert.deepEqual(prefix.map((r) => r.price), [3990]);
  assert.equal(stageLabel(own, [sib]), '2段階目');
});

test('終了日の無い期間限定は、同じ価格に戻っても別の周期として数える(Codexの指摘)', () => {
  const sib = [
    row('u-8-000-00', '11-01', 1990, 'first_limited'),
    row('u-8-000-00', '11-08', 1490, 'limited'),
    row('u-8-000-00', '11-15', 1990, 'limited'),
  ];
  const own = [row('u-8-000-01', '12-15', 990, 'first_limited')];
  assert.equal(limitedSiblingPrefix(own, [sib]).length, 3);
  assert.equal(stageLabel(own, [sib]), '期間限定4回目');
});

test('自分のグループが値上げから始まるときは、別グループの段を足さない(Codexの指摘)', () => {
  const sib = [row('u-9-000-00', '10-01', 5990, 'first_markdown')];
  const own = [row('u-9-000-01', '11-01', 4990, 'price_up'), row('u-9-000-01', '11-08', 3990, 'markdown')];
  assert.deepEqual(markdownSiblingPrefix(own, [sib]), []);
  assert.equal(stageLabel(own, [sib]), '1段階目');
});

test('別グループの値下げ一覧のまま価格が上がった点も、段階に数えない(Codexの指摘)', () => {
  const sib = [
    row('u-10-000-00', '09-01', 3990, 'first_markdown'),
    row('u-10-000-00', '09-10', 2990, 'markdown'),
    row('u-10-000-00', '10-01', 4990, 'markdown'),
    row('u-10-000-00', '10-10', 3990, 'markdown'),
  ];
  const own = [row('u-10-000-01', '12-15', 1990, 'first_markdown')];
  assert.deepEqual(markdownSiblingPrefix(own, [sib]).map((r) => r.price), [3990]);
  assert.equal(stageLabel(own, [sib]), '2段階目');
});

test('別グループで上がった後の同じ価格の再記録は、段階に数えない(Codexの指摘)', () => {
  for (const upType of ['price_up', 'markdown']) {
    const sib = [
      row('u-11-000-00', '09-01', 3990, 'first_markdown'),
      row('u-11-000-00', '09-10', 2990, 'markdown'),
      row('u-11-000-00', '10-01', 4990, upType),
      row('u-11-000-00', '10-02', 4990, 'markdown'),
      row('u-11-000-00', '10-10', 3990, 'markdown'),
    ];
    const own = [row('u-11-000-01', '12-15', 1990, 'first_markdown')];
    assert.deepEqual(markdownSiblingPrefix(own, [sib]).map((r) => r.price), [3990]);
    assert.equal(stageLabel(own, [sib]), '2段階目');
  }
});
