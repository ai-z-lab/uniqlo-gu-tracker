// 値下げ・期間限定の行に添える「元の値段」を決める、DB にも画面にも触れない関数。
// 公開ページ(docs/app.js)が読み、scripts/original-price.test.mjs で単体テストする。
//
// 元の値段の出どころは、確かなものから順に次のとおり(Issue #142)。
//  1. サイトの定価欄(list_price)が今の価格より高い(GU のアプリ会員価格など)
//  2. 値下げ前に記録した通常価格(regular_prices)。その価格グループの記録が無い・今の
//     価格以下なら、同じ商品の別の価格グループ(/00 と /01)の記録を使う。
//     UNIQLO・GU は一部の色・サイズだけを /01 に分けて値下げするので、/01 は生まれた時点で
//     もう値下げ中。通常価格は /00 の側にしか残っていない(12/22 の37件の大半がこれ)。
//  3. 履歴に残る、定価欄が今の価格より高かった行の定価(期間限定時など)
//  ここまでが「通常価格」。
//  4. それでも無ければ、記録した中でいちばん高い価格(同じ商品の別グループも含む)。
//     記録を始めた時点ですでに値下げ中だった商品は、本当の通常価格がどこにも無い。
//     「通常」とは呼べないので、kind を 'recorded_max' にして、画面では
//     「記録の最高」と書き分ける。
//
// どれも今の価格以下なら null(「0%OFF」を出さない)。
// 通常価格の記録が今の価格以下(値下げ中の価格を通常価格として書いてしまった記録)の
// ときも、そこで止めずに次の出どころを見る。

export function baseProductId(id) {
  return String(id).replace(/-\d{2}$/, '');
}

// product_id -> 値 の Map を、商品の番号(価格グループを除いたもの)ごとの
// [product_id, 値] の一覧にする。
export function groupByBase(map) {
  const out = new Map();
  for (const [id, value] of map) {
    const base = baseProductId(id);
    if (!out.has(base)) out.set(base, []);
    out.get(base).push([id, value]);
  }
  return out;
}

// 行の一覧(price_events / price_change_points)から、商品の番号ごとの最高価格を作る。
export function maxRecordedByBase(rowLists) {
  const out = new Map();
  for (const rows of rowLists) {
    for (const row of rows) {
      const price = Number(row?.price);
      if (!row?.product_id || !Number.isFinite(price)) continue;
      const base = baseProductId(row.product_id);
      const cur = out.get(base);
      if (cur == null || price > cur) out.set(base, price);
    }
  }
  return out;
}

// sources: { regularPrices, regularByBase, historicalRegular, maxByBase }
//   regularPrices:     product_id -> 通常価格
//   regularByBase:     groupByBase(regularPrices)
//   historicalRegular: product_id -> 履歴の定価欄から分かる値下げ前の価格
//   maxByBase:         maxRecordedByBase(...)
// 戻り値: { price, kind: 'regular' | 'recorded_max' } または null
export function referencePriceOf(latest, sources = {}) {
  const now = Number(latest?.price);
  if (!Number.isFinite(now)) return null;
  const above = (v) => (v != null && Number(v) > now ? Number(v) : null);
  const id = latest.product_id;
  const regular = (price) => ({ price, kind: 'regular' });

  const list = above(latest.list_price);
  if (list != null) return regular(list);

  // 記録した最高値。通常価格の記録がこれより安いなら、その記録は値下げ中の価格を
  // 書いてしまったもの(例: ユーティリティーショートパーカ 通常 ¥5,990 と記録、
  // 実際は ¥7,990 から値下げ)。その記録は使わず、記録の最高値を出す。
  const max = above(sources.maxByBase?.get(baseProductId(id)));
  const recorded = (price) => (max != null && max > price ? { price: max, kind: 'recorded_max' } : regular(price));

  const own = above(sources.regularPrices?.get(id));
  if (own != null) return recorded(own);

  let sibling = null;
  for (const [sid, value] of sources.regularByBase?.get(baseProductId(id)) ?? []) {
    if (sid === id) continue;
    const v = above(value);
    if (v != null && (sibling == null || v > sibling)) sibling = v;
  }
  if (sibling != null) return recorded(sibling);

  const fromHistory = above(sources.historicalRegular?.get(id));
  if (fromHistory != null) return regular(fromHistory);

  if (max != null) return { price: max, kind: 'recorded_max' };
  return null;
}

// 画面に出す前置き。「通常」と言えるのは通常価格が分かっているときだけ。
export function referenceLabelOf(kind) {
  return kind === 'recorded_max' ? '記録の最高' : '通常';
}
