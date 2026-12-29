// Supabase の表を1,000行ずつのページに分けて読み切る(最初の表示を速くするため。2026-12-29)。
// 以前は、ページを数枚ずつ順番に待って読んでいた(price_events は約4万行で7〜8往復)。
// 最初のページで全体の行数(count)も受け取り、残りのページは一度にまとめて頼む(同時に concurrency 枚まで)。
// 行数が分からないときは、以前と同じく数枚ずつ順に読み、1ページに満たないところを最後とみなす。
// app.js と scripts/paged-fetch.test.mjs の両方から読む。

// fetchPage(from, withCount) は { data, error, count } を返す(supabase-js の応答そのまま)。
// 返り値は { rows, error, total, truncated }。rows はページの順(=問い合わせの並び順)につないだもの。
export async function fetchAllPages(fetchPage, { pageSize = 1000, concurrency = 6, maxRows = 100000, useCount = true } = {}) {
  const first = await fetchPage(0, useCount);
  if (first?.error) return { rows: null, error: first.error, total: null, truncated: false };
  const firstRows = first?.data ?? [];
  if (firstRows.length < pageSize) return { rows: firstRows, error: null, total: firstRows.length, truncated: false };
  const total = useCount && Number.isFinite(first?.count) ? first.count : null;
  const pages = [firstRows];
  let next = pageSize;

  if (total != null) {
    // 残りのページを、同時に concurrency 枚まで並行して頼む。結果はページの順に並べる。
    const limit = Math.min(total, maxRows);
    const starts = [];
    for (let from = pageSize; from < limit; from += pageSize) starts.push(from);
    const results = new Array(starts.length);
    let cursor = 0;
    let failed = null;
    const worker = async () => {
      while (!failed && cursor < starts.length) {
        const i = cursor++;
        const res = await fetchPage(starts[i], false);
        if (res?.error) failed = res.error;
        results[i] = res?.data ?? [];
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, starts.length) }, worker));
    if (failed) return { rows: null, error: failed, total, truncated: false };
    for (const data of results) pages.push(data);
    next = pageSize * (starts.length + 1);
    // 読んでいる間に行が増えて、最後のページがちょうど埋まっていたら、続きを順に読む(下の順読みへ)。
    if (results.length && results[results.length - 1].length < pageSize) return done(pages, total, maxRows);
    if (!results.length && firstRows.length < pageSize) return done(pages, total, maxRows);
  }

  // 行数が分からない(または読んでいる間に増えた)ときは、数枚ずつ順に読む。
  while (next < maxRows) {
    const starts = [];
    for (let i = 0; i < concurrency && next + i * pageSize < maxRows; i++) starts.push(next + i * pageSize);
    const results = await Promise.all(starts.map((from) => fetchPage(from, false)));
    for (const res of results) {
      if (res?.error) return { rows: null, error: res.error, total, truncated: false };
      const data = res?.data ?? [];
      pages.push(data);
      if (data.length < pageSize) return done(pages, total, maxRows);
    }
    next += starts.length * pageSize;
  }
  return done(pages, total, maxRows, true);
}

function done(pages, total, maxRows, hitMax = false) {
  const rows = pages.flat();
  return { rows, error: null, total: total ?? rows.length, truncated: hitMax || (total != null && total > maxRows) };
}
