import test from 'node:test';
import assert from 'node:assert/strict';
import { extractReleaseDates, mentionsBrand, containsTerm, normalizeText, utEntriesFromLines, parseRss, newsRowsFromItems, mergeNewsRow } from './collab-news-lib.mjs';

test('見出しの発売日を読む(年は記事の日付から)', () => {
  assert.deepEqual(extractReleaseDates('売切れ注意！GU×アニメ「ジョジョ」コラボ、いよいよ12月11日発売ーオンラインは早朝7時15分から', '2026-12-10T09:30:03Z'), ['2026-12-11']);
  assert.deepEqual(extractReleaseDates('ミッフィー×ユニクロ「UT」コラボ新作が12．14発売！', '2026-12-12T01:00:00Z'), ['2026-12-14']);
  assert.deepEqual(extractReleaseDates('ユニクロとTheoryがコラボ！新しいダウンが2027年1月1日発売', '2026-12-10T22:00:00Z'), ['2027-01-01']);
  assert.deepEqual(extractReleaseDates('「Uniqlo and Theory」コラボダウンはバイカラー！【1月1日発売】', '2026-12-10T02:00:00Z'), ['2027-01-01']);
  assert.deepEqual(extractReleaseDates('GU×ちいかわ、コラボアイテムが本日11月20日から販売開始', '2026-11-20T08:00:00Z'), ['2026-11-20']);
  assert.deepEqual(extractReleaseDates('元日発売のコラボ', '2026-12-20T00:00:00Z'), ['2027-01-01']);
});

test('発売と結びつかない日付・昔の日付・予約は使わない', () => {
  assert.deepEqual(extractReleaseDates('GU×『ONE PIECE』コラボアイテムが5月3日発売', '2026-12-13T09:49:08Z'), []);
  assert.deepEqual(extractReleaseDates('12月5日に公開されたドキュメンタリー', '2026-12-11T00:00:00Z'), []);
  assert.deepEqual(extractReleaseDates('12月1日から予約開始、12月18日発売', '2026-11-30T00:00:00Z'), ['2026-12-18']);
  assert.deepEqual(extractReleaseDates('12月1日予約開始', '2026-11-30T00:00:00Z'), []);
  assert.deepEqual(extractReleaseDates('ユニクロ×マリメッコ 2020年秋冬コレクションが11月27日より発売！', '2026-11-20T00:00:00Z'), []);
  assert.deepEqual(extractReleaseDates('2025年秋冬コレクション第一弾が7月18日（金）発売！', '2025-07-10T00:00:00Z'), ['2025-07-18']);
});

test('ブランドの判定(GUCCI は GU にしない)', () => {
  assert.equal(mentionsBrand('GU×ちいかわ', 'gu'), true);
  assert.equal(mentionsBrand('GUCCIの新作', 'gu'), false);
  assert.equal(mentionsBrand('ジーユーとジョジョ', 'gu'), true);
  assert.equal(mentionsBrand('ミッフィー×ユニクロ「UT」', 'uniqlo'), true);
});

test('名前の一致(UNIQLO U と UNIQLO UT を分ける)', () => {
  assert.equal(containsTerm('UNIQLO UTの新作', 'Uniqlo U'), false);
  assert.equal(containsTerm('Uniqlo U 2027春夏', 'Uniqlo U'), true);
  assert.equal(containsTerm('ユニクロとJW ANDERSON', 'JW ANDERSON'), true);
  assert.equal(containsTerm('UNIQLO and JW ANDERSON、12月11日発売', 'JW ANDERSON'), true);
  assert.equal(containsTerm('JW ANDERSON COLLECTION', 'JW ANDERSON'), true);
  assert.equal(containsTerm('ユニクロ「UNIQLO:C」新作', 'UNIQLO : C'), true);
  assert.equal(containsTerm('UNIQLOUTの新作', 'Uniqlo U'), false);
});

test('UT のライン名から探す名前を作る', () => {
  const e = utEntriesFromLines(['ミッフィー イン ブルーム（UT）', 'ミッフィー サマータイム（UT）', 'UNIQLO : C', 'mofusand（UT)', 'ONE PIECE（UT）']);
  assert.equal(e.length, 3);
  assert.deepEqual(e.find((x) => x.match_lines.includes('ONE PIECE（UT）')).terms, ['ONE PIECE']);
  const miffy = e.find((x) => x.terms[0] === 'ミッフィー');
  assert.deepEqual(miffy.match_lines, ['ミッフィー イン ブルーム（UT）', 'ミッフィー サマータイム（UT）']);
});

test('RSS を読み、記事をコラボと発売日に結ぶ', () => {
  const xml = `<rss><channel><item><title>売切れ注意！GU×アニメ「ジョジョ」コラボ、いよいよ12月11日発売 - インサイド</title><link>https://news.google.com/rss/articles/x?oc=5</link><pubDate>Thu, 10 Dec 2026 09:30:03 GMT</pubDate><source url="https://www.inside-games.jp">インサイド</source></item></channel></rss>`;
  const items = parseRss(xml);
  assert.equal(items[0].title, '売切れ注意！GU×アニメ「ジョジョ」コラボ、いよいよ12月11日発売');
  const rows = newsRowsFromItems(items, [{ brand: 'gu', key: 'jojo', label: 'ジョジョの奇妙な冒険', terms: ['ジョジョ'], match_lines: [], match_names: ['ジョジョ'] }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].release_date, '2026-12-11');
  const merged = mergeNewsRow({ articles: rows[0].articles, first_seen_at: '2026-12-10T00:00:00Z', article_count: 1 }, rows[0], '2026-12-14T00:00:00Z');
  assert.equal(merged.articles.length, 1);
  assert.equal(merged.first_seen_at, '2026-12-10T00:00:00Z');
});

test('年の書かれていない、記事の46日以上先の発売日だけの行は捨てる', () => {
  const entries = [{ brand: 'gu', key: 'peanuts', label: 'ピーナッツ', terms: ['スヌーピー'], match_lines: [], match_names: [] }];
  const far = [{ title: '【GU】「スヌーピー」新作コレクションが2月7日発売', source: 'A', url: 'https://a.example/1', published_at: '2026-12-11T00:00:00Z' }];
  assert.equal(newsRowsFromItems(far, entries).length, 0);
  const near = [...far, { title: 'GU「スヌーピー」新作、2月7日発売へ', source: 'B', url: 'https://b.example/2', published_at: '2027-01-20T00:00:00Z' }];
  const rows = newsRowsFromItems(near, entries);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].release_date, '2027-02-07');
  assert.equal(rows[0].articles.length, 2);
  assert.equal('near' in rows[0], false);
  const withYear = [{ title: 'GU「スヌーピー」コラボが2027年2月7日発売', source: 'C', url: 'https://c.example/3', published_at: '2026-12-11T00:00:00Z' }];
  assert.equal(newsRowsFromItems(withYear, entries).length, 1);
});

test('年つきの日付の中の月日を、別の発売日として読まない', () => {
  assert.deepEqual(extractReleaseDates('GU「スヌーピー」コラボが2027年12月20日発売', '2026-12-01T00:00:00Z'), ['2027-12-20']);
  assert.deepEqual(extractReleaseDates('ユニクロとTheoryがコラボ！新しいダウンが2027年1月1日発売', '2026-12-10T00:00:00Z'), ['2027-01-01']);
});

test('「2000円」のような値段を年として読まない', () => {
  assert.deepEqual(extractReleaseDates('GU×ちいかわ、12月11日発売！全品2000円以下', '2026-12-10T00:00:00Z'), ['2026-12-11']);
  assert.deepEqual(extractReleaseDates('ユニクロ×マリメッコ 2020AWコレクション、11月27日発売', '2026-11-20T00:00:00Z'), []);
});
