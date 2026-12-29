import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchAllPages } from '../docs/paged-fetch.mjs';

// 0..n-1 の数を持つ表。withCount のときだけ count を返す。呼ばれたページと同時実行数を記録する。
function fakeTable(n, { pageSize = 10, failAt = null, countable = true } = {}) {
  const calls = [];
  let running = 0;
  let maxRunning = 0;
  const fetchPage = async (from, withCount) => {
    calls.push(from);
    running++;
    maxRunning = Math.max(maxRunning, running);
    await new Promise((r) => setTimeout(r, 2));
    running--;
    if (from === failAt) return { data: null, error: { message: 'boom' } };
    const data = [];
    for (let i = from; i < Math.min(n, from + pageSize); i++) data.push(i);
    return { data, error: null, count: withCount && countable ? n : null };
  };
  return { fetchPage, calls, stats: () => ({ maxRunning }) };
}

test('行数が分かれば、残りのページを並行して読み、順番どおりにつなぐ', async () => {
  const t = fakeTable(95);
  const res = await fetchAllPages(t.fetchPage, { pageSize: 10, concurrency: 4, maxRows: 1000 });
  assert.equal(res.error, null);
  assert.deepEqual(res.rows, Array.from({ length: 95 }, (_, i) => i));
  assert.equal(res.total, 95);
  assert.equal(res.truncated, false);
  assert.equal(t.calls.length, 10); // 0〜90 の10ページ、重複なし
  assert.ok(t.stats().maxRunning <= 4);
});

test('ちょうどページの倍数のときも重複・抜けなし', async () => {
  const t = fakeTable(40);
  const res = await fetchAllPages(t.fetchPage, { pageSize: 10, concurrency: 6 });
  assert.deepEqual(res.rows, Array.from({ length: 40 }, (_, i) => i));
});

test('1ページ以内', async () => {
  const t = fakeTable(7);
  const res = await fetchAllPages(t.fetchPage, { pageSize: 10 });
  assert.deepEqual(res.rows, [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(t.calls.length, 1);
});

test('行数が分からないときは順に読む(以前と同じ)', async () => {
  const t = fakeTable(35, { countable: false });
  const res = await fetchAllPages(t.fetchPage, { pageSize: 10, concurrency: 2 });
  assert.deepEqual(res.rows, Array.from({ length: 35 }, (_, i) => i));
});

test('上限で止め、truncated を立てる', async () => {
  const t = fakeTable(100);
  const res = await fetchAllPages(t.fetchPage, { pageSize: 10, maxRows: 50 });
  assert.equal(res.rows.length, 50);
  assert.equal(res.truncated, true);
});

test('途中のページが失敗したらエラーを返す', async () => {
  const t = fakeTable(60, { failAt: 30 });
  const res = await fetchAllPages(t.fetchPage, { pageSize: 10 });
  assert.equal(res.rows, null);
  assert.equal(res.error.message, 'boom');
});

test('読んでいる間に行が増えても、最後まで読む', async () => {
  let n = 30;
  const calls = [];
  const fetchPage = async (from, withCount) => {
    calls.push(from);
    const count = n;
    if (from === 0) n = 45; // count を返した後に増えた
    const data = [];
    for (let i = from; i < Math.min(n, from + 10); i++) data.push(i);
    return { data, error: null, count: withCount ? count : null };
  };
  const res = await fetchAllPages(fetchPage, { pageSize: 10, concurrency: 3 });
  assert.deepEqual(res.rows, Array.from({ length: 45 }, (_, i) => i));
});
