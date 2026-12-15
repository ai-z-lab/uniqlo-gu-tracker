// 商品のカテゴリを、UNIQLO / GU 公式の分類からダッシュボードの分類に対応させる。
//
// これまでは商品名のキーワードだけで決めていた(categorize.mjs)。名前は分類では
// ないので、「ボタンダウン」がダウン(アウター)、「ボディスーツ」がスーツ(ビジネス)に
// 入るような間違いが、新しい商品が来るたびに形を変えて繰り返されていた。
//
// 公式の分類は2つある。
//  1. 一覧APIの絞り込みタグ(category / lineup)。サイトの「カテゴリ」「ラインナップ」の
//     絞り込みそのもの。服の種類で付いているので、まずこれを使う。1つの商品に複数付く
//     ことがある(フリースジャケット=アウター+トップス など)ので、下の優先順で1つに決める。
//  2. 商品詳細APIのパンくず(class / category / subcategory)。新生児のボディスーツのように
//     タグに服の種類が付かない商品や、もう一覧に出ていない商品はこちらで決める。
// どちらでも決まらないときだけ、呼び出し側が商品名のキーワード(categorize.mjs)を使う。

// --- 1. 一覧の絞り込みタグ ---

// タグの値 → ダッシュボードの分類。上から順に見て、最初に当てはまったものにする。
// UNIQLO:
//  - グッズ(帽子・靴下・バッグ・毛布)は、トップスやインナーのタグが一緒に付いていてもその他。
//  - ワンピース・サロペットのラインナップはワンピース。
//  - アウターのタグがあればアウター(フリースジャケット、シャツジャケット)。
//  - パンツ・スカートのタグがあればパンツ(スウェットパンツ、キュロット、レギンスパンツ)。
//    スカートは従来どおりパンツに入れる。
//  - シャツ・ブラウス / カジュアルシャツ / ドレスシャツのラインナップはシャツ。
//  - 残りのトップスはトップス(ヒートテックのTシャツはトップスとインナーの両方に付く)。
//  - インナー・ルームウェアはインナー・ルームウェア。
// GU:
//  - グッズ・シューズはグッズ・その他。ワンピースはワンピース。アウターはアウター、
//    パンツ・スカートはパンツ(UNIQLOと同じ分け方。以前は「アウター・パンツ」に
//    まとめていた、Issue #117・#133)。トップスはトップス。インナー・下着とルームウェアは、GUの画面に
//    該当する分類が無いので、グッズ・その他。
const TAG_RULES = {
  uniqlo: [
    { category: 'その他', categories: ['accessories'] },
    { category: 'ワンピース', lineups: ['dreses-and-jumpsuits', 'dresses-and-jumpsuits'] },
    { category: 'アウター', categories: ['outerwear'] },
    { category: 'パンツ', categories: ['bottoms', 'skirts-and-dresses'] },
    { category: 'シャツ', lineups: ['shirts-and-blouses', 'casual-shirts', 'dress-shirts'] },
    { category: 'トップス', categories: ['tops'] },
    { category: 'インナー・ルームウェア', categories: ['innerwear', 'loungewear-and-homewear'] },
    { category: 'その他', categories: ['flower'] },
  ],
  gu: [
    { category: 'グッズ・その他', categories: ['goods', 'shoes'] },
    { category: 'ワンピース', categories: ['onepiece'] },
    { category: 'アウター', categories: ['outer'] },
    { category: 'パンツ', categories: ['bottoms', 'skirt'] },
    { category: 'トップス', categories: ['tops'] },
    { category: 'グッズ・その他', categories: ['underwear', 'roomwear'] },
  ],
};

// 毎回の巡回で、どのタグの一覧を引くか。年齢(toddler / newborn)や「きれいめ」(clean)の
// ような、服の種類ではないタグは引かない。
export function tagValuesToFetch(brand) {
  const rules = TAG_RULES[brand] ?? [];
  return {
    category: [...new Set(rules.flatMap((r) => r.categories ?? []))],
    lineup: [...new Set(rules.flatMap((r) => r.lineups ?? []))],
  };
}

// tags: { categories: Iterable<string>, lineups: Iterable<string> }
export function categoryFromTags(brand, tags) {
  if (!tags) return null;
  const categories = new Set(tags.categories ?? []);
  const lineups = new Set(tags.lineups ?? []);
  for (const rule of TAG_RULES[brand] ?? []) {
    if ((rule.categories ?? []).some((c) => categories.has(c))) return rule.category;
    if ((rule.lineups ?? []).some((l) => lineups.has(l))) return rule.category;
  }
  return null;
}

// --- 2. 商品詳細のパンくず ---

// パンくずの名前(英語の小文字。例: "outerwear" / "blouson and parkas" / "parka")に
// 当てはめる規則。category → subcategory → class の順に、各段で上から最初に当てはまった
// ものにする。class は「heattech」「toddler」「special collaboration」のような括りの
// ことがあるので、服の種類がいちばんよく出る category 段から見る。
const CRUMB_RULES = {
  uniqlo: [
    ['その他', /\b(socks|bedding|accessories|arm cover|bags?|belts?|glasses|gloves|hats?|mask|mufflers?|scarves|shoes|umbrellas?)\b/],
    // ドレスシャツ(dress shirts)を「dress」でワンピースにしないよう、シャツを先に見る。
    ['トップス', /\bpolo\b/],
    ['シャツ', /(shirts and blouses|casual shirts|dress shirts)/],
    ['ワンピース', /(dress|jumpsuit|one ?piece)/],
    ['アウター', /(outerwear|blouson|parka|coat|\bdown\b|jacket|pufftech|\bvest)/],
    ['パンツ', /(bottoms|pants|jeans|chinos|trousers|shorts|skirt|skort|culotte|leggings)/],
    ['インナー・ルームウェア', /(innerwear|underwear|\bbra|bodysuit|lounge|pajama|steteco|relaco|heattech|airism)/],
    ['トップス', /(tops|t ?shirts?|tees|sweater|cardigan|sweat|fleece|knit)/],
  ],
  gu: [
    ['グッズ・その他', /(goods|shoes|socks|bags?|accessor|underwear|roomwear)/],
    ['ワンピース', /(onepiece|one piece|dress(?! ?shirt))/],
    ['アウター', /(outer|jacket|coat|blouson|parka|\bvest|\bdown\b)/],
    ['パンツ', /(pants|skirt|skort|bottoms|shorts|jeans|denim|culotte)/],
    ['トップス', /(tops|shirts|blouse|knit|cardigan|sweat|cutsewn|t ?shirt)/],
  ],
};

// 2種類の服をまとめた名前の段は、決め手にならないので飛ばして次の段で決める
// (例: girls / dresses and skirts / skorts はスコート=パンツ)。
// 新生児の「出産準備」(childbirth)も、ボディスーツやカバーオールをまとめた段。
const AMBIGUOUS_CRUMB = /^(dresses and skirts|sweaters and shirts|skirts and dresses|childbirth)$/;

function crumbName(c) {
  return String(c?.name ?? c ?? '')
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .trim();
}

// UNIQLOの「スウェット」(tops / sweatshirts and hoodies)は、スウェットシャツ・パーカと
// スウェットパンツを一緒に入れた段で、パンくずだけでは上か下かが分からない。この段に
// 限って、下の段が bottoms のときか、商品名がパンツ類のときにパンツにする
// (例: ヒートテックボアスウェットパンツ = tops / sweatshirts and hoodies / sweat others)。
const SWEAT_GROUP = /^sweatshirts and hoodies$/;
const BOTTOMS_NAME = /(パンツ|ショーツ|ジョガー|レギンス)/;

// breadcrumbs: 商品詳細APIの result.breadcrumbs({ gender, class, category, subcategory })
// name: 商品名(上のスウェットの段で、上か下かを分けるときだけ使う)
export function categoryFromBreadcrumbs(brand, breadcrumbs, name = '') {
  if (!breadcrumbs) return null;
  if (brand === 'uniqlo' && SWEAT_GROUP.test(crumbName(breadcrumbs.category))) {
    const sub = crumbName(breadcrumbs.subcategory);
    const isBottoms = /(bottoms|pants|shorts)/.test(sub) || BOTTOMS_NAME.test(String(name).normalize('NFKC'));
    return isBottoms ? 'パンツ' : 'トップス';
  }
  const rules = CRUMB_RULES[brand] ?? [];
  for (const level of ['category', 'subcategory', 'class']) {
    const name = crumbName(breadcrumbs[level]);
    if (!name || AMBIGUOUS_CRUMB.test(name)) continue;
    for (const [category, pattern] of rules) {
      if (pattern.test(name)) return category;
    }
  }
  return null;
}

export function describeBreadcrumbs(breadcrumbs) {
  if (!breadcrumbs) return '';
  return ['gender', 'class', 'category', 'subcategory']
    .map((k) => crumbName(breadcrumbs[k]))
    .filter(Boolean)
    .join(' / ');
}

// price_events.product_id(uniqlo-E479755-000-01 / gu-E359538-000)から、一覧APIの
// productId(E479755-000)と価格グループを取り出す。
export function productCodeOf(productId) {
  const m = String(productId ?? '').match(/^(uniqlo|gu)-([A-Za-z0-9]+-\d{3})(?:-(\d{2}))?$/);
  if (!m) return null;
  return { brand: m[1], code: m[2], priceGroup: m[3] ?? '00' };
}
