// 新作・新色・近日販売予定を毎朝記録する(product_releases)。
//
// 価格の巡回(scrape.mjs)とは別に動かす。価格の巡回は30分の枠のうち20分前後を使っていて、
// ここを足すと時間切れで価格の記録まで途中で切れるおそれがあるため。
// 公式の一覧ページ(/feature/new/ など)は GitHub の実行環境からだと 403 で開けないので、
// サイトの一覧と同じ印(flagCodes)で一覧APIを引く(2026-12-14に確認)。
//
// 実行: node new-arrivals.mjs (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY が要る)
//       DRY_RUN=1 なら書き込まずに件数だけ出す。

import { createClient } from '@supabase/supabase-js';
import { RELEASE_FLAGS, releaseRowsFromProduct, mergeReleaseRow, jstDateOf } from './new-arrivals-lib.mjs';
import { productIdOfItem } from './regular-prices.mjs';
import { categoryFromBreadcrumbs, describeBreadcrumbs } from './official-category.mjs';
import { linesFromDetail } from './product-lines.mjs';
import { EXPORT_BUCKET } from './muse-export.mjs';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, DRY_RUN } = process.env;
const supabase = SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY) : null;
const dryRun = DRY_RUN === '1' || !supabase;

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const REQUEST_DELAY_MS = 150;
// 同時に引く商品の数。価格の巡回と並んで動くので控えめにする。
const CONCURRENCY = 4;
const PAGE_SIZE = 100;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const brandOrigin = (brand) => (brand === 'gu' ? 'https://www.gu-global.com' : 'https://www.uniqlo.com');

async function fetchWithRetry(url, options) {
  const delays = [2_000, 5_000, 15_000];
  let lastError;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(30_000) });
      if ((res.status !== 429 && res.status < 500) || attempt === delays.length) {
        if (!res.ok) throw new Error(`HTTP ${res.status} ${options?.method ?? 'GET'} ${url}`);
        return res.json();
      }
      lastError = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
      if (/^HTTP 4\d\d /.test(err.message)) throw err;
    }
    if (attempt < delays.length) await sleep(delays[attempt]);
  }
  throw lastError;
}

const headers = (brand, extra = {}) => ({
  'User-Agent': USER_AGENT,
  'Accept-Language': 'ja-JP,ja;q=0.9',
  Referer: `${brandOrigin(brand)}/jp/ja/`,
  ...extra,
});

async function searchByFlag(brand, flag) {
  const url = `${brandOrigin(brand)}/jp/api/commerce/v5/ja/products/search?httpFailure=true`;
  const items = [];
  let total = null;
  for (let offset = 0; offset < 3000; offset += PAGE_SIZE) {
    const body = await fetchWithRetry(url, {
      method: 'POST',
      headers: headers(brand, { 'Content-Type': 'application/json', Origin: brandOrigin(brand) }),
      body: JSON.stringify({ flagCodes: [flag], offset, limit: PAGE_SIZE }),
    });
    total = body?.result?.pagination?.total ?? total;
    const page = body?.result?.items ?? [];
    items.push(...page);
    await sleep(REQUEST_DELAY_MS);
    if (page.length < PAGE_SIZE || (total !== null && items.length >= total)) break;
  }
  return { items, total };
}

const productApi = (brand, item, path) =>
  `${brandOrigin(brand)}/jp/api/commerce/v5/ja/products/${item.productId}/price-groups/${item.priceGroup ?? '00'}/${path}`;

async function fetchExisting(brand) {
  const map = new Map();
  if (!supabase) return map;
  for (let from = 0; from < 100000; from += 1000) {
    const { data, error } = await supabase
      .from('product_releases')
      .select('*')
      .eq('brand', brand)
      .order('product_id', { ascending: true })
      .order('color_code', { ascending: true })
      .range(from, from + 999);
    if (error) throw error;
    for (const r of data) map.set(`${r.product_id}|${r.color_code}`, r);
    if (data.length < 1000) break;
  }
  return map;
}

async function crawlBrand(brand, nowIso) {
  const items = new Map();
  for (const flag of RELEASE_FLAGS) {
    try {
      const { items: found, total } = await searchByFlag(brand, flag);
      for (const it of found) {
        const id = productIdOfItem(brand, it);
        if (id && !items.has(id)) items.set(id, it);
      }
      console.log(`[new-arrivals] ${brand} ${flag}: ${found.length}件(公式の件数 ${total ?? '不明'})`);
    } catch (err) {
      console.log(`::warning title=new-arrivals::${brand} ${flag} の一覧を取れませんでした: ${err.message}`);
    }
  }

  let existing = new Map();
  try {
    existing = await fetchExisting(brand);
  } catch (err) {
    // 表がまだ無い(移行前の試し実行)ときは、前日分なしとして数えるだけにする。
    if (!dryRun) throw err;
    console.log(`[new-arrivals] 前日までの記録を読めませんでした(試し実行なので続けます): ${err.message}`);
  }
  const existingByProduct = new Map();
  for (const r of existing.values()) if (r.official_category) existingByProduct.set(r.product_id, r);

  const rows = [];
  let failed = 0;
  // 商品ごとに色・サイズ(と初回だけ詳細)を引く。数百件あるので、少しずつ並べて引く。
  const queue = [...items];
  const worker = async () => {
    while (queue.length) {
      const [productId, item] = queue.shift();
      await crawlProduct(productId, item);
    }
  };
  const crawlProduct = async (productId, item) => {
    let l2sBody;
    try {
      l2sBody = await fetchWithRetry(productApi(brand, item, 'l2s?withPrices=true&withMemberPricing=true&httpFailure=true'), {
        headers: headers(brand),
      });
    } catch (err) {
      failed += 1;
      if (failed <= 5) console.log(`[new-arrivals] ${productId} の色・サイズを取れませんでした: ${err.message}`);
      return;
    }
    await sleep(REQUEST_DELAY_MS);

    // 分類・ラインは詳細から。一度取れた商品は引き直さない。
    let extra = {};
    const known = existingByProduct.get(productId);
    if (known) {
      extra = { category: known.category, officialCategory: known.official_category, lines: known.lines };
    } else {
      try {
        const detail = (await fetchWithRetry(productApi(brand, item, 'details?includeModelSize=false&httpFailure=true'), { headers: headers(brand) }))?.result;
        const lines = linesFromDetail(detail ?? {}).map((l) => l.label);
        extra = {
          category: categoryFromBreadcrumbs(brand, detail?.breadcrumbs, item.name) ?? null,
          officialCategory: describeBreadcrumbs(detail?.breadcrumbs) || null,
          lines: lines.length ? lines.join('、') : null,
        };
      } catch (err) {
        console.log(`[new-arrivals] ${productId} の詳細を取れませんでした(分類は次回): ${err.message}`);
      }
      await sleep(REQUEST_DELAY_MS);
    }

    for (const row of releaseRowsFromProduct({ brand, item, l2sBody, nowIso, extra })) {
      rows.push(mergeReleaseRow(existing.get(`${row.product_id}|${row.color_code}`), row));
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (failed > 0) console.log(`::warning title=new-arrivals::${brand} 色・サイズを取れなかった商品 ${failed}件(明日また引きます)`);
  return { rows, productCount: items.size };
}

async function upsertRows(rows) {
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await supabase.from('product_releases').upsert(rows.slice(i, i + 500), { onConflict: 'product_id,color_code' });
    if (error) throw error;
  }
}

async function exportForMuse(nowIso) {
  const all = [];
  for (let from = 0; from < 100000; from += 1000) {
    const { data, error } = await supabase
      .from('product_releases')
      .select('*')
      .order('product_id', { ascending: true })
      .order('color_code', { ascending: true })
      .range(from, from + 999);
    if (error) throw error;
    all.push(...data);
    if (data.length < 1000) break;
  }
  const json = JSON.stringify({
    generated_at: nowIso,
    note: 'release_date は公式データの新作・新色の開始日。release_period_label(例: 1月中旬)は近日販売予定の公式表示で、日付ではない。coming_soon_at は画面に出ていない時刻で、発売日かどうかは未確認。',
    rows: all,
  });
  const path = 'new-arrivals.json';
  const { error } = await supabase.storage
    .from(EXPORT_BUCKET)
    .upload(path, new Blob([json], { type: 'application/json' }), { upsert: true, contentType: 'application/json', cacheControl: '300' });
  if (error) throw error;
  const publicUrl = supabase.storage.from(EXPORT_BUCKET).getPublicUrl(path).data.publicUrl;
  console.log(`::notice title=new-arrivals export::${all.length}行 ${publicUrl}`);
}

async function main() {
  const nowIso = new Date().toISOString();
  const today = jstDateOf(nowIso);
  for (const brand of ['uniqlo', 'gu']) {
    const { rows, productCount } = await crawlBrand(brand, nowIso);
    const kinds = {};
    for (const r of rows) kinds[r.release_kind] = (kinds[r.release_kind] ?? 0) + 1;
    const releasedToday = rows.filter((r) => r.release_date === today);
    console.log(
      `::notice title=new-arrivals ${brand}::商品${productCount}件・色${rows.length}行 ${JSON.stringify(kinds)} 今日(${today})発売 ${releasedToday.length}色 例: ${releasedToday
        .slice(0, 5)
        .map((r) => `${r.name} ${r.color_name ?? r.color_code} ¥${r.first_price ?? '?'}`)
        .join(' / ')}`
    );
    if (dryRun) {
      console.log(`[new-arrivals] DRY_RUN のため書き込みません(${rows.length}行)`);
      continue;
    }
    await upsertRows(rows);
  }
  if (!dryRun) {
    try {
      await exportForMuse(nowIso);
    } catch (err) {
      console.log(`::warning title=new-arrivals export::Muse向けの書き出しに失敗: ${err.message}`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
