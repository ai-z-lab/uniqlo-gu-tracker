// 新作・新色・近日販売予定の記録(product_releases)用。DBにもネットワークにも触れない。
//
// 公式の一覧APIの印(flagCodes)と、商品ごとの色・サイズの明細(l2s)の flags.productFlags から、
// 色ごとの行を作る。2026-12-14 に実際のAPIで確かめた形:
//  - 新作: { code: 'salesStart', name: '新作', effectiveTime: { start, end } }
//    start は UNIQLO が月曜 02:00、GU が月曜 05:00(日本時間)。サイトの「新作」表示はここから。
//  - 新色・新柄: { code: 'newSKU', ... } 形は新作と同じ。
//  - 再販: { code: 'reSale', name: '再販商品', effectiveTime: { start } }(GU)
//  - 先行販売: { code: 'preSales', ... }(UNIQLO)
//  - 近日販売予定: { code: 'comingSoon', name: '1月中旬販売予定',
//      nameWording: { flagWithTime: 'text_csoon_mid', substitutions: { month: '1月' } },
//      effectiveTime: { start, end } }  ← start は画面に出ていない時刻。発売日かどうかは未確認。
// 時刻はどれも秒(UNIX時間)。0 や欠けているときは「無い」とみなす。

import { productIdOfItem } from './regular-prices.mjs';
import { isOfficialImageUrl } from './product-image.mjs';

export const RELEASE_FLAGS = ['salesStart', 'newSKU', 'comingSoon', 'preSales', 'reSale'];

const JST_OFFSET_MS = 9 * 3600 * 1000;

// 秒のUNIX時間 → ISO文字列。0・欠け・おかしな値は null。
export function isoOfSeconds(sec) {
  const n = typeof sec === 'number' ? sec : Number(sec);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000).toISOString();
}

// ISO文字列 → 日本時間の日付(YYYY-MM-DD)。
export function jstDateOf(iso) {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return new Date(t + JST_OFFSET_MS).toISOString().slice(0, 10);
}

const PERIOD_BY_WORDING = { text_csoon_early: '上旬', text_csoon_mid: '中旬', text_csoon_late: '下旬' };

// 近日販売予定の印から「1月中旬」を取り出す。month は数字(1〜12)。読めなければ null。
export function parseComingSoon(flag) {
  if (!flag || flag.code !== 'comingSoon') return null;
  let month = null;
  let period = PERIOD_BY_WORDING[flag.nameWording?.flagWithTime] ?? null;
  const sub = flag.nameWording?.substitutions?.month;
  const subMatch = typeof sub === 'string' ? sub.match(/(\d{1,2})月/) : null;
  if (subMatch) month = Number(subMatch[1]);
  const nameMatch = typeof flag.name === 'string' ? flag.name.match(/(\d{1,2})月(上旬|中旬|下旬)/) : null;
  if (nameMatch) {
    month ??= Number(nameMatch[1]);
    period ??= nameMatch[2];
  }
  if (!month || month < 1 || month > 12 || !period) return null;
  return { month, period, label: `${month}月${period}` };
}

// 「1月」だけでは年が無い。見た日より前の月なら翌年(12月に見た「1月」は来年の1月)。
// 日付を推定するのではなく、公式の「○月」をカレンダー上の月に置くだけ。
export function resolveReleaseMonth(month, observedIso) {
  const day = jstDateOf(observedIso);
  if (!day || !month) return null;
  let year = Number(day.slice(0, 4));
  const observedMonth = Number(day.slice(5, 7));
  if (month < observedMonth) year += 1;
  return `${year}-${String(month).padStart(2, '0')}-01`;
}

function flagByCode(flags, code) {
  return (flags ?? []).find((f) => f?.code === code) ?? null;
}

function positivePrice(node) {
  const v = typeof node?.value === 'number' ? node.value : Number(node?.value);
  return Number.isFinite(v) && v > 0 && v < 1_000_000 ? Math.round(v) : null;
}

// 色ごとの行を作る。新作・新色・近日販売予定などの印が付いた色だけ(前からある色は入れない)。
// item: 一覧APIの1件 / l2sBody: l2s APIの返答 / detail: 商品詳細APIの result(無くてもよい)
// extra: { category, officialCategory, lines } — 呼び出し側が詳細から決めた分類
export function releaseRowsFromProduct({ brand, item, l2sBody, nowIso, extra = {} }) {
  const productId = productIdOfItem(brand, item);
  if (!productId) return [];
  const l2s = l2sBody?.result?.l2s ?? [];
  const prices = l2sBody?.result?.prices ?? {};
  const colorNames = new Map((item?.colors ?? []).map((c) => [c?.displayCode, c?.name ?? null]));
  const sizeNames = new Map((item?.sizes ?? []).map((s) => [s?.displayCode, s?.name ?? s?.displayCode ?? null]));
  const byColor = new Map();
  for (const l2 of l2s) {
    const color = l2?.color?.displayCode;
    if (!color) continue;
    const g = byColor.get(color) ?? { l2s: [] };
    g.l2s.push(l2);
    byColor.set(color, g);
  }

  const rows = [];
  for (const [color, { l2s: list }] of byColor) {
    // 同じ色のサイズ違いは同じ印を持つ。どれか1つに付いていれば、その色の印とみなす。
    const flagsOf = (code) => list.map((l2) => flagByCode(l2?.flags?.productFlags, code)).find(Boolean) ?? null;
    const salesStart = flagsOf('salesStart');
    const newSku = flagsOf('newSKU');
    const reSale = flagsOf('reSale');
    const preSales = flagsOf('preSales');
    const comingSoon = flagsOf('comingSoon');
    if (!salesStart && !newSku && !reSale && !preSales && !comingSoon) continue;

    const onSale = list.some((l2) => l2?.sales === true);
    const releaseFlag = salesStart ?? newSku ?? reSale;
    const releaseAt = releaseFlag ? isoOfSeconds(releaseFlag.effectiveTime?.start) : null;
    const kind =
      comingSoon && !onSale
        ? 'coming_soon'
        : salesStart
          ? 'new'
          : newSku
            ? 'new_color'
            : reSale
              ? 'resale'
              : comingSoon
                ? 'coming_soon'
                : 'pre_sales';
    const soon = parseComingSoon(comingSoon);

    let firstPrice = null;
    for (const l2 of list) {
      const p = positivePrice(prices?.[l2?.l2Id]?.guest?.base);
      if (p !== null) {
        firstPrice = p;
        break;
      }
    }
    const sizes = [...new Set(list.map((l2) => sizeNames.get(l2?.size?.displayCode) ?? l2?.size?.displayCode).filter(Boolean))];
    const itemCode = String(list[0]?.communicationCode ?? '').split('-')[0] || null;
    const imageNode = item?.images?.main?.[color];
    const imageUrl = typeof imageNode === 'string' ? imageNode : imageNode?.image;
    const flagsAll = list.flatMap((l2) => l2?.flags?.productFlags ?? []);

    rows.push({
      product_id: productId,
      color_code: color,
      brand,
      product_code: item.productId,
      item_code: itemCode,
      name: item.name ?? '',
      color_name: colorNames.get(color) ?? null,
      gender: item.genderName ?? null,
      category: extra.category ?? null,
      official_category: extra.officialCategory ?? null,
      lines: extra.lines ?? null,
      image_url: isOfficialImageUrl(imageUrl) ? imageUrl : null,
      sizes,
      release_kind: kind,
      release_date: jstDateOf(releaseAt),
      release_at: releaseAt,
      release_period_label: soon?.label ?? null,
      release_month: soon ? resolveReleaseMonth(soon.month, nowIso) : null,
      release_period: soon?.period ?? null,
      coming_soon_at: comingSoon ? isoOfSeconds(comingSoon.effectiveTime?.start) : null,
      coming_soon_first_seen_at: comingSoon ? nowIso : null,
      pre_sales_at: preSales ? isoOfSeconds(preSales.effectiveTime?.start) : null,
      first_price: firstPrice,
      first_price_at: firstPrice !== null ? nowIso : null,
      on_sale: onSale,
      online_only: flagsAll.some((f) => f?.code === 'onlineOnly'),
      limited_store: flagsAll.some((f) => f?.code === 'limitedStore'),
      first_seen_at: nowIso,
      last_seen_at: nowIso,
    });
  }
  return rows;
}

// 前の日までの行と今日の行を合わせる。最初に見えたこと(初めて見た日・初値・最初の予定)は
// 上書きしない。発売日は、一度記録した公式の開始時刻を残す(印が外れても消さない)。
export function mergeReleaseRow(existing, incoming) {
  if (!existing) return incoming;
  const keep = (k) => existing[k] ?? incoming[k] ?? null;
  return {
    ...incoming,
    // 詳細から取る分類は、今日取れなかったら前の値を使う。
    category: incoming.category ?? existing.category ?? null,
    official_category: incoming.official_category ?? existing.official_category ?? null,
    lines: incoming.lines ?? existing.lines ?? null,
    image_url: incoming.image_url ?? existing.image_url ?? null,
    // 発売済みの色が、別の日の一覧で近日販売予定に戻ることはない想定。戻って見えても、
    // 一度記録した発売の事実(種類・日時)は残す。
    release_kind: existing.release_at && incoming.release_kind === 'coming_soon' ? existing.release_kind : incoming.release_kind,
    release_at: keep('release_at'),
    release_date: keep('release_date'),
    // 予定の表示は最新のもの(「1月上旬」→「1月中旬」に変わることがある)。最初の予定は
    // 初めて見た日と一緒に残す。
    release_period_label: incoming.release_period_label ?? existing.release_period_label ?? null,
    release_month: incoming.release_month ?? existing.release_month ?? null,
    release_period: incoming.release_period ?? existing.release_period ?? null,
    coming_soon_at: incoming.coming_soon_at ?? existing.coming_soon_at ?? null,
    coming_soon_first_seen_at: keep('coming_soon_first_seen_at'),
    pre_sales_at: keep('pre_sales_at'),
    first_price: existing.first_price ?? incoming.first_price ?? null,
    first_price_at: existing.first_price != null ? existing.first_price_at : incoming.first_price_at,
    first_seen_at: existing.first_seen_at ?? incoming.first_seen_at,
  };
}
