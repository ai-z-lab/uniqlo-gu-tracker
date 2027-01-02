// 巡回で新しい期間限定・値下げが始まった日は、shared/notes.md にMuse宛ての確認依頼を自動で足す。
// Museは shared/notes.md を1日3回（8:30・13:43・21:13）読む。年末年始など火・金以外の臨時の入れ替えも、
// 人に言われなくてもMuseが確認できるようにする（2026-12-29、12/28の臨時の期間限定がMuseに伝わらなかった件）。
// 書き込み・pushに失敗しても巡回は成功扱い（警告だけ出す）。
import { execFileSync } from 'node:child_process';
import { readFileSync, appendFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { forecastArrivalGaps, arrivalHeading, buildArrivalNotice } from './forecast-arrival.mjs';
import { limitedRowsWithoutFlag, staleLimitedHeading, buildStaleLimitedNotice } from './listing-staleness.mjs';

const BRAND_LABEL = { uniqlo: 'UNIQLO', gu: 'GU' };
const WEEKDAY = ['日', '月', '火', '水', '木', '金', '土'];

export function jstDate(now = new Date()) {
  return new Date(now.getTime() + 9 * 3600_000).toISOString().slice(0, 10);
}

export function noticeHeading(date, brand) {
  return `## ${date} / 巡回（自動） → Muse / 確認依頼：${BRAND_LABEL[brand] ?? brand}の新しい期間限定・値下げ`;
}

function md(d) {
  if (!d) return '';
  const [, m, day] = d.split('-');
  return `${Number(m)}/${Number(day)}`;
}

// 前日の期間限定（商品＋終了日）に無かった期間限定を「新しい期間限定」とする。
// 号外のように、続いている期間限定の終了日が変わっただけのものも、確認の対象に入れる。
export function newLimitedRows(today, yesterday) {
  const key = (r) => `${r.product_id}|${r.limited_price_end_date ?? ''}`;
  const seen = new Set(yesterday.map(key));
  const out = new Map();
  for (const r of today) if (!seen.has(key(r)) && !out.has(key(r))) out.set(key(r), r);
  return [...out.values()];
}

// limited: 新しい期間限定、markdown: その日に始まった値下げ（first_markdown）
export function buildNotice(date, brand, { limited = [], markdown = [] }) {
  if (limited.length === 0 && markdown.length === 0) return null;
  const wd = new Date(`${date}T00:00:00Z`).getUTCDay();
  const irregular = wd !== 2 && wd !== 5;
  const byEnd = new Map();
  for (const r of [...limited].sort((a, b) => String(a.limited_price_end_date).localeCompare(String(b.limited_price_end_date)))) {
    const k = r.limited_price_end_date && r.limited_price_end_date < '2030-01-01' ? `${md(r.limited_price_end_date)}まで` : '終了日なし';
    byEnd.set(k, (byEnd.get(k) ?? 0) + 1);
  }
  const parts = [];
  if (limited.length) parts.push(`新しい期間限定${limited.length}件（${[...byEnd].map(([k, n]) => `${k}${n}`).join('・')}）`);
  if (markdown.length) parts.push(`値下げの始まり${markdown.length}件`);
  const names = [...new Set([...limited, ...markdown].map((r) => r.product_name).filter(Boolean))].slice(0, 5);
  return [
    noticeHeading(date, brand),
    `- ①変わったところ：${BRAND_LABEL[brand] ?? brand} ${parts.join('、')}（前日の記録に無かった商品・終了日）。`,
    `- ②内容：毎日の巡回が公式サイトから自動で記録した分（${md(date)}(${WEEKDAY[wd]})）。${irregular ? 'ふだんの入れ替え（火・金）以外の日なので臨時の入れ替え。' : ''}`,
    `- ③出典：公式サイト（巡回）。記録は Supabase price_events。`,
    `- ④見てほしい点：公開ページ（キャッシュを避けて開き直し）の「今日の変動」と「期間限定」「値下げ」に出ているか、価格・終了日が公式サイトと合っているか。主な商品：${names.length ? names.join('、') : 'なし'}。`,
    `- ⑤状態：未対応`,
  ].join('\n');
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const git = (...args) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// PostgREST は1回に1,000行までしか返さず、超えた分は黙って切り捨てる(docs/app.js の fetchAllPages と同じ理由)。
// build(from, to) で range を付けた問い合わせを作り、最後まで辿る。
export async function readAllRows(build, pageSize = 1000) {
  const out = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await build(from, from + pageSize - 1);
    if (error) throw error;
    out.push(...(data ?? []));
    if (!data || data.length < pageSize) return out;
  }
}

async function arrivalEntries(supabase, { date, since, current }) {
  const out = [];
  for (const brand of ['uniqlo', 'gu']) {
    // 期間限定に定価が入った疑いの行(一覧の切り替えの遅れ。listing-staleness.mjs)。
    if (!current.includes(staleLimitedHeading(date, brand))) {
      const todayRows = await readAllRows((a, b) => supabase.from('price_events')
        .select('product_id, product_name, event_type, price, price_type, limited_price_end_date')
        .eq('brand', brand).in('event_type', ['limited', 'first_limited']).is('limited_price_end_date', null)
        .gte('scraped_at', since.toISOString()).lt('scraped_at', new Date(since.getTime() + 24 * 3600_000).toISOString())
        .order('id', { ascending: true }).range(a, b));
      const stale = buildStaleLimitedNotice(date, brand, limitedRowsWithoutFlag(todayRows));
      if (stale) {
        console.log(`::warning title=stale-limited::${brand} 期間限定に定価の疑いがある行あり`);
        out.push(stale);
      }
    }
    if (current.includes(arrivalHeading(date, brand))) continue;
    const inboxPath = path.join(repoRoot, 'muse-inbox', `${brand}.json`);
    if (!existsSync(inboxPath)) continue;
    const inbox = JSON.parse(readFileSync(inboxPath, 'utf8'));
    const rows = await readAllRows((a, b) => supabase.from('price_events')
      .select('brand, product_id, event_type, product_name, gender, price, limited_price_end_date, scraped_at')
      .eq('brand', brand).gte('scraped_at', since.toISOString()).lt('scraped_at', new Date(since.getTime() + 24 * 3600_000).toISOString())
      .order('id', { ascending: true }).range(a, b));
    if (!rows.length) continue;
    const lineRows = await readAllRows((a, b) => supabase.from('product_lines').select('product_id, line_label')
      .eq('brand', brand).order('product_id', { ascending: true }).order('line_key', { ascending: true }).range(a, b));
    const lines = new Map();
    for (const r of lineRows ?? []) lines.set(r.product_id, [...(lines.get(r.product_id) ?? []), r.line_label]);
    const gaps = forecastArrivalGaps(brand, inbox, rows, { today: date, linesOf: (id) => lines.get(id) });
    const lastCrawlAt = rows.reduce((m, r) => (r.scraped_at > m ? r.scraped_at : m), '');
    const entry = buildArrivalNotice(date, brand, gaps, { lastCrawlAt: lastCrawlAt ? new Date(lastCrawlAt).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }) : null });
    if (entry) {
      console.log(`::warning title=forecast-arrival::${brand} 期間限定予想のうち${gaps.length}品が期間限定に記録されていない`);
      out.push(entry);
    }
  }
  return out;
}

export async function notifyMuse(supabase, { now = new Date(), push = process.env.GITHUB_ACTIONS === 'true' } = {}) {
  if (!supabase) return;
  // 価格の入れ替えは日本時間の3時前後。それより前の巡回は前日の続きなので見ない。
  if (new Date(now.getTime() + 9 * 3600_000).getUTCHours() < 3) return;
  const date = jstDate(now);
  const since = new Date(`${date}T00:00:00+09:00`);
  const prev = new Date(since.getTime() - 24 * 3600_000);
  const cols = 'brand, product_id, event_type, product_name, limited_price_end_date';
  const read = (from, to, types) => readAllRows((a, b) => supabase.from('price_events').select(cols)
    .gte('scraped_at', from.toISOString()).lt('scraped_at', to.toISOString())
    .in('event_type', types).order('id', { ascending: true }).range(a, b));
  const LIMITED = ['limited', 'first_limited'];
  const todayLimited = await read(since, new Date(since.getTime() + 24 * 3600_000), LIMITED);
  const prevLimited = await read(prev, since, LIMITED);
  const todayMarkdown = await read(since, new Date(since.getTime() + 24 * 3600_000), ['first_markdown']);
  const notesPath = path.join(repoRoot, 'shared', 'notes.md');
  if (push) {
    try { git('pull', '--rebase', '-q', 'origin', 'main'); } catch {}
  }
  const current = readFileSync(notesPath, 'utf8');
  const entries = [];
  for (const brand of ['uniqlo', 'gu']) {
    if (current.includes(noticeHeading(date, brand))) continue;
    const mine = (rows) => rows.filter((r) => r.brand === brand);
    // 前日の記録が無い（巡回が止まっていた）ときは、全部が新しく見えるので期間限定は比べない。
    if (mine(prevLimited).length === 0 && mine(todayMarkdown).length === 0) continue;
    const entry = buildNotice(date, brand, {
      limited: mine(prevLimited).length ? newLimitedRows(mine(todayLimited), mine(prevLimited)) : [],
      markdown: mine(todayMarkdown),
    });
    if (entry) entries.push(entry);
  }
  // 期間限定予想の取りこぼしの点検(Issue #175)。開始日を迎えたのに今日の巡回で期間限定に記録されていない予想の商品。
  try {
    entries.push(...(await arrivalEntries(supabase, { date, since, current })));
  } catch (err) {
    console.log(`::warning title=forecast-arrival::期間限定予想の点検に失敗: ${err?.message ?? err}`);
  }
  if (entries.length === 0) return;
  appendFileSync(notesPath, `\n---\n\n${entries.join('\n\n')}\n`);
  console.log(`::notice title=muse-notify::shared/notes.md にMuse宛ての確認依頼を${entries.length}件追加`);
  if (!push) return;
  const id = ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com'];
  git(...id, 'commit', '-q', '-m', `巡回：${date}の新しい期間限定・値下げをMuseに確認依頼`, '--', 'shared/notes.md');
  for (let i = 0; i < 2; i++) {
    try { git('push', '-q', 'origin', 'HEAD:main'); return; } catch (err) {
      if (i === 1) throw err;
      git(...id, 'pull', '--rebase', '-q', 'origin', 'main');
    }
  }
}
