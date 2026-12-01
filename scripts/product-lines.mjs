// コラボ・特別ラインの記録のための、DBにもネットワークにも触れない部分。
// 本体(scrape.mjs)から使い、ここだけ単体でテストできるようにしている。
import { productIdOfItem } from './regular-prices.mjs';

// 一覧APIの aggregations.tags の中で、ラインを表すグループ。
// special-collection = UNIQLO : C / UNIQLO U / JW ANDERSON など、ut = UTのコラボ。
export const LINE_TAG_GROUPS = ['special-collection', 'ut', 'collaboration'];

// aggregations.tags から、ラインごとの {group, value, label} を取り出す。
export function lineTagsFrom(tags) {
  const out = [];
  for (const g of tags ?? []) {
    if (!LINE_TAG_GROUPS.includes(g?.groupName)) continue;
    for (const v of g.values ?? []) {
      if (!v?.name) continue;
      out.push({ group: g.groupName, value: v.name, label: v.localizationName || v.name });
    }
  }
  return out;
}

// ラインで絞り込んだ商品一覧(items)から、書き込む行を作る。
export function productLineRows({ brand, items, tag, nowIso }) {
  const rows = [];
  const seen = new Set();
  for (const item of items) {
    const productId = productIdOfItem(brand, item);
    if (!productId || seen.has(productId)) continue;
    seen.add(productId);
    rows.push({
      product_id: productId,
      brand,
      line_key: `${tag.group}:${tag.value}`,
      line_label: tag.label,
      recorded_at: nowIso,
    });
  }
  return rows;
}

// --- 一覧タグに載らないコラボ商品を、商品詳細から見分ける ---
//
// 公式の「特別コレクション」タグは、いま特集に並んでいる商品にしか付かない。
// 例: ジップアップブルゾン E484249(メンズ)は JW ANDERSON の商品だが、タグの一覧に
// 入っておらず、同名の E491096 にだけバッジが出ていた(2026-12-01 発覚)。
// 商品詳細(details)には次の手がかりがあるので、それで補う。
//   1. パンくず(breadcrumbs)の階層名: 「uniqlo and cecilie bahnsen」「Uniqlo U」など
//   2. 特徴の説明文(images.features[].text)・商品説明: 「JW ANDERSONのロゴ入り」など
//   3. 説明文中の特集ページへのリンク: /special-collaboration/uniqlo-c など
// 推測で広げないよう、ラインごとの決まった書き方だけを見る。

// key は公式タグの line_key と同じ形にして、タグ由来の行と重ならないようにする。
export const KNOWN_LINES = [
  { key: 'special-collection:uniqlo-and-jw-anderson', label: 'UNIQLO and JW ANDERSON', text: /JW\s*ANDERSON/i, slugs: ['jw-anderson', 'uniqlo-and-jw-anderson'] },
  { key: 'special-collection:uniqlo-c', label: 'UNIQLO : C', text: /UNIQLO\s*:\s*C(?![A-Za-z])/i, slugs: ['uniqlo-c'] },
  { key: 'special-collection:uniqlo-u', label: 'Uniqlo U', text: /Uniqlo\s+U(?![A-Za-z])/i, slugs: ['uniqlo-u'] },
  { key: 'special-collection:comptoir-des-cotonniers', label: 'COMPTOIR DES COTONNIERS', text: /COMPTOIR\s+DES\s+COTONNIERS/i, slugs: ['comptoir-des-cotonniers'] },
  { key: 'special-collection:princesse-tam-tam', label: 'PRINCESSE tam tam', text: /PRINCESSE\s+tam\s*\.?\s*tam/i, slugs: ['princesse-tam-tam'] },
  { key: 'special-collection:uniqlo-and-cecilie-bahnsen', label: 'UNIQLO and Cecilie Bahnsen', text: /Cecilie\s+Bahnsen/i, slugs: ['cecilie-bahnsen', 'uniqlo-and-cecilie-bahnsen'] },
];

const slugify = (s) => String(s).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

function breadcrumbNames(detail) {
  const out = [];
  for (const level of Object.values(detail?.breadcrumbs ?? {})) {
    if (level?.name) out.push({ name: String(level.name), locale: level.locale ? String(level.locale) : '' });
  }
  return out;
}

function detailTexts(detail) {
  const texts = [detail?.longDescription, detail?.shortDescription, detail?.designDetail, detail?.freeInformation];
  for (const f of detail?.images?.features ?? []) texts.push(f?.text);
  return texts.filter((t) => typeof t === 'string' && t.length > 0);
}

// 商品詳細(details APIの result)から、属するラインを返す。[{ key, label }]
export function linesFromDetail(detail) {
  const found = new Map();
  const add = (key, label) => {
    if (!found.has(key)) found.set(key, { key, label });
  };

  // 1. パンくず。「uniqlo and ○○」は公式の協業ライン名そのもの。
  for (const { name, locale } of breadcrumbNames(detail)) {
    const known = KNOWN_LINES.find((l) => l.text.test(name) || (locale && l.text.test(locale)));
    if (known) {
      add(known.key, known.label);
    } else if (/^uniqlo and /i.test(name)) {
      add(`special-collection:${slugify(name)}`, locale || name);
    }
  }

  // 2・3. 説明文とリンク。
  for (const text of detailTexts(detail)) {
    for (const m of text.matchAll(/special-collaboration\/([a-z0-9-]+)/gi)) {
      const known = KNOWN_LINES.find((l) => l.slugs.includes(m[1].toLowerCase()));
      if (known) add(known.key, known.label);
    }
    const plain = text.replace(/<[^>]*>/g, ' ');
    for (const l of KNOWN_LINES) if (l.text.test(plain)) add(l.key, l.label);
  }
  return [...found.values()];
}

// product_id(例: uniqlo-E484249-000-01)を、詳細APIを引く単位(商品コード)ごとにまとめる。
// 同じ商品コードの価格グループ違い(-00/-01/-02)は、詳細を1回だけ引いて全部に書く。
export function groupProductIdsByCode(productIds) {
  const groups = new Map();
  for (const id of productIds) {
    const m = String(id).match(/^(uniqlo|gu)-([A-Za-z0-9]+-\d{3})(?:-(\d{2}))?$/);
    if (!m) continue;
    const [, brand, code, priceGroup] = m;
    const k = `${brand}:${code}`;
    const g = groups.get(k) ?? { brand, code, priceGroup: priceGroup ?? '00', productIds: [] };
    g.productIds.push(id);
    groups.set(k, g);
  }
  return [...groups.values()];
}
