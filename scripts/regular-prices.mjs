// 値下げされる前の「通常価格」を記録するための、DBにもネットワークにも触れない部分。
// 本体(scrape.mjs)から使い、ここだけ単体でテストできるようにしている。

// 値下げ・期間限定の各ソースから、同じ区分(ブランド・性別)の「全商品」を引く
// ソースを作る。flagCodes を空にすると、値引き中かどうかに関係なく全商品が返る。
export function catalogSourcesFrom(sources, { maxProducts = 3000, pageSize = 100 } = {}) {
  const seen = new Set();
  const out = [];
  for (const source of sources) {
    if (source.listingType !== 'sale') continue;
    const api = { ...source.api, flagCodes: [] };
    const key = `${source.brand}:${JSON.stringify(api)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: `${source.id}-catalog`,
      saleSourceId: source.id,
      brand: source.brand,
      gender: source.gender,
      listingType: 'catalog',
      api,
      maxProducts,
      pageSize,
    });
  }
  return out;
}

// price_events.product_id と同じ形(scrape.mjs の productIdFromUrl と揃える)。
export function productIdOfItem(brand, item) {
  if (!item?.productId) return null;
  return item.priceGroup ? `${brand}-${item.productId}-${item.priceGroup}` : `${brand}-${item.productId}`;
}

// 一覧の1件が、いま実際に買える価格(ゲスト価格)。読めなければ null。
export function currentPriceOfItem(item) {
  const raw = item?.prices?.promo?.value ?? item?.prices?.base?.value;
  const price = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(price) || price <= 0 || price >= 1_000_000) return null;
  return Math.round(price);
}

// 書き込むべき行だけを返す。
// - 今日の巡回で値下げ・期間限定の一覧に載っていた商品(discountedIds)は飛ばす。
//   いまの価格は値下げ後なので、通常価格として書くと「元の価格」を壊してしまう。
// - すでに同じ価格が記録されている商品も飛ばす(毎日の書き込みを増やさない)。
// - 値下げ・期間限定として最後に記録した価格(lastSalePrice)以下の商品も飛ばす。
//   一覧の取りこぼしや一覧から外れただけで、まだ値下げ後の価格のままの商品を
//   通常価格として書かないため(12/22 にコットンスタンドカラーワンピースの ¥2,990 が
//   通常価格として書かれ、元の ¥4,990 が出なくなった。Issue #142)。
//   期間限定が終わって価格が戻った商品は、最後の記録より高いので書く。
export function regularPriceRows({ brand, items, discountedIds, known, nowIso, lastSalePrice = new Map() }) {
  const rows = [];
  const seen = new Set();
  for (const item of items) {
    const productId = productIdOfItem(brand, item);
    if (!productId || seen.has(productId)) continue;
    seen.add(productId);
    if (discountedIds.has(productId)) continue;
    const price = currentPriceOfItem(item);
    if (price == null) continue;
    if (known.get(productId) === price) continue;
    const sale = lastSalePrice.get(productId);
    if (sale != null && price <= sale) continue;
    rows.push({ product_id: productId, brand, regular_price: price, recorded_at: nowIso });
  }
  return rows;
}

// price_change_points の行(古い順)から、商品ごとに値下げ・期間限定として最後に記録した
// 価格を作る。値上げ(price_up)の行は使わない。巡回は通常価格の記録より先に一覧外の商品を
// 見直し、本当の値上げも price_up として書くので、それを含めると値上げ後の通常価格を
// 書けなくなる。
const SALE_EVENT_TYPES = new Set(['first_markdown', 'markdown', 'first_limited', 'limited']);
export function lastPriceByProduct(rows) {
  const out = new Map();
  for (const r of rows) {
    if (r?.event_type != null && !SALE_EVENT_TYPES.has(r.event_type)) continue;
    const price = Number(r?.price);
    if (r?.product_id && Number.isFinite(price)) out.set(r.product_id, price);
  }
  return out;
}
