// 同じ商品の価格グループ(/00・/01 …)をまたいで、値下げの段階と期間限定の回数を
// 数えるための純粋な関数。公開ページ(docs/app.js)と巡回・書き出し(scripts/)の
// 両方がこのファイルを読む。DB にも画面にも触れない。
//
// UNIQLO・GU は、同じ商品の一部の色・サイズだけを別の価格グループに分けて値下げ
// することがある(例: ¥8,990 → /00 が ¥7,990 → 一部サイズだけ /01 で ¥6,990)。
// product_id は価格グループごとに別なので、以前は新しく現れた /01 を「初値下げ」
// 「1段階目」と数え、商品としては2段階目なのを見落としていた(Issue #132)。
// ここでは、そのグループより前の日に同じ商品の別グループが値下げ(または期間限定)
// されていれば、その記録を段階・回数の前に足す。

export const MARKDOWN_FAMILY = 'markdown';
export const LIMITED_FAMILY = 'limited';

const MARKDOWN_TYPES = new Set(['first_markdown', 'markdown']);
const LIMITED_TYPES = new Set(['first_limited', 'limited']);

// "uniqlo-E486818-000-01" → "uniqlo-E486818-000"。価格グループの付かない古い id は
// そのまま。docs/app.js の baseProductId と同じ。
export function baseProductId(id) {
  return String(id).replace(/-\d{2}$/, '');
}

export function familyOfEventType(eventType) {
  if (MARKDOWN_TYPES.has(eventType)) return MARKDOWN_FAMILY;
  if (LIMITED_TYPES.has(eventType)) return LIMITED_FAMILY;
  return null;
}

export function familyOfListing(listingType) {
  return listingType === 'limited' ? LIMITED_FAMILY : MARKDOWN_FAMILY;
}

// 日本時間の暦日 "YYYY-MM-DD"。
export function jstDayOf(iso) {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return null;
  return new Date(t + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

const byTime = (a, b) => (a.scraped_at < b.scraped_at ? -1 : a.scraped_at > b.scraped_at ? 1 : 0);

// 値下げの段階の前に足す行。別グループごとに、値上げ(price_up、または値下げ一覧の
// まま価格が上がった点)があればそこで数え直し(docs/app.js の markdownStagePoints と
// 同じ)、その後の値下げだけを使う。それを時間順に並べて、下がった点だけを段階として
// 残し(別グループが同時に違う価格で並んでいても、上下を段階に数えない)、自分の
// グループの最初の値下げ価格より安いものは落とす(その安い価格は別の色・サイズの
// 話で、このグループの道筋ではない)。返す行は event_type を 'markdown' にそろえ、
// 元の行を壊さない。
export function markdownSiblingPrefix(ownHistory, siblingHistories) {
  const own = ownHistory.filter((r) => familyOfEventType(r.event_type) === MARKDOWN_FAMILY);
  if (own.length === 0) return [];
  // 自分のグループに値上げがあれば、数え直しは自分の中で起きるので、別グループの
  // 前の段は足さない(足すと、先頭の値上げが下がった段に見えてしまう)。
  if (ownHistory.some((r) => r.event_type === 'price_up')) return [];
  const ownFirstDay = jstDayOf(own[0].scraped_at);
  if (ownFirstDay === null) return [];
  const rows = [];
  for (const history of siblingHistories) {
    const seq = history
      .filter((r) => familyOfEventType(r.event_type) === MARKDOWN_FAMILY || r.event_type === 'price_up')
      .filter((r) => {
        const day = jstDayOf(r.scraped_at);
        return day !== null && day < ownFirstDay;
      })
      .sort(byTime)
      // 同じ価格が続けて記録された行は最初の1行にまとめる(markdownStageCount と同じ)。
      // まとめないと、上がった後の同じ価格の再記録が段階に数えられてしまう。
      .filter((r, i, arr) => i === 0 || r.price !== arr[i - 1].price);
    // 上がった点(値上げ)そのものは段階に数えない(markdownStageCount の risen と同じ)。
    let resetAt = -1;
    for (let i = 0; i < seq.length; i++) {
      if (seq[i].event_type === 'price_up' || (i > 0 && seq[i].price > seq[i - 1].price)) resetAt = i;
    }
    for (const r of seq.slice(resetAt + 1)) {
      if (r.event_type !== 'price_up') rows.push(r);
    }
  }
  if (rows.length === 0) return [];
  rows.sort(byTime);
  const ownFirstPrice = own[0].price;
  const kept = [];
  for (const r of rows) {
    const last = kept[kept.length - 1];
    if (!last || r.price < last.price) kept.push(r);
  }
  return kept
    .filter((r) => r.price >= ownFirstPrice)
    .map((r) => ({ ...r, event_type: 'markdown', sibling_product_id: r.product_id }));
}

// 期間限定の回数の前に足す行。期間限定は終了日で周期を区切るので、別グループの
// 行を周期ごとにまとめ(同じ週に2つのグループが並んでいても1回)、周期の始まった
// 順に1行ずつ返す。終了日が読めない行は、グループごとに価格が変わった時点で別の
// 周期にする(docs/app.js の isSamePeriod と同じ。¥1,990 → ¥1,490 → ¥1,990 は3回)。
// 終了日の無い周期どうしは、同じ価格で同じ日に始まったものだけを1回にまとめる。
export function limitedSiblingPrefix(ownHistory, siblingHistories) {
  const own = ownHistory.filter((r) => familyOfEventType(r.event_type) === LIMITED_FAMILY);
  if (own.length === 0) return [];
  const ownFirstDay = jstDayOf(own[0].scraped_at);
  if (ownFirstDay === null) return [];
  const periods = new Map();
  for (const history of siblingHistories) {
    const seq = history
      .filter((r) => familyOfEventType(r.event_type) === LIMITED_FAMILY)
      .filter((r) => {
        const day = jstDayOf(r.scraped_at);
        return day !== null && day < ownFirstDay;
      })
      .sort(byTime);
    let run = null; // 終了日の無い、いま続いている周期
    for (const r of seq) {
      const end = r.limited_price_end_date || null;
      let key;
      if (end !== null) {
        key = `end:${end}`;
        run = null;
      } else if (run && run.price === r.price) {
        key = run.key;
      } else {
        key = `price:${r.price}:${jstDayOf(r.scraped_at)}`;
        run = { key, price: r.price };
      }
      const cur = periods.get(key);
      if (!cur) periods.set(key, { ...r, event_type: 'limited', sibling_product_id: r.product_id });
      else if (r.price < cur.price) cur.price = r.price;
    }
  }
  return [...periods.values()].sort(byTime);
}

// 巡回が1行を書くときの判定。このグループには前日までの記録が無い(isNewGroup)が、
// 同じ商品の別グループに同じ種類の記録が前日までにあれば(siblingFamilies)、
// 「初値下げ」「初期間限定」ではなく、ふつうの値下げ・期間限定。
export function isFirstSeenForProduct({ isNewGroup, listingType, siblingFamilies }) {
  if (!isNewGroup) return false;
  return !(siblingFamilies && siblingFamilies.has(familyOfListing(listingType)));
}

// 記録済みの行のうち、別グループの記録があるのに first_* になっている行を探す。
// rows は price_events の行(id, product_id, event_type, scraped_at)。
// 戻り値: [{ id, product_id, from, to }]。SQL の手直し(migration 0021)と同じ判定で、
// テストと照合に使う。
export function firstRowsToRelabel(rows) {
  const firstDayByGroupFamily = new Map(); // `${productId}|${family}` -> 最初の日
  for (const r of rows) {
    const family = familyOfEventType(r.event_type);
    if (!family) continue;
    const key = `${r.product_id}|${family}`;
    const day = jstDayOf(r.scraped_at);
    const cur = firstDayByGroupFamily.get(key);
    if (!cur || day < cur) firstDayByGroupFamily.set(key, day);
  }
  const groupsByBase = new Map();
  for (const key of firstDayByGroupFamily.keys()) {
    const [productId, family] = key.split('|');
    const k = `${baseProductId(productId)}|${family}`;
    if (!groupsByBase.has(k)) groupsByBase.set(k, []);
    groupsByBase.get(k).push(productId);
  }
  const out = [];
  for (const r of rows) {
    if (r.event_type !== 'first_markdown' && r.event_type !== 'first_limited') continue;
    const family = familyOfEventType(r.event_type);
    const day = jstDayOf(r.scraped_at);
    const siblings = groupsByBase.get(`${baseProductId(r.product_id)}|${family}`) ?? [];
    const earlier = siblings.some(
      (id) => id !== r.product_id && firstDayByGroupFamily.get(`${id}|${family}`) < day
    );
    if (earlier) out.push({ id: r.id, product_id: r.product_id, from: r.event_type, to: family === MARKDOWN_FAMILY ? 'markdown' : 'limited' });
  }
  return out;
}
