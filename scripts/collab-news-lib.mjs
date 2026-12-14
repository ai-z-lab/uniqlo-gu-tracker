// コラボの発売日をニュースの見出しから読む(collab_news)。純粋な関数だけを置く。
//
// 見出しに「12月11日発売」「12.14発売」「1月1日(金)発売」のように日付と「発売」が並んでいる
// ものだけを使う。日付の無い見出しや、予約開始だけの見出しは使わない(推定で埋めない)。

// 見比べ用に揃える: 全角半角をそろえ、大文字にし、空白と記号を外す。
const SEPARATORS = /[\s・･:：'’"“”「」『』【】()（）\[\]〈〉《》.,、。!！?？＆&\/\\=＝_~〜-]/g;

export function normalizeText(s) {
  return String(s ?? '')
    .normalize('NFKC')
    .toUpperCase()
    .replace(SEPARATORS, '');
}

// 記号・空白を詰めた文字列と、各文字の前に区切り(空白・記号)があったか。
function compactWithGaps(text) {
  const spaced = String(text ?? '').normalize('NFKC').toUpperCase().replace(SEPARATORS, ' ');
  let compact = '';
  const gap = [];
  let pending = true;
  for (const ch of spaced) {
    if (/\s/.test(ch)) {
      pending = true;
      continue;
    }
    for (let k = 0; k < ch.length; k++) gap.push(k === 0 ? pending : false);
    compact += ch;
    pending = false;
  }
  gap.push(true);
  return { compact, gap };
}

// 見出し(そのままの文)に名前が出ているか。英字で終わる(始まる)名前は、すぐ隣が英字
// なら別の語とみなす(UNIQLO U と UNIQLO UT など)。間に空白や記号があれば別の語として
// 扱うので、「UNIQLO and JW ANDERSON」の JW ANDERSON は見つかる。
export function containsTerm(text, term) {
  const t = normalizeText(term);
  if (!t) return false;
  const { compact, gap } = compactWithGaps(text);
  let from = 0;
  for (;;) {
    const i = compact.indexOf(t, from);
    if (i < 0) return false;
    const j = i + t.length;
    const okBefore = !/[A-Z0-9]/.test(t[0]) || gap[i] || !/[A-Z]/.test(compact[i - 1] ?? '');
    const okAfter = !/[A-Z0-9]/.test(t[t.length - 1]) || gap[j] || !/[A-Z]/.test(compact[j] ?? '');
    if (okBefore && okAfter) return true;
    from = i + 1;
  }
}

// 見出しがそのブランドの話か。GU は GUCCI などと区別するため前後が英字でないこと。
export function mentionsBrand(title, brand) {
  const t = String(title ?? '').normalize('NFKC').toUpperCase();
  if (brand === 'gu') return /ジーユー|(^|[^A-Z])GU([^A-Z]|$)/.test(t);
  return /ユニクロ|UNIQLO|(^|[^A-Z])UT([^A-Z]|$)/.test(t);
}

const DAY_MS = 86_400_000;
const jstDay = (ms) => new Date(ms + 9 * 3600_000).toISOString().slice(0, 10);
const isoOf = (y, m, d) => `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const validDate = (y, m, d) => {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};

// 年が書かれていない日付は、記事の日付にいちばん近い年にする。記事の30日前〜90日後に
// 入らないものは、昔の記事の再掲などとみなして使わない。
function resolveYear(m, d, pubMs) {
  const pubYear = Number(jstDay(pubMs).slice(0, 4));
  const pubDay = Date.parse(`${jstDay(pubMs)}T00:00:00Z`);
  let best = null;
  for (const y of [pubYear - 1, pubYear, pubYear + 1]) {
    if (!validDate(y, m, d)) continue;
    const diff = (Date.UTC(y, m - 1, d) - pubDay) / DAY_MS;
    if (diff < -30 || diff > 90) continue;
    if (!best || Math.abs(diff) < Math.abs(best.diff)) best = { y, diff };
  }
  return best ? isoOf(best.y, m, d) : null;
}

// 「発売」などの語の直前(12文字以内)にある日付だけを発売日とみなす。
const RELEASE_WORD = /(発売|販売開始|販売スタート|販売中|から販売|より販売|登場)/g;
const DATE_PATTERNS = [
  { re: /(\d{4})年(\d{1,2})月(\d{1,2})日/g, f: (m) => ({ y: +m[1], mo: +m[2], d: +m[3] }) },
  { re: /(\d{1,2})月(\d{1,2})日/g, f: (m) => ({ mo: +m[1], d: +m[2] }) },
  { re: /(?<![\d.\/])(\d{1,2})[.\/](\d{1,2})(?![\d.\/])/g, f: (m) => ({ mo: +m[1], d: +m[2] }) },
  { re: /(元日|元旦)/g, f: () => ({ mo: 1, d: 1 }) },
  { re: /(本日|今日)/g, f: () => ({ today: true }) },
  { re: /(明日|あす)/g, f: () => ({ tomorrow: true }) },
];

export function extractReleaseDates(title, publishedAt) {
  const text = String(title ?? '').normalize('NFKC');
  const pubMs = Date.parse(publishedAt);
  if (!Number.isFinite(pubMs)) return [];
  const dates = [];
  // 「2027年12月20日」の中の「12月20日」を、年のない日付として二重に読まない。
  const yearSpans = [...text.matchAll(DATE_PATTERNS[0].re)].map((m) => [m.index, m.index + m[0].length]);
  for (const p of DATE_PATTERNS) {
    for (const m of text.matchAll(p.re)) {
      if (p !== DATE_PATTERNS[0] && yearSpans.some(([a, b]) => m.index >= a && m.index < b)) continue;
      const end = m.index + m[0].length;
      const tail = text.slice(end, end + 14);
      RELEASE_WORD.lastIndex = 0;
      const w = RELEASE_WORD.exec(tail);
      if (!w) continue;
      // 日付と「発売」の間に別の日付があれば、その日付の方が発売日。
      if (/\d{1,2}月\d{1,2}日|\d{1,2}[.\/]\d{1,2}/.test(tail.slice(0, w.index))) continue;
      // 「予約」だけの話(予約開始・予約受付)は発売日ではない。
      if (/予約/.test(tail.slice(0, w.index))) continue;
      const v = p.f(m);
      let iso = null;
      if (v.today) iso = jstDay(pubMs);
      else if (v.tomorrow) iso = jstDay(pubMs + DAY_MS);
      else if (v.y) {
        if (!validDate(v.y, v.mo, v.d)) continue;
        iso = isoOf(v.y, v.mo, v.d);
        const diff = (Date.parse(`${iso}T00:00:00Z`) - Date.parse(`${jstDay(pubMs)}T00:00:00Z`)) / DAY_MS;
        if (diff < -60 || diff > 400) continue;
      } else iso = resolveYear(v.mo, v.d, pubMs);
      // 見出しに書かれた年(「2020年秋冬」「2024AW」など。「2000円」は年ではない)が発売日の年より前なら、昔の記事とみなす。
      const years = [...text.matchAll(/(20\d\d)(?=年|\s*(?:春夏|秋冬|SS|AW|FW)(?![A-Z]))/g)].map((y) => +y[1]);
      if (iso && years.length && Math.max(...years) < +iso.slice(0, 4)) continue;
      if (iso && !dates.includes(iso)) dates.push(iso);
    }
  }
  return dates.sort();
}

// UT のライン名(「ミッフィー イン ブルーム（UT）」など)から、見出しで探す名前を作る。
// 同じ名前で始まるライン(ミッフィーの別シリーズなど)は1つにまとめる。
export function utEntriesFromLines(labels) {
  const groups = new Map();
  for (const label of labels) {
    if (!/[（(]UT[)）]\s*$/.test(label)) continue;
    const base = label.replace(/[（(]UT[)）]\s*$/, '').trim();
    // 日本語の名前は最初の語で探す(ミッフィー イン ブルーム → ミッフィー)。英字だけの名前
    // (ONE PIECE など)は分けると別の語になるので、そのまま使う。
    const head = base.split(/[\s　「」]/)[0].trim();
    const japanese = /[\u3040-\u30ff\u4e00-\u9fff]/.test(head);
    const term = japanese && head.length >= 3 ? head : base;
    const key = `ut-${normalizeText(term)}`;
    const g = groups.get(key) ?? { brand: 'uniqlo', key, label: `${term}(UT)`, terms: [term], match_lines: [], match_names: [], ut: true };
    if (base !== term && !g.terms.includes(base)) g.terms.push(base);
    if (!g.match_lines.includes(label)) g.match_lines.push(label);
    groups.set(key, g);
  }
  return [...groups.values()];
}

const decodeEntities = (s) =>
  String(s ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&amp;/g, '&');

// Google ニュースの RSS を項目に分ける。
export function parseRss(xml) {
  const items = [];
  for (const m of String(xml ?? '').matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const body = m[1];
    const tag = (name) => body.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`))?.[1] ?? '';
    const sourceName = decodeEntities(tag('source')).trim();
    let title = decodeEntities(tag('title')).trim();
    // 末尾の「 - 媒体名」は見出しではないので外す。
    if (sourceName && title.endsWith(` - ${sourceName}`)) title = title.slice(0, -(sourceName.length + 3)).trim();
    const pub = Date.parse(decodeEntities(tag('pubDate')));
    items.push({
      title,
      url: decodeEntities(tag('link')).trim(),
      source: sourceName,
      published_at: Number.isFinite(pub) ? new Date(pub).toISOString() : null,
    });
  }
  return items;
}

const FAR_AHEAD_DAYS = 45;

// 記事 → (ブランド, コラボ, 発売日)ごとの行。
export function newsRowsFromItems(items, entries) {
  const rows = new Map();
  for (const item of items) {
    if (!item.published_at || !item.title) continue;
    const norm = normalizeText(item.title);
    const dates = extractReleaseDates(item.title, item.published_at);
    if (dates.length === 0) continue;
    for (const e of entries) {
      if (!mentionsBrand(item.title, e.brand)) continue;
      if (!e.terms.some((t) => containsTerm(item.title, t))) continue;
      for (const release_date of dates) {
        const id = `${e.brand}|${e.key}|${release_date}`;
        const row = rows.get(id) ?? {
          brand: e.brand,
          collab_key: e.key,
          collab_label: e.label,
          release_date,
          match_lines: e.match_lines ?? [],
          match_names: e.match_names ?? [],
          articles: [],
          near: false,
        };
        // 年の書かれていない日付が記事の46日以上先なら、古い記事が今の日付で載り直した
        // ものと見分けられない(2月7日の記事が12月に出て来年2月と読めてしまう)。
        // そういう記事だけの行は捨て、近い時期の記事が1本でもある行だけ残す。
        const ahead = (Date.parse(`${release_date}T00:00:00Z`) - Date.parse(`${jstDay(Date.parse(item.published_at))}T00:00:00Z`)) / DAY_MS;
        if (/20\d\d年/.test(item.title.normalize('NFKC')) || ahead <= FAR_AHEAD_DAYS) row.near = true;
        if (!row.articles.some((a) => normalizeText(a.title) === norm)) {
          row.articles.push({ title: item.title, source: item.source, url: item.url, published_at: item.published_at });
        }
        rows.set(id, row);
      }
    }
  }
  return [...rows.values()].filter((r) => r.near).map(({ near, ...r }) => r);
}

const MAX_ARTICLES = 8;

// 前の記録と合わせる。記事は見出しで重ねず、新しい順に最大8件。初めて見えた日は残す。
export function mergeNewsRow(existing, incoming, nowIso) {
  const all = [...(incoming.articles ?? []), ...(existing?.articles ?? [])];
  const seen = new Set();
  const articles = [];
  for (const a of all.sort((x, y) => (x.published_at < y.published_at ? 1 : -1))) {
    const k = normalizeText(a.title);
    if (seen.has(k)) continue;
    seen.add(k);
    articles.push(a);
  }
  return {
    ...incoming,
    articles: articles.slice(0, MAX_ARTICLES),
    article_count: Math.max(articles.length, existing?.article_count ?? 0),
    first_seen_at: existing?.first_seen_at ?? nowIso,
    last_seen_at: nowIso,
  };
}

export function queriesFor(entry) {
  const brandWord = entry.brand === 'gu' ? 'GU' : entry.ut ? 'ユニクロ UT' : 'ユニクロ';
  return [`${brandWord} ${entry.terms[0]} 発売`];
}
