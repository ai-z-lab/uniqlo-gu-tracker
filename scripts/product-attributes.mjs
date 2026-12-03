// 商品の公式の属性(素材・形・特徴・色)を、商品詳細APIの返答から取り出す。
//
// 検索が商品名の文字列しか見ていなかったため、名前に入っていない素材(メリノ、カシミヤ)・
// 形(ストレート、バレル)・用途(ルーム)・混率(綿100%)では当たらなかった(Issue #101)。
// 商品詳細には公式の素材構成(composition)、素材・袖丈・フィットなどのタグ(tags)、
// パンくず(例: ニット・セーター > メリノ)、特徴の説明文がある。これを検索用の1本の
// 文字列(search_text)にまとめて product_attributes に保存し、画面の検索で使う。
//
// 価格グループ(-00/-01)ごとに色の構成が違うので、色も一緒に持つ(カードの対象カラー表示用)。

// 素材構成の表記 → 検索で使われる呼び方。公式は「毛」「綿」と書くが、探すときは
// 「ウール」「コットン」と打つことが多い。両方を検索用文字列に入れる。
const MATERIAL_ALIASES = {
  毛: ['ウール'],
  綿: ['コットン'],
  麻: ['リネン'],
  指定外繊維: [],
  絹: ['シルク'],
  カシミヤ: ['カシミア'],
  牛革: ['レザー', '革'],
  羊革: ['レザー', '革'],
  豚革: ['レザー', '革'],
  合成皮革: ['フェイクレザー'],
  ダウン: [],
  フェザー: [],
};

function stripHtml(text) {
  return String(text ?? '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// 「62% アクリル, 30% ポリエステル」「ポリエステル74%・綿24%」「本体: 100% 綿/ ポケット布: 100% 綿」
// を [{ material, pct }] にする。部位の名前(本体・ポケット布)は捨てる。
export function parseComposition(text) {
  const plain = stripHtml(text).normalize('NFKC');
  const out = [];
  const re = /(\d{1,3})\s*%\s*([^\d%,、・/()（）:：]+)|([^\s\d%,、・/()（）:：][^\d%,、・/()（）:：]*?)\s*(\d{1,3})\s*%/g;
  for (const m of plain.matchAll(re)) {
    const pct = Number(m[1] ?? m[4]);
    let material = (m[2] ?? m[3] ?? '').trim();
    // 「本体 綿」のように部位名が前に付いて残った分を落とす。
    material = material.split(/\s+/).pop();
    if (!material || !(pct > 0 && pct <= 100)) continue;
    out.push({ material, pct });
  }
  return out;
}

// 部位ごとの表記(「本体: 57% 綿/ リブ部分: 73% ポリエステル」)のうち、商品の素材と言えない
// 付属の部位。ポケット布が綿100%でも「綿100」で当たってはいけない。
const ACCESSORY_PART = /ポケット|リブ|裏地|別布|ゴム|テープ|付属|ひも|紐|ボタン|ファスナー/;

export function mainCompositionText(text) {
  const plain = stripHtml(text).normalize('NFKC');
  const parts = plain.split('/').map((p) => p.trim()).filter(Boolean);
  const kept = parts.filter((p) => {
    const m = p.match(/^([^:%\d]+):/);
    return !(m && ACCESSORY_PART.test(m[1]));
  });
  return (kept.length > 0 ? kept : parts).join(' / ');
}

// 混率を検索語の形にする。「毛 100%」→「毛100 ウール100 毛 ウール」。付属の部位は除く。
export function compositionTerms(text) {
  const terms = new Set();
  for (const { material, pct } of parseComposition(mainCompositionText(text))) {
    const names = [material, ...(MATERIAL_ALIASES[material] ?? [])];
    for (const n of names) {
      terms.add(n);
      if (pct === 100) terms.add(`${n}100`);
    }
  }
  return [...terms];
}

function tagTerms(tags) {
  if (!Array.isArray(tags)) return [];
  // 「柄: なし」のような、引いても意味のない値は入れない。
  return tags.map((t) => t?.tagName).filter((n) => n && n !== 'なし' && n !== '-');
}

function crumbTerms(breadcrumbs) {
  if (!breadcrumbs || typeof breadcrumbs !== 'object') return [];
  return ['class', 'category', 'subcategory'].map((k) => breadcrumbs[k]?.locale).filter(Boolean);
}

// 説明文は長いので、検索に効く部分(短い説明・特徴・デザインの詳細)だけを入れる。
// 注意書き(freeInformation)や洗濯の注意は、関係ない言葉が多いので入れない。
function descriptionTerms(detail) {
  return [detail?.shortDescription, detail?.longDescription, detail?.designDetail]
    .map(stripHtml)
    .map((s) => s.replace(/^-\s*/, '').replace(/\s+-\s*/g, ' '))
    .filter(Boolean);
}

// 洗濯の可否のうち「洗濯機可」「手洗い可」だけ。「洗える」で探す人向け。
function washingTerms(text) {
  const plain = stripHtml(text);
  const out = [];
  if (/洗濯機可/.test(plain)) out.push('洗濯機可', '洗える');
  else if (/手洗い可/.test(plain)) out.push('手洗い可', '洗える');
  return out;
}

export function colorsOf(detail) {
  if (!Array.isArray(detail?.colors)) return [];
  return detail.colors
    .map((c) => ({ code: c?.displayCode ?? null, name: c?.name ?? null }))
    .filter((c) => c.code);
}

// 商品詳細(details API の result)から、保存する1行の中身を作る。
export function attributesFromDetail(detail) {
  if (!detail || typeof detail !== 'object') return null;
  const composition = stripHtml(detail.composition) || null;
  const parts = [
    ...compositionTerms(detail.composition),
    ...tagTerms(detail.tags),
    ...crumbTerms(detail.breadcrumbs),
    ...washingTerms(detail.washingInformation),
    stripHtml(detail.recycledMaterial),
    ...descriptionTerms(detail),
  ].filter(Boolean);
  const searchText = [...new Set(parts)].join(' ').slice(0, 1000);
  return { composition, colors: colorsOf(detail), search_text: searchText || null };
}

// product_id(例: uniqlo-E484249-000-01)を、詳細APIを引く単位(商品コード＋価格グループ)にする。
// 色の構成は価格グループごとに違うので、コードだけでまとめずに分ける。
export function detailRefOf(productId) {
  const m = String(productId).match(/^(uniqlo|gu)-([A-Za-z0-9]+-\d{3})(?:-(\d{2}))?$/);
  if (!m) return null;
  return { brand: m[1], code: m[2], priceGroup: m[3] ?? '00' };
}
