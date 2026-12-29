// 巡回の最後に作る「軽いデータ」(site_snapshot、migration 0022)を、表から読んだのと同じ行に戻す(2026-12-29)。
// 商品名・URL・画像などは同じ組み合わせを1回だけ持ち、行からは番号で指している。
// app.js と scripts/snapshot.test.mjs の両方から読む。

// 軽いデータを使ってよいか。巡回の最新の記録と同じ時点で作られていて、作ってから2日以内(区切りを切り直せる範囲)。
// 既にある記録を書き換える処理(カテゴリの付け直し・テスト行の削除・マイグレーション)は、終わったあとに
// 軽いデータを作り直す(scripts/scrape.mjs・scripts/migrate.mjs)。最新の時刻だけでは書き換えに気づけないため。
export function snapshotUsable(snap, { liveLatest, now = Date.now(), historySince } = {}) {
  if (!snap?.payload || snap.payload.v !== 1) return false;
  if (!snap.latest_scraped_at || !liveLatest) return false;
  if (new Date(liveLatest).getTime() !== new Date(snap.latest_scraped_at).getTime()) return false;
  const built = new Date(snap.built_at).getTime();
  if (!Number.isFinite(built) || now - built > 47 * 3600 * 1000) return false;
  // いまの区切り(historySince)が、軽いデータの持っている範囲に収まること。
  const since = new Date(historySince).getTime();
  return since >= new Date(snap.events_since).getTime() && since <= new Date(snap.older_before).getTime();
}

// 価格の記録(price_events と同じ列)。historySince 以降だけを、新しい順のまま返す。
export function snapshotEvents(snap, historySince) {
  const { m = [], s = [], r = [] } = snap.payload.events ?? {};
  const since = new Date(historySince).getTime();
  const rows = [];
  for (const x of r) {
    if (new Date(x[9]).getTime() < since) continue;
    const meta = m[x[1]] ?? [];
    rows.push({
      product_id: x[0],
      product_name: meta[0] ?? null,
      brand: meta[1] ?? null,
      gender: meta[2] ?? null,
      category: meta[3] ?? null,
      event_type: x[2],
      url: meta[4] ?? null,
      price: x[3],
      list_price: x[4],
      currency: x[5],
      price_type: x[6],
      stock_status: x[7],
      in_stock_size_count: x[8],
      scraped_at: x[9],
      limited_price_end_date: x[10],
      scope_kind: x[11],
      scope_detail: s[x[12]] ?? null,
      image_url: meta[5] ?? null,
    });
  }
  return rows;
}

// それより前の変化点(price_change_points と同じ列)。historySince より前だけを、product_id・時刻の順のまま返す。
export function snapshotOlder(snap, historySince) {
  const { m = [], s = [], r = [] } = snap.payload.older ?? {};
  const since = new Date(historySince).getTime();
  const rows = [];
  for (const x of r) {
    if (new Date(x[7]).getTime() >= since) continue;
    const meta = m[x[1]] ?? [];
    rows.push({
      product_id: x[0],
      event_type: x[2],
      price: x[3],
      list_price: x[4],
      currency: x[5],
      scraped_at: x[7],
      limited_price_end_date: x[8],
      price_type: x[6],
      product_name: meta[0] ?? null,
      brand: meta[1] ?? null,
      gender: meta[2] ?? null,
      category: meta[3] ?? null,
      scope_kind: x[9],
      scope_detail: s[x[10]] ?? null,
    });
  }
  return rows;
}
