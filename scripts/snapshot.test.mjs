import { test } from 'node:test';
import assert from 'node:assert/strict';
import { snapshotUsable, snapshotEvents, snapshotOlder } from '../docs/snapshot.mjs';

const built = '2026-12-29T04:00:00+00:00';
const snap = {
  built_at: built,
  events_since: '2026-11-23T04:00:00+00:00',
  older_before: '2026-11-26T04:00:00+00:00',
  latest_scraped_at: '2026-12-29T02:34:37.109+00:00',
  payload: {
    v: 1,
    events: {
      m: [['ヒートテックソックス', 'uniqlo', 'women', 'インナー', 'https://e/1', 'https://i/1']],
      s: [null, { colors: [{ code: '09' }] }],
      r: [
        ['uniqlo-1-00', 0, 'limited', 390, 590, 'JPY', 'member', 'in_stock', 3, '2026-12-29T02:34:37.109+00:00', '2026-12-31', 'color', 1],
        ['uniqlo-1-00', 0, 'normal', 590, 590, 'JPY', null, 'in_stock', 5, '2026-11-23T10:00:00+00:00', null, null, 0],
      ],
    },
    older: {
      m: [['ヒートテックソックス', 'uniqlo', 'women', 'インナー']],
      s: [null],
      r: [
        ['uniqlo-1-00', 0, 'markdown', 490, 590, 'JPY', null, '2026-10-01T00:00:00+00:00', null, null, 0],
        ['uniqlo-1-00', 0, 'normal', 590, 590, 'JPY', null, '2026-11-25T00:00:00+00:00', null, null, 0],
      ],
    },
  },
};

test('表と同じ列の行に戻る', () => {
  const since = '2026-11-24T00:00:00+00:00';
  const ev = snapshotEvents(snap, since);
  assert.equal(ev.length, 1); // 11/23 は区切りより前なので落ちる
  assert.deepEqual(ev[0], {
    product_id: 'uniqlo-1-00', product_name: 'ヒートテックソックス', brand: 'uniqlo', gender: 'women', category: 'インナー',
    event_type: 'limited', url: 'https://e/1', price: 390, list_price: 590, currency: 'JPY', price_type: 'member',
    stock_status: 'in_stock', in_stock_size_count: 3, scraped_at: '2026-12-29T02:34:37.109+00:00',
    limited_price_end_date: '2026-12-31', scope_kind: 'color', scope_detail: { colors: [{ code: '09' }] }, image_url: 'https://i/1',
  });
  const old = snapshotOlder(snap, since);
  assert.equal(old.length, 1); // 11/25 は区切り以降なので落ちる
  assert.equal(old[0].event_type, 'markdown');
  assert.equal(old[0].scope_detail, null);
  assert.equal(old[0].category, 'インナー');
});

test('使ってよいのは、最新の記録が同じで、作ってから2日以内、区切りが範囲内のとき', () => {
  const now = new Date('2026-12-29T05:00:00Z').getTime();
  const historySince = new Date(now - 35 * 86400000).toISOString();
  const ok = { liveLatest: '2026-12-29T02:34:37.109Z', now, historySince };
  assert.equal(snapshotUsable(snap, ok), true);
  assert.equal(snapshotUsable(snap, { ...ok, liveLatest: '2026-12-29T03:00:00Z' }), false); // 巡回中・作り損ね
  const later = now + 48 * 3600000;
  assert.equal(snapshotUsable(snap, { ...ok, now: later, historySince: new Date(later - 35 * 86400000).toISOString() }), false);
  assert.equal(snapshotUsable({ ...snap, payload: { v: 2 } }, ok), false);
  assert.equal(snapshotUsable(null, ok), false);
});
