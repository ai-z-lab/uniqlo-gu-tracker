// 商品名だけでカテゴリを決める分類。最後の手段。
// 巡回データの category は、まず公式の分類(official-category.mjs)から決める。
// これを使うのは、公式の絞り込みタグにも商品ページのパンくずにも分類が無かった商品だけ。
// 公式サイトの表示分類と食い違う場合の経緯は shared/notes.md を参照。
// Best-effort category classification from the product name alone (there is
// no dedicated category field available from discovery or the product page
// extraction). Ordered lists, first matching keyword wins; unmatched
// products fall back to a catch-all bucket. This is inherently approximate —
// see README for how to adjust it.
// 'ワンピース' is checked first in both brands' rule lists on purpose: real
// product names commonly prefix it with another garment word to describe the
// fabric/silhouette (e.g. "リブニットワンピース", "コットンシャツワンピース"),
// which would otherwise get caught by that other word's category (トップス,
// シャツ) before ever reaching a ワンピース rule later in the list.
export const CATEGORY_KEYWORDS = {
  uniqlo: [
    ['ワンピース', ['ワンピース', 'オールインワン', 'サロペット', 'ジャンプスーツ']],
    ['インナー・ルームウェア', ['インナー', 'ルームウェア', 'パジャマ', '肌着', 'スリープ', 'ブラトップ', 'ワイヤレスブラ', 'ブラジャー', 'スポーツブラ', 'ブラキャミ', 'ショーツ', 'エアリズム', 'キャミソール', 'タンクトップ', 'ステテコ', 'リラコ', 'タイツ', 'レギンス', 'ラウンジ']],
    ['アウター', ['ジャケット', 'コート', 'ブルゾン', 'ダウン', 'アウター', 'マウンテンパーカ', 'ベスト', 'フリース', 'カバーオール']],
    ['ビジネス', ['スーツ', 'セットアップ', 'スラックス', 'ビジネス', 'ネクタイ']],
    // 'Tシャツ'/'ポロシャツ' は 'シャツ' を含むので、先に拾わないと
    // 「ワッフルヘンリーネックTシャツ」のようなTシャツがすべてシャツに入る。
    ['トップス', ['Tシャツ', 'ポロシャツ']],
    ['シャツ', ['シャツ', 'ブラウス']],
    ['パンツ', ['パンツ', 'デニム', 'ジーンズ', 'スカート', 'ショートパンツ', 'ジョガー', 'キュロット', 'チノ', 'スラックス', 'ジョーツ', 'トラウザー']],
    ['トップス', ['Tシャツ', 'カットソー', 'ニット', 'セーター', 'スウェット', 'パーカ', 'カーディガン', 'ポロシャツ', 'トップス', 'プルオーバー', 'ノースリーブ']],
  ],
  gu: [
    ['ワンピース', ['ワンピース', 'オールインワン', 'サロペット', 'ジャンプスーツ']],
    // 以前は「アウター・パンツ」の1つだった。UNIQLOと同じくアウターとパンツに分ける(Issue #117・#133)。
    ['アウター', ['ジャケット', 'コート', 'ブルゾン', 'ダウン', 'アウター', 'マウンテンパーカ', 'ベスト', 'フリース', 'カバーオール']],
    ['パンツ', ['パンツ', 'デニム', 'ジーンズ', 'スカート', 'ショートパンツ', 'ショーツ', 'ジョガー', 'キュロット', 'チノ', 'スラックス', 'ジョーツ', 'トラウザー']],
    ['トップス', ['Tシャツ', 'カットソー', 'ニット', 'セーター', 'スウェット', 'シャツ', 'ブラウス', 'パーカ', 'カーディガン', 'トップス', 'プルオーバー', 'タンクトップ', 'キャミソール', 'ノースリーブ', 'チュニック', 'ラウンジ']],
  ],
};
const FALLBACK_CATEGORY = { uniqlo: 'その他', gu: 'グッズ・その他' };

// 「シアーチェックT(長袖)」「ワッフルT」「UT」のように、Tシャツを「T」とだけ
// 書く商品名がある。語末か、括弧・スラッシュ・空白の直前の T をTシャツとみなす。
const T_SHIRT_SUFFIX = /T(?=$|[(/\s])/;

export function categorizeProduct(brand, rawName) {
  const fallback = FALLBACK_CATEGORY[brand] || 'その他';
  if (!rawName) return fallback;
  // 全角英数・全角括弧を半角に揃えてから判定する(「Ｔシャツ」「（長袖）」対策)。
  // 「ボタンダウン」は「ダウン」を含むので、そのまま判定するとアウターに入る。
  // 語として取り除いてから判定する(2026-12-01、ボタンダウンシャツ18コードの誤分類)。
  const name = rawName.normalize('NFKC').replace(/ボタンダウン/g, '');
  // 素材のフリースを名前に含むパンツ(フリースジョガーパンツなど)は、アウターの
  // 「フリース」より先にパンツとして扱う。ジャケット・コート・ベストを含む名前は対象外。
  if (
    /フリース/.test(name) &&
    /(パンツ|ジョガー|ショーツ)/.test(name) &&
    !/(ジャケット|コート|ブルゾン|ベスト|アウター)/.test(name)
  ) {
    return 'パンツ';
  }
  // スコート(スカート付きショートパンツ)は「コート」を含むので、アウターより先にパンツにする。
  // 「ステッチレスコート」「フリースコート」「ドレスコート」はコートなので除く。
  if (/スコート/.test(name) && !/[レリ]スコート/.test(name)) return 'パンツ';
  const rules = CATEGORY_KEYWORDS[brand] || [];
  for (const [category, keywords] of rules) {
    if (keywords.some((keyword) => name.includes(keyword))) return category;
  }
  if (T_SHIRT_SUFFIX.test(name)) return 'トップス';
  return fallback;
}
