// 先行公開(年末祭・感謝祭など)の価格を、巡回の記録と比べる(Issue #135)。
// 「前回の期間限定はいくらだったか」「いま値下げでいくらで買えるか」をカードに出し、
// 先行公開の価格が実質の値下げになっているかを見分けられるようにする。
// app.js と scripts/preview-compare.test.mjs の両方から読む。

const LIMITED = new Set(["first_limited", "limited"]);
const MARKDOWN = new Set(["first_markdown", "markdown"]);

function jstDay(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Date(date.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// history: その商品(価格グループをまたぐ)の巡回の行。順不同でよい。
// opts.start: 先行公開の価格が始まる日("YYYY-MM-DD")。これより前の期間限定を「前回」とする。
// opts.lastCrawlDay: データ全体で最新の巡回日。この日に確認できた値下げだけを「いま」とする。
// 戻り値: { previousLimited: { price, from, until } | null, currentMarkdown: { price, scope } | null }
export function previewComparisonOf(history, { start, lastCrawlDay } = {}) {
  const rows = (history ?? [])
    .map((r) => ({ ...r, day: jstDay(r.scraped_at) }))
    .filter((r) => r.day && Number.isFinite(Number(r.price)))
    .sort((a, b) => (a.scraped_at < b.scraped_at ? -1 : a.scraped_at > b.scraped_at ? 1 : 0));

  let previousLimited = null;
  const limitedBefore = rows.filter((r) => LIMITED.has(r.event_type) && (!start || r.day < start));
  const last = limitedBefore.at(-1);
  if (last) {
    // 同じ回(同じ終了日・同じ価格)の最初の日を、その回の始まりとみなす。
    const sameRun = limitedBefore.filter(
      (r) => (r.limited_price_end_date ?? null) === (last.limited_price_end_date ?? null) && Number(r.price) === Number(last.price),
    );
    previousLimited = {
      price: Number(last.price),
      from: sameRun[0]?.day ?? last.day,
      until: last.limited_price_end_date ?? null,
    };
  }

  let currentMarkdown = null;
  if (lastCrawlDay) {
    // 在庫なし(stock_out)の値下げは買えないので「いま」に入れない(一覧の buildIndex と同じ扱い)。
    const fresh = rows.filter((r) => MARKDOWN.has(r.event_type) && r.day === lastCrawlDay && r.stock_status !== "stock_out");
    if (fresh.length > 0) {
      const lowest = fresh.reduce((a, b) => (Number(b.price) < Number(a.price) ? b : a));
      currentMarkdown = {
        price: Number(lowest.price),
        // 全色全サイズでない値下げ(一部の色・サイズのみ)。巡回の scope_kind と同じ呼び分け。
        scope: ["color", "size", "color_size"].includes(lowest.scope_kind) ? lowest.scope_kind : null,
      };
    }
  }
  return { previousLimited, currentMarkdown };
}

function mdOf(day) {
  const m = String(day ?? "").match(/^\d{4}-(\d{2})-(\d{2})$/);
  return m ? `${Number(m[1])}/${Number(m[2])}` : "";
}

// カードに出す短い文。price は先行公開の価格。何も比べられないときは空の配列。
export function previewComparisonLines(price, { previousLimited, currentMarkdown } = {}) {
  const yen = (n) => `¥${Number(n).toLocaleString("ja-JP")}`;
  const lines = [];
  if (previousLimited) {
    const span = [mdOf(previousLimited.from), mdOf(previousLimited.until)].filter(Boolean).join("〜");
    const diff = price - previousLimited.price;
    const verdict = diff < 0 ? `今回は${yen(-diff)}安い` : diff > 0 ? `今回は${yen(diff)}高い` : "今回と同じ価格";
    lines.push({ text: `前回の期間限定 ${yen(previousLimited.price)}${span ? `(${span})` : ""}・${verdict}`, warn: diff >= 0 });
  }
  if (currentMarkdown && currentMarkdown.price <= price) {
    const who = { color: "一部の色が", size: "一部のサイズが", color_size: "一部の色・サイズが" }[currentMarkdown.scope] ?? "";
    const verdict = currentMarkdown.price < price ? "今回より安い" : "今回と同じ価格";
    lines.push({ text: `いま${who}値下げで ${yen(currentMarkdown.price)}・${verdict}`, warn: true });
  }
  return lines;
}
