// 公開ページの実物点検(.github/workflows/page-check.yml から毎回走る)。
// キャッシュを避けて公開ページをスマホ幅(390px)で開き、次を確かめる。1つでも外れたら失敗し、to-claude のIssueを立てる。
//  1. 公開されている app.js の版が、このコミットの docs/index.html と同じか(デプロイ・キャッシュの取り残し)
//  2. Museのチラシ(muse-inbox/*.json)の商品が、公開ページの期間限定予想に全部取り込まれているか
//     (出ている／継続品で外した／期間限定に移った／期間外 のどれか。どれでもない商品があれば失敗)
//  3. 出ている期間限定予想の商品が、小物以外「その他」(GUは「グッズ・その他」)に落ちていないか(Issue #167)
//  4. 始まる前の予想を消していないか、終わった予想を出していないか(Issue #160)
//  4b. 開始日の切り替え(日本時間3時)のあとの巡回でも、期間限定に移っていない予想が無いか(取りこぼし。Issue #175)
//  5. スマホ幅で横にはみ出していないか、スクリプトのエラーが出ていないか
// 使い方: node page-check.mjs  (PAGE_URL で開く先を変えられる。結果は page-check-result.md に書く)
import { chromium } from 'playwright';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const BASE = process.env.PAGE_URL || 'https://ai-z-lab.github.io/uniqlo-gu-tracker/';
const WAIT_MINUTES = Number(process.env.WAIT_MINUTES || 8);
const expectedVersion = readFileSync(new URL('docs/index.html', root), 'utf8').match(/app\.js\?v=([\w.-]+)/)?.[1] ?? null;
const inboxes = Object.fromEntries(
  ['uniqlo', 'gu']
    .map((b) => [b, new URL(`muse-inbox/${b}.json`, root)])
    .filter(([, u]) => existsSync(u))
    .map(([b, u]) => [b, JSON.parse(readFileSync(u, 'utf8'))]),
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const keyOf = (it) => `${it.gender ?? ''}|${it.name}`;

async function openOnce(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message || e)));
  const url = `${BASE}?check&t=${Date.now()}`;
  await page.route('**/*', (route) => route.continue({ headers: { ...route.request().headers(), 'cache-control': 'no-cache', pragma: 'no-cache' } }));
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => window.__pageCheck, null, { timeout: 120000 });
  const result = await page.evaluate(() => ({
    check: window.__pageCheck,
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  await page.screenshot({ path: 'page-check.png', fullPage: false });
  await context.close();
  return { url, errors, ...result };
}

function evaluate(run) {
  const problems = [];
  const served = run.check.appVersion?.match(/v=([\w.-]+)/)?.[1] ?? null;
  if (expectedVersion && served !== expectedVersion) problems.push(`公開中の app.js の版が ${served}（このコミットは ${expectedVersion}）。デプロイかキャッシュが古い。`);
  for (const [brand, inbox] of Object.entries(inboxes)) {
    const shown = run.check.brands?.[brand];
    const want = (inbox.items ?? []).filter((it) => it.name && Number.isFinite(it.price));
    if (want.length === 0) continue;
    if (!shown) { problems.push(`${brand}: Museのチラシ ${want.length}品が公開ページに1つも取り込まれていない。`); continue; }
    const pageKeys = new Set(shown.items.map(keyOf));
    const missing = want.filter((it) => !pageKeys.has(keyOf(it)));
    if (missing.length) problems.push(`${brand}: Museのチラシにあって公開ページに無い商品 ${missing.length}品：${missing.slice(0, 10).map((it) => it.name).join('、')}`);
  }
  for (const [brand, b] of Object.entries(run.check.brands ?? {})) {
    const bad = b.items.filter((it) => it.status === 'shown' && it.category === b.fallback && !it.goods);
    if (bad.length) problems.push(`${brand}: ${b.tab}で「${b.fallback}」に入っている服 ${bad.length}品：${bad.map((it) => it.name).join('、')}`);
  }
  // 期間限定予想の出し分け(Issue #160)：始まる前の商品を消していないか、終わった商品を出していないか。
  for (const [brand, b] of Object.entries(run.check.brands ?? {})) {
    if (!b.today) continue;
    const hiddenEarly = b.items.filter((it) => (it.status === 'out_of_period' || it.status === 'arrived') && it.start && b.today < it.start);
    if (hiddenEarly.length) problems.push(`${brand}: 始まる前なのに消えている予想 ${hiddenEarly.length}品：${hiddenEarly.slice(0, 10).map((it) => it.name).join('、')}`);
    const shownLate = b.items.filter((it) => it.status === 'shown' && it.until && b.today > it.until);
    if (shownLate.length) problems.push(`${brand}: 終わったのに出ている予想 ${shownLate.length}品：${shownLate.slice(0, 10).map((it) => it.name).join('、')}`);
    // 開始日を迎えて、切り替え(日本時間3時)より後に巡回したのに、まだ予想のまま(期間限定に記録されていない)商品。
    const stuck = b.items.filter((it) => it.status === 'shown' && it.started && it.start && b.lastCrawlAt && new Date(b.lastCrawlAt) >= new Date(`${it.start}T03:00:00+09:00`));
    if (stuck.length) problems.push(`${brand}: 開始日の巡回のあとも期間限定に移っていない予想 ${stuck.length}品（取りこぼし）：${stuck.slice(0, 15).map((it) => `${it.name} ${it.price}円`).join('、')}`);
  }
  if (run.scrollWidth > run.innerWidth + 1) problems.push(`スマホ幅(390px)で横にはみ出している（幅 ${run.scrollWidth}px）。`);
  for (const e of run.errors) problems.push(`スクリプトのエラー：${e}`);
  return problems;
}

const browser = await chromium.launch();
let run, problems;
const deadline = Date.now() + WAIT_MINUTES * 60000;
try {
  for (;;) {
    try {
      run = await openOnce(browser);
      problems = evaluate(run);
    } catch (e) {
      run = null;
      problems = [`公開ページが開けない・中身が出ない：${e.message}`];
    }
    // デプロイ直後・チラシを置いた直後は、公開側(CDN・raw)が古いことがある。古いだけの間は待って開き直す。
    const onlyStale = problems.length > 0 && problems.every((p) => /版が|公開ページに(1つも|無い)|開けない/.test(p));
    if (!onlyStale || Date.now() > deadline) break;
    await sleep(60000);
  }
} finally {
  await browser.close();
}

const lines = [`# 公開ページの点検（${new Date().toISOString()}）`, '', `開いたURL: ${run?.url ?? BASE}`, ''];
if (run?.check?.brands) {
  for (const [brand, b] of Object.entries(run.check.brands)) {
    const count = (s) => b.items.filter((it) => it.status === s).length;
    const waiting = b.items.filter((it) => it.status === 'shown' && it.started).length;
    lines.push(`- ${brand} ${b.tab}（今日 ${b.today}・最終巡回 ${b.lastCrawlAt ?? 'なし'}）: 出ている ${count('shown')}（うち切り替え待ち ${waiting}）・継続品で外した ${count('continuing')}・期間限定に移った ${count('arrived')}・期間外 ${count('out_of_period')}`);
  }
  lines.push('');
}
lines.push(problems.length ? '## 見つかった問題' : '問題なし', ...problems.map((p) => `- ${p}`));
writeFileSync('page-check-result.md', lines.join('\n') + '\n');
console.log(lines.join('\n'));
process.exit(problems.length ? 1 : 0);
