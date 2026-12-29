// チラシの期間限定予想で、商品ごとの開始日と、いま出すかどうかを決める(Issue #160)。
// 12/30〜12/31号と1/1〜新年祭号のように、開始日の違う商品が1つのチラシに並ぶことがある。
// まとまりの開始日(12/30)の巡回で全部を消すと、まだ始まっていない1/1開始の商品まで消えるため、商品ごとに見る。
// app.js と scripts/forecast-start.test.mjs の両方から読む。

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

// 商品の開始日("YYYY-MM-DD")。商品の from があればそれ。無ければ注記(scope)の頭の「1/1から」を読み、
// 年は商品の終了日(無ければまとまりの開始日)から当てる(12/30号の中の「1/1から」は翌年)。どちらも無ければまとまりの開始日。
export function forecastItemStartOf(item, setStart) {
  if (ISO_DAY.test(item?.from ?? "")) return item.from;
  const m = String(item?.scope ?? "").normalize("NFKC").match(/^\s*(\d{1,2})\/(\d{1,2})\s*から/);
  const untilRef = String(item?.until ?? "").match(/^(\d{4})-(\d{2})/);
  const startRef = String(setStart ?? "").match(/^(\d{4})-(\d{2})/);
  if (m && (untilRef || startRef)) {
    const month = Number(m[1]);
    // 終了日があればその年(終了月より後の月なら前年)、無ければまとまりの開始日の年(開始月より前の月なら翌年)。
    const year = untilRef
      ? Number(untilRef[1]) - (month > Number(untilRef[2]) ? 1 : 0)
      : Number(startRef[1]) + (month < Number(startRef[2]) ? 1 : 0);
    return `${year}-${String(month).padStart(2, "0")}-${String(m[2]).padStart(2, "0")}`;
  }
  return ISO_DAY.test(setStart ?? "") ? setStart : null;
}

// いま出すか。終了日(商品の until、無ければまとまりの until)を過ぎたら出さない。
// latestLimitedDay(そのブランドの期間限定の記録が最後に入った日)が商品の開始日以降なら、本物の期間限定が一覧に出ているので出さない。
// latestLimitedDay を渡さない(先行公開など予想でないまとまり)ときは、終了日だけで決める。
export function forecastItemVisible(item, { setStart, setUntil, today, latestLimitedDay } = {}) {
  const until = item?.until || setUntil;
  if (until && today && today > until) return false;
  if (latestLimitedDay) {
    const start = forecastItemStartOf(item, setStart);
    if (start && latestLimitedDay >= start) return false;
  }
  return true;
}

// まとまりの開始日より後に始まる商品なら、その開始日(カードに「1月1日から」と出す)。同じ日や不明なら null。
export function forecastLaterStartOf(item, setStart) {
  const start = forecastItemStartOf(item, setStart);
  return start && setStart && start > setStart ? start : null;
}
