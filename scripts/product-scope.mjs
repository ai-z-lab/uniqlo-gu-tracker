// 値下げ・期間限定の「対象範囲」(どの色・どのサイズが対象か)を決める。
// DBにもネットワークにも触れない。入力は公式APIの返答だけ。
//
// 公式の仕組み(2026-12-01 実機確認):
//   - 値下げ価格は専用の価格グループ(例: 01)に載り、通常価格のSKUは別の価格グループ
//     (例: 00)に残る。1つの価格グループが持つ色×サイズ(l2s)が「対象」そのもの。
//   - 対象が商品の一部のとき、公式は priceFlags に colorSizeLimitedPrice
//     (表示名「一部色サイズ対象」)を付ける。付いていなければ全色全サイズ。
//   例: メリノVネックセーター E450536-000 は、グループ00が5色×8サイズ、
//       グループ01(値下げ)が2色×8サイズ → 一部の色だけが対象。
//       スフレヤーンポロセーター E487939-000 は、グループ00が S〜XL、
//       グループ01(値下げ)が XS・XXL・3XL・4XL → 一部のサイズだけが対象。

export const PARTIAL_SCOPE_FLAG = 'colorSizeLimitedPrice';

// 範囲の種類。画面と書き出しの両方がこの値を使う。
export const SCOPE_KINDS = ['all', 'color', 'size', 'color_size'];

export const SCOPE_LABELS = {
  all: '全色全サイズ',
  color: '一部の色のみ',
  size: '一部のサイズのみ',
  color_size: '一部の色・サイズのみ',
};

const skuKey = (l2) => `${l2?.color?.displayCode}|${l2?.size?.displayCode}`;

function uniqueCodes(l2s, pick) {
  return [...new Set((l2s ?? []).map((l2) => pick(l2)).filter(Boolean))];
}

// 一覧APIの項目(colors / sizes)から、コード→表示名の対応表を作る。
function nameMap(list) {
  const map = new Map();
  for (const entry of list ?? []) {
    if (entry?.displayCode) map.set(entry.displayCode, entry.name ?? entry.displayCode);
  }
  return map;
}

// 価格グループのl2sのどれかに部分対象フラグが付いているか。
export function hasPartialScopeFlag(l2s, item) {
  const fromL2s = (l2s ?? []).some((l2) => (l2?.flags?.priceFlags ?? []).some((f) => f?.code === PARTIAL_SCOPE_FLAG));
  const fromItem = (item?.representative?.flags?.priceFlags ?? []).some((f) => f?.code === PARTIAL_SCOPE_FLAG);
  return fromL2s || fromItem;
}

// groupL2s: 今回記録する価格グループのl2s(対象側)。
// allL2s: 商品の全価格グループのl2sを合わせたもの(自分のグループを含む)。
// item: 一覧APIの項目(色・サイズの表示名を取るため。無くてもよい)。
// 返す値: { kind, detail } 。判定できないとき(全体のSKUが取れなかった)は null。
export function computeScope({ groupL2s, allL2s, item }) {
  const group = groupL2s ?? [];
  if (group.length === 0) return null;

  if (!hasPartialScopeFlag(group, item)) {
    return { kind: 'all', detail: null };
  }

  const all = allL2s && allL2s.length > 0 ? allL2s : null;
  if (!all) return null; // 一部対象と分かっているのに、比べる全体が無い。推測しない。

  const groupKeys = new Set(group.map(skuKey));
  const allKeys = new Set(all.map(skuKey));
  const groupColors = uniqueCodes(group, (l2) => l2?.color?.displayCode);
  const groupSizes = uniqueCodes(group, (l2) => l2?.size?.displayCode);
  const allColors = uniqueCodes(all, (l2) => l2?.color?.displayCode);
  const allSizes = uniqueCodes(all, (l2) => l2?.size?.displayCode);

  const colorPartial = groupColors.length < allColors.length;
  const sizePartial = groupSizes.length < allSizes.length;
  const pairPartial = groupKeys.size < allKeys.size;

  let kind = 'all';
  if (colorPartial && sizePartial) kind = 'color_size';
  else if (colorPartial) kind = 'color';
  else if (sizePartial) kind = 'size';
  else if (pairPartial) kind = 'color_size'; // 色もサイズも全種あるが、組み合わせが一部だけ

  // 「一部の色のみ」は、選ばれた色が全サイズを持つときだけ言える。色ごとにサイズが
  // 欠けているなら、組み合わせの一部なので color_size にする(サイズも同様)。
  if (kind === 'color' && groupKeys.size < groupColors.length * allSizes.length) kind = 'color_size';
  if (kind === 'size' && groupKeys.size < groupSizes.length * allColors.length) kind = 'color_size';

  if (kind === 'all') return { kind, detail: null };

  const colorNames = nameMap(item?.colors);
  const sizeNames = nameMap(item?.sizes);
  return {
    kind,
    detail: {
      colors: groupColors.map((code) => ({ code, name: colorNames.get(code) ?? null })),
      sizes: groupSizes.map((code) => ({ code, name: sizeNames.get(code) ?? null })),
      total_colors: allColors.length,
      total_sizes: allSizes.length,
    },
  };
}

// 画面用の短い文。例: 「一部の色のみ(2/5色)」「一部のサイズのみ: XS・XXL・3XL・4XL」
export function describeScope(kind, detail) {
  if (!kind || kind === 'all') return kind === 'all' ? SCOPE_LABELS.all : null;
  const label = SCOPE_LABELS[kind] ?? null;
  if (!label) return null;
  const parts = [];
  if (detail && (kind === 'color' || kind === 'color_size') && detail.colors?.length) {
    parts.push(`${detail.colors.length}/${detail.total_colors}色`);
  }
  if (detail && (kind === 'size' || kind === 'color_size') && detail.sizes?.length) {
    const names = detail.sizes.map((s) => s.name ?? s.code);
    parts.push(kind === 'size' ? names.join('・') : `${detail.sizes.length}/${detail.total_sizes}サイズ`);
  }
  return parts.length ? `${label}(${parts.join('、')})` : label;
}
