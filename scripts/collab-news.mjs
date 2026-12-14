// コラボの発売日を、ニュースの見出しから毎朝記録する(collab_news)。
//
// 公式ニュース・特集ページ・GU のサイトは巡回の環境から 403 で開けない(2026-12-14に確認)。
// Google ニュースの RSS は読めて、見出しに「12月11日発売」のような発売日が出ているので、
// それを使う。見出しに日付が無いもの、記事の日付から離れすぎた日付は使わない。
// 探すコラボは config/collab-news.json と、記録済みの UT のライン名(product_lines)。
//
// 実行: node collab-news.mjs (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY が要る)
//       DRY_RUN=1 なら書き込まずに件数と中身だけ出す。

import { readFile } from 'node:fs/promises';
import { createClient } from '@supabase/supabase-js';
import { parseRss, newsRowsFromItems, mergeNewsRow, utEntriesFromLines, queriesFor } from './collab-news-lib.mjs';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, DRY_RUN } = process.env;
const supabase = SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY) : null;
const dryRun = DRY_RUN === '1' || !supabase;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const REQUEST_DELAY_MS = 700;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const BROAD_QUERIES = ['ユニクロ コラボ 発売', 'ユニクロ UT 発売', 'ユニクロ 発売日', 'GU コラボ 発売', 'ジーユー コラボ 発売日', 'GU 発売日'];

async function fetchRss(query) {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=ja&gl=JP&ceid=JP:ja`;
  for (const wait of [0, 3_000, 10_000]) {
    if (wait) await sleep(wait);
    try {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'ja-JP' }, signal: AbortSignal.timeout(30_000) });
      if (res.ok) return parseRss(await res.text());
      if (res.status !== 429 && res.status < 500) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      if (/^HTTP 4/.test(err.message)) throw err;
    }
  }
  throw new Error('取得できませんでした');
}

async function loadLineLabels() {
  if (!supabase) return [];
  const labels = new Set();
  const PAGE = 1000;
  for (let from = 0; from < 100000; from += PAGE) {
    const { data, error } = await supabase.from('product_lines').select('line_label').range(from, from + PAGE - 1);
    if (error) throw error;
    for (const r of data) labels.add(r.line_label);
    if (data.length < PAGE) break;
  }
  return [...labels];
}

async function main() {
  const config = JSON.parse(await readFile(new URL('../config/collab-news.json', import.meta.url), 'utf-8'));
  let lineLabels = [];
  try {
    lineLabels = await loadLineLabels();
  } catch (err) {
    console.log(`::warning title=collab-news::ライン名を読めませんでした(UT は探しません): ${err.message}`);
  }
  const entries = [...config.entries, ...utEntriesFromLines(lineLabels)];
  const queries = [...new Set([...BROAD_QUERIES, ...entries.flatMap(queriesFor)])];
  console.log(`[collab-news] コラボ ${entries.length}件(うちUT ${entries.length - config.entries.length}件) / 検索 ${queries.length}回`);

  const items = new Map();
  let failed = 0;
  for (const q of queries) {
    try {
      for (const it of await fetchRss(q)) if (!items.has(it.url)) items.set(it.url, it);
    } catch (err) {
      failed += 1;
      console.log(`[collab-news] 検索失敗「${q}」: ${err.message}`);
    }
    await sleep(REQUEST_DELAY_MS);
  }
  if (failed === queries.length) throw new Error('ニュース検索がすべて失敗しました');
  const rows = newsRowsFromItems([...items.values()], entries);
  console.log(`[collab-news] 記事 ${items.size}件 → 発売日つき ${rows.length}件(失敗した検索 ${failed}回)`);
  for (const r of rows.sort((a, b) => (a.release_date < b.release_date ? 1 : -1))) {
    console.log(`  ${r.brand} ${r.release_date} ${r.collab_label}(記事${r.articles.length}件) 例(${String(r.articles[0].published_at).slice(0, 10)}): ${r.articles[0].title.slice(0, 70)}`);
  }
  if (dryRun) {
    console.log('[collab-news] DRY_RUN: 書き込みはしません');
    return;
  }
  const { data: existing, error } = await supabase.from('collab_news').select('brand, collab_key, release_date, articles, article_count, first_seen_at');
  if (error) throw error;
  const byId = new Map(existing.map((r) => [`${r.brand}|${r.collab_key}|${r.release_date}`, r]));
  const now = new Date().toISOString();
  const upserts = rows.map((r) => mergeNewsRow(byId.get(`${r.brand}|${r.collab_key}|${r.release_date}`), r, now));
  for (let i = 0; i < upserts.length; i += 500) {
    const { error: upErr } = await supabase.from('collab_news').upsert(upserts.slice(i, i + 500), { onConflict: 'brand,collab_key,release_date' });
    if (upErr) throw upErr;
  }
  console.log(`[collab-news] ${upserts.length}件を記録しました`);
}

main().catch((err) => {
  console.error(`[collab-news] 失敗: ${err.message}`);
  process.exit(1);
});
