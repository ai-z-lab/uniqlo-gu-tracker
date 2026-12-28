// アプリ・データ・DBを変える変更には、同じブランチで shared/notes.md に
// Muse宛ての確認依頼（「## YYYY-MM-DD / Claude → Muse / 確認依頼：…」）を入れる。
// 12/22〜12/27の6件の変更（#143 #144 #147 #152 #153 #156）で依頼がIssueのコメントだけになり、
// Museの確認が12/17で止まっていた件の再発防止（2026-12-29）。
// main との差分を見るので、main の上（差分なし）では何も検査しない。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

// Museに見てもらう対象：公開ページ（docs/）、巡回・書き出し（scripts/ のテスト以外）、DB（supabase/）、設定（config/）
export function needsMuseRequest(file) {
  if (/^scripts\/(fixtures\/|.*\.test\.mjs$|package(-lock)?\.json$)/.test(file)) return false;
  return /^(docs|scripts|supabase|config)\//.test(file);
}

export function hasMuseRequest(notesDiff) {
  return /^\+## \d{4}-\d{2}-\d{2} \/ Claude → Muse \/ 確認依頼/m.test(notesDiff);
}

function baseRef() {
  for (const ref of ['origin/main', 'main']) {
    try { return git('merge-base', 'HEAD', ref); } catch {}
  }
  return null;
}

test('needsMuseRequest：対象と対象外', () => {
  assert.equal(needsMuseRequest('docs/app.js'), true);
  assert.equal(needsMuseRequest('scripts/migrate.mjs'), true);
  assert.equal(needsMuseRequest('supabase/migrations/0014.sql'), true);
  assert.equal(needsMuseRequest('scripts/original-price.test.mjs'), false);
  assert.equal(needsMuseRequest('scripts/fixtures/a.json'), false);
  assert.equal(needsMuseRequest('muse-inbox/uniqlo.json'), false);
  assert.equal(needsMuseRequest('README.md'), false);
});

test('アプリ・データを変えたら、同じブランチで shared/notes.md にMuse宛ての確認依頼がある', (t) => {
  let base;
  try { base = baseRef(); } catch {}
  if (!base) { t.skip('git の main が見つからないので省略'); return; }
  // コミット済み＋作業中の変更をまとめて main と比べる
  const changed = git('diff', '--name-only', base).split('\n').filter(Boolean);
  const targets = changed.filter(needsMuseRequest);
  if (targets.length === 0) return;
  const notesDiff = git('diff', base, '--', 'shared/notes.md');
  assert.ok(
    hasMuseRequest(notesDiff),
    `アプリ・データを変えています（${targets.join(', ')}）。同じブランチで shared/notes.md の末尾に「## YYYY-MM-DD / Claude → Muse / 確認依頼：<件名>」を足してください（IssueのコメントだけではMuseに届きません）。`,
  );
});
