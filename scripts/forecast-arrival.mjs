// 期間限定予想(Museのチラシ muse-inbox/*.json)の商品が、開始日の巡回で本物の期間限定として記録されたかを確かめる(Issue #175)。
// 1/3開始の号外13品が、予想からは消えたのに期間限定のどこにも出なかった(取りこぼし)。同じことを毎回の巡回で自動で見つけ、
// 開始日を迎えたのに記録されていない商品があれば、shared/notes.md に Claude・Muse 宛ての要対応を書く(muse-notify.mjs から呼ぶ)。
// 見分け方は公開ページと同じ(docs/forecast-continuing.mjs：同じ商品・同じ価格・同じ終了日)。公開ページの予想はこれで消えるので、
// ここで見つからない商品は、公開ページでは「公式サイトの切り替え待ち」として予想に残り続ける。
import { continuingCandidatesOf, continuingMatchOf } from '../docs/forecast-continuing.mjs';
import { forecastItemStartOf } from '../docs/forecast-start.mjs';

const BRAND_LABEL = { uniqlo: 'UNIQLO', gu: 'GU' };

// 開始日を迎え(start <= today <= until)、今日の巡回の期間限定に見つからない商品。
// inbox: muse-inbox の中身。rows: その日の巡回の期間限定の行(price_events)。linesOf: 品番→ライン名の配列。
export function forecastArrivalGaps(brand, inbox, rows, { today, linesOf } = {}) {
  if (!inbox || !Array.isArray(inbox.items) || !today) return [];
  const setStart = inbox.from ?? null;
  const candidates = continuingCandidatesOf(rows.filter((r) => r.brand === brand), { lastCrawlDay: today, linesOf });
  return inbox.items.filter((it) => {
    if (!it?.name || !Number.isFinite(Number(it.price))) return false;
    const start = forecastItemStartOf(it, setStart);
    const until = it.until || inbox.until;
    if (!start || start > today || (until && today > until)) return false;
    return !continuingMatchOf(brand, it, inbox.until, candidates);
  });
}

export function arrivalHeading(date, brand) {
  return `## ${date} / 巡回（自動） → Claude・Muse / 要対応：${BRAND_LABEL[brand] ?? brand}の期間限定予想が期間限定に移っていない`;
}

export function buildArrivalNotice(date, brand, gaps, { lastCrawlAt } = {}) {
  if (!gaps.length) return null;
  const list = gaps.map((it) => `${it.gender === 'men' ? 'メンズ ' : it.gender === 'women' ? 'ウィメンズ ' : ''}${it.name} ${Number(it.price).toLocaleString('ja-JP')}円`);
  return [
    arrivalHeading(date, brand),
    `- ①変わったところ：なし（自動の点検）。${BRAND_LABEL[brand] ?? brand}のチラシ（muse-inbox）の期間限定予想のうち、開始日を迎えたのに、今日の巡回${lastCrawlAt ? `（最終 ${lastCrawlAt}）` : ''}で期間限定として記録されていない商品が${gaps.length}品。`,
    `- ②内容：${list.join('、')}`,
    `- ③出典：muse-inbox/${brand}.json と、巡回の記録（Supabase price_events）。見分け方は公開ページと同じ（同じ商品・同じ価格・同じ終了日）。公開ページでは、これらは「公式サイトの切り替え待ち」として期間限定予想に残っている。`,
    `- ④見てほしい点：Claude＝巡回が記録できていないのか、名前の突き合わせで外れているのかを調べて直す。Muse＝公式サイトで、これらが期間限定価格になっているかを確かめてIssue（to-claude）で返す。`,
    `- ⑤状態：未対応`,
  ].join('\n');
}
