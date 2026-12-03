// 値下げ履歴の書き出し(Issue #92)。Muse が毎日読めるよう、全期間の価格の
// 記録を商品ごとに「変わった点」だけへ縮め、ブランドごとの JSON にまとめる。
// 置き場所は Supabase Storage の公開バケット(scrape.mjs の exportForMuse)。
//
// ここは DB にも通信にも触れない純粋な関数だけにして、テストで確かめる。

export const EXPORT_BUCKET = 'muse-export';
export const EXPORT_VERSION = 1;

// 公開ページ(docs/app.js)と同じ数え方で「何段階目」「期間限定何回目」を出す。
// 公開ページは直近35日の記録で数えているので、ここも同じ窓で数える。
export const STAGE_WINDOW_DAYS = 35;

const MARKDOWN_EVENT_TYPES = new Set(['first_markdown', 'markdown']);
const LIMITED_EVENT_TYPES = new Set(['first_limited', 'limited']);
const MARKDOWN_SEQUENCE_TYPES = new Set([...MARKDOWN_EVENT_TYPES, 'price_up']);

// 日本時間の "2026-12-03T03:12" 形式。秒以下は要らない。
const jstFormatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Tokyo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function jstMinute(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return jstFormatter.format(d).replace(' ', 'T');
}

function priceStagePoints(history, eventTypes) {
  const points = [];
  for (const row of history) {
    if (eventTypes && !eventTypes.has(row.event_type)) continue;
    const last = points[points.length - 1];
    if (!last || last.price !== row.price) points.push({ price: row.price, event_type: row.event_type });
  }
  return points;
}

// docs/app.js の markdownStagePoints / markdownStageCount と同じ。値上げで
// 系列を数え直し、値上げから始まった系列の先頭は段階に数えない。
export function markdownStageCount(history) {
  const points = priceStagePoints(history, MARKDOWN_SEQUENCE_TYPES);
  let start = 0;
  for (let i = 1; i < points.length; i++) if (points[i].price > points[i - 1].price) start = i;
  const current = points.slice(start);
  const risen = start > 0 || current[0]?.event_type === 'price_up';
  return current.length - (risen ? 1 : 0);
}

// docs/app.js の limitedPeriods と同じ区切り(終了日が変われば別の周期)。
export function limitedPeriodCount(history) {
  let count = 0;
  let current = null;
  for (const row of history) {
    if (!LIMITED_EVENT_TYPES.has(row.event_type)) continue;
    const endDate = row.limited_price_end_date || null;
    const same =
      current &&
      (current.endDate !== null || endDate !== null ? current.endDate === endDate : current.price === row.price);
    if (same) continue;
    count += 1;
    current = { endDate, price: row.price };
  }
  return count;
}

export function stageLabel(history) {
  const latest = history[history.length - 1];
  if (!latest) return null;
  if (MARKDOWN_EVENT_TYPES.has(latest.event_type)) {
    const n = markdownStageCount(history);
    return n === 0 ? '値上げ後' : `${n}段階目`;
  }
  if (LIMITED_EVENT_TYPES.has(latest.event_type)) return `期間限定${limitedPeriodCount(history)}回目`;
  return '値上げ';
}

// 毎日同じ値の行が書かれるので、価格・種類・範囲(対象の色・サイズまで)・終了日の
// どれかが変わった行だけを残す。
const CHANGE_KEYS = ['price', 'list_price', 'event_type', 'price_type', 'scope_kind', 'limited_price_end_date'];

// jsonb はキーの順が揃って返るが、念のため順に依らない形で比べる。
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function changeOf(row) {
  return {
    at: jstMinute(row.scraped_at),
    event_type: row.event_type ?? null,
    price: row.price,
    list_price: row.list_price ?? null,
    price_type: row.price_type ?? null,
    scope_kind: row.scope_kind ?? null,
    limited_end_date: row.limited_price_end_date ?? null,
    scope_detail: row.scope_detail ?? null,
  };
}

export function changePoints(history) {
  const out = [];
  let prev = null;
  for (const row of history) {
    const changed =
      !prev ||
      CHANGE_KEYS.some((k) => (row[k] ?? null) !== (prev[k] ?? null)) ||
      stableJson(row.scope_detail) !== stableJson(prev.scope_detail);
    if (changed) out.push(changeOf(row));
    prev = row;
  }
  return out;
}

// 最新の行に値が無いとき(値上げの見回りの行は写真を持たない等)は、さかのぼって
// 最後に分かっていた値を使う。公開ページの photoUrlOf と同じ考え方。
function lastKnown(history, key) {
  for (let i = history.length - 1; i >= 0; i--) if (history[i][key]) return history[i][key];
  return null;
}

function byTime(a, b) {
  return String(a.scraped_at).localeCompare(String(b.scraped_at)) || (a.id ?? 0) - (b.id ?? 0);
}

// rows: price_events の行(全期間)。extras: product_id ごとの補足。
//   lines: Map<id, string[]>, flags: Map<id, string[]>, attributes: Map<id, {composition, colors}>
// 戻り値: { uniqlo: {...}, gu: {...} } — そのまま JSON にして置く。
export function buildMuseExport(rows, extras = {}, now = new Date()) {
  const { lines = new Map(), flags = new Map(), attributes = new Map() } = extras;
  const stageSince = new Date(now.getTime() - STAGE_WINDOW_DAYS * 24 * 3600 * 1000).toISOString();
  const byProduct = new Map();
  for (const row of rows) {
    if (!row?.product_id) continue;
    if (!byProduct.has(row.product_id)) byProduct.set(row.product_id, []);
    byProduct.get(row.product_id).push(row);
  }

  const brands = {};
  for (const [productId, history] of byProduct) {
    history.sort(byTime);
    const latest = history[history.length - 1];
    const brand = latest.brand;
    if (brand !== 'uniqlo' && brand !== 'gu') continue;
    const recent = history.filter((r) => String(r.scraped_at) >= stageSince);
    const attr = attributes.get(productId);
    brands[brand] ??= [];
    brands[brand].push({
      product_id: productId,
      name: lastKnown(history, 'product_name'),
      gender: lastKnown(history, 'gender'),
      category: lastKnown(history, 'category'),
      url: lastKnown(history, 'url'),
      image_url: lastKnown(history, 'image_url'),
      lines: lines.get(productId) ?? [],
      flags: flags.get(productId) ?? [],
      composition: attr?.composition ?? null,
      colors: attr?.colors ?? [],
      first_seen: jstMinute(history[0].scraped_at),
      last_seen: jstMinute(latest.scraped_at),
      current: {
        ...changeOf(latest),
        stage: recent.length > 0 ? stageLabel(recent) : null,
      },
      changes: changePoints(history),
    });
  }

  const generatedAt = now.toISOString();
  const out = {};
  for (const [brand, products] of Object.entries(brands)) {
    products.sort((a, b) => String(b.last_seen).localeCompare(String(a.last_seen)) || a.product_id.localeCompare(b.product_id));
    out[brand] = {
      version: EXPORT_VERSION,
      brand,
      generated_at: generatedAt,
      generated_at_jst: jstMinute(generatedAt),
      product_count: products.length,
      products,
    };
  }
  return out;
}
