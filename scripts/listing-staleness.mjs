// 公式の一覧(検索API)は商品ページ(l2s)より遅れて切り替わる(Issue #175 の続き、2027-01-03)。
// 1/3 2:11の巡回では、1/2で期間限定が終わった9品が、一覧にはまだ「期間限定」で出ていたのに、
// 商品ページはもう定価(値引きの印なし・promo価格なし)だった。それを「期間限定 ¥3,990」として記録し、
// 公開ページに「+¥1,000」(値上げに見える)と出ていた。
// 商品ページに値引きの印も promo 価格も無いなら、その商品はいま値引きされていない。
// 一覧に載っていても、値下げ・期間限定としては記録しない。

// l2s のどれか1つでも promo 価格(guest/member)が付いているか。
export function hasPromoPrice(body) {
  const prices = body?.result?.prices ?? {};
  for (const entry of Object.values(prices)) {
    for (const audience of ['guest', 'member']) {
      const promo = entry?.[audience]?.promo;
      const value = promo && typeof promo === 'object' ? Number(promo.value) : NaN;
      if (Number.isFinite(value) && value > 0) return true;
    }
  }
  return false;
}

// extractViaApi の結果(priceFlagCode・hasPromo)から、いま値引きされていないと言えるか。
export function isUndiscountedOnPage(extracted) {
  if (!extracted) return false;
  return !extracted.priceFlagCode && extracted.hasPromo === false;
}

const LIMITED_EVENTS = new Set(['limited', 'first_limited']);

// 自動点検用：期間限定として記録されたのに、終了日も期間限定の印も無い行(定価を期間限定と取り違えた疑い)。
export function limitedRowsWithoutFlag(rows) {
  return (rows ?? []).filter(
    (r) => LIMITED_EVENTS.has(r.event_type) && !r.limited_price_end_date && r.price_type !== 'limited' && r.price_type !== 'member'
  );
}

export function staleLimitedHeading(date, brand) {
  return `## ${date} / 巡回（自動） → Claude・Muse / 要対応：${brand === 'gu' ? 'GU' : 'UNIQLO'}の期間限定に定価の疑いがある行`;
}

export function buildStaleLimitedNotice(date, brand, rows) {
  if (!rows.length) return null;
  const names = [...new Set(rows.map((r) => `${r.product_name} ¥${Number(r.price).toLocaleString('ja-JP')}`))];
  return [
    staleLimitedHeading(date, brand),
    `- ①変わったところ：なし（自動の点検）。今日の巡回で「期間限定」として記録されたのに、終了日も期間限定の印も無い行が${rows.length}行（${names.length}品）。定価に戻った商品を期間限定と取り違えた疑い（公開ページでは値上げのように見える）。`,
    `- ②内容：${names.slice(0, 15).join('、')}${names.length > 15 ? ' ほか' : ''}`,
    `- ③出典：巡回の記録（Supabase price_events）。2027-01-03 2:11の巡回で9品が同じ形になった件（scripts/listing-staleness.mjs）。`,
    `- ④見てほしい点：Claude＝原因を調べて行を直す。Muse＝公式サイトでこれらが定価に戻っているかを確かめてIssue（to-claude）で返す。`,
    `- ⑤状態：未対応`,
  ].join('\n');
}
