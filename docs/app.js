import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "./config.js";
import { markdownSiblingPrefix, limitedSiblingPrefix } from "./price-groups.mjs?v=20261216a";
import { previewComparisonOf, previewComparisonLines } from "./preview-compare.mjs?v=20261216a";
import { referencePriceOf, referenceLabelOf, groupByBase, maxRecordedByBase } from "./original-price.mjs?v=20261222b";
import { continuingCandidatesOf, continuingMatchOf } from "./forecast-continuing.mjs?v=20270103a";
import { forecastItemStartOf, forecastItemVisible, forecastItemStarted, forecastLaterStartOf } from "./forecast-start.mjs?v=20270103a";
import { fetchAllPages } from "./paged-fetch.mjs?v=20261229b";
import { snapshotUsable, snapshotEvents, snapshotOlder } from "./snapshot.mjs?v=20261229c";
import { previewCategoryFor, isGoodsName, FALLBACK_CATEGORY } from "./category-rules.mjs?v=20261230a";

// 読み込みの速さを測る(?perf を付けたときだけ、画面の上に所要時間を出す)。
// ?legacy を付けると、以前と同じ読み方(数ページずつ順に待つ)で読む。速さの比べ用。
const PAGE_PARAMS = new URLSearchParams(location.search);
const PERF = PAGE_PARAMS.has("perf");
const LEGACY_FETCH = PAGE_PARAMS.has("legacy");
// ?nosnap を付けると、軽いデータ(site_snapshot)を使わずに表から読む(比べ用)。?legacy でも使わない。
const USE_SNAPSHOT = !LEGACY_FETCH && !PAGE_PARAMS.has("nosnap");
let dataSource = "表";
const perfMarks = {};
const perfMark = (name) => { perfMarks[name] = performance.now(); };
// 表ごとの読み方。最初のページで行数を受け取り、残りを並行して頼む(paged-fetch.mjs)。
const pagedOptions = (concurrency, legacyConcurrency) =>
  LEGACY_FETCH ? { pageSize: PAGE_SIZE, concurrency: legacyConcurrency, useCount: false } : { pageSize: PAGE_SIZE, concurrency };

const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);

const statusEl = document.getElementById("status");
const updatedEl = document.getElementById("updated");
const toolbarEl = document.getElementById("toolbar");
const searchEl = document.getElementById("search");
const categoryFilterEl = document.getElementById("category-filter");
const sortOrderEl = document.getElementById("sort-order");
const sectionTabsEl = document.getElementById("section-tabs");
const contentEl = document.getElementById("content");
const brandTabsEl = document.getElementById("brand-tabs");
const genderTabsEl = document.getElementById("gender-tabs");
const viewTabsEl = document.getElementById("view-tabs");

const BRAND_CONFIG = {
  uniqlo: { label: "UNIQLO", color: "var(--brand-uniqlo)" },
  gu: { label: "GU", color: "var(--brand-gu)" },
};

// Section order top-to-bottom, each independent per the dashboard spec.
// "初値下げ"/"初期間限定" (first_markdown/first_limited) are this tracker's
// first-ever detection of a product via the 値下げ一覧/期間限定価格一覧 listing
// pages respectively — NOT a claim that the product just launched, since this
// tracker never visits an official new-arrivals page. They're grouped next to
// their parent 値下げ/期間限定 sections rather than at the top for that reason.
// 並びは「いま安いもの」が先。開いてすぐ知りたいのは今週の期間限定と、
// 値下げ中の商品。初値下げ・初期間限定は親セクションのすぐ後ろに置く。
const EVENT_TYPE_CONFIG = [
  { key: "limited", label: "期間限定" },
  { key: "first_limited", label: "初期間限定" },
  // GU のアプリ会員特別価格。期間限定の一覧にも載るが、別の値引き(月曜・金曜に
  // 入れ替わる)なので期間限定とは分ける。混ぜると期間限定の件数が実態の数倍になる。
  { key: "member", label: "アプリ会員価格", labelByBrand: { gu: "期間限定(アプリ会員)" } },
  { key: "markdown", label: "値下げ" },
  { key: "first_markdown", label: "初値下げ" },
  { key: "price_up", label: "値上げ" },
];

// 各セクションを日付で切るときの「いつその状態になったか」。
// - 値下げ: 直近の値下げ段階の日(＝いまの価格になった日)
// - 初値下げ・初期間限定: このトラッカーが最初にその商品を確認した日
// - 期間限定: いま(最後)の周期を最後に確認した日。週単位で切るので(DATE_BUCKET)、
//   「その週に期間限定価格で出ていた商品」になる。開始日で切ると、何週も続いている
//   期間限定が今週の一覧から漏れる。
// - 値上げ: 価格が実際に動いた最後の日
const DATE_AXIS = {
  markdown: (p) => {
    // 値上げ後まだ下がっていない商品は、どの日にも「値下げ」されていない。
    const points = markdownStagePoints(p.history);
    return markdownStageCount(points) > 0 ? points[points.length - 1].scraped_at : null;
  },
  first_markdown: (p) => p.history[0]?.scraped_at ?? null,
  first_limited: (p) => p.history[0]?.scraped_at ?? null,
  limited: (p) => {
    const periods = limitedPeriods(p.history);
    return periods.length ? periods[periods.length - 1].to : null;
  },
  member: (p) => {
    const periods = limitedPeriods(p.history);
    return periods.length ? periods[periods.length - 1].from : null;
  },
  price_up: (p) => {
    const points = priceStagePoints(p.history, null);
    return points.length ? points[points.length - 1].scraped_at : null;
  },
};

// 日付チップの単位。既定は日本時間の1日。期間限定だけは週(金曜〜木曜)で切る —
// 期間限定価格は金曜に始まって木曜に終わるので、1日ずつのチップにすると、
// 同じ週の入れ替えが金曜と、取りこぼした土曜とに割れて読みにくい。
// 「今週の期間限定」「先週の期間限定」が並んでいれば、毎週の顔ぶれと周期が追える。
const DATE_BUCKET = {
  limited: {
    keyOf: (jstDay) => limitedWeekOf(jstDay),
    labelOf: (weekKey) => formatLimitedWeekLabel(weekKey),
    countLabelOf: (weekKey) => `${formatLimitedWeekLabel(weekKey)}の期間限定 `,
  },
};
const DAY_BUCKET = {
  keyOf: (jstDay) => jstDay,
  // 曜日を付ける。値下げは火曜にまとまるので、曜日があれば0件の日を並べなくても
  // 動きの有無が読める(#127、本人の判断)。
  labelOf: (jstDay) => `${formatJstDayLabel(jstDay)}(${weekdayJaOf(jstDay)})`,
  countLabelOf: (jstDay) => `${formatJstDayLabel(jstDay)}に確認 `,
};

// 開いた直後に直近の日付(期間限定は直近の週)で絞り込むセクション。値上げだけは
// 件数が少なく、日付で切るより全部を並べた方が早い。
const DEFAULT_TO_LATEST_DATE = new Set(["markdown", "first_markdown", "first_limited", "limited", "member"]);

// 日付で絞り込んだとき、この件数までのグループは開いた状態で出す。1日ぶんは
// たいてい数件〜数十件で、そこで一段開かせるのはただの手間。
const AUTO_OPEN_MAX = 30;

// 見出しの並び順。アウターを先頭にする(Issue #112、本人の指摘「通常アウターは一番上」)。
const CATEGORY_ORDER = {
  uniqlo: ["アウター", "トップス", "シャツ", "パンツ", "ワンピース", "ビジネス", "インナー・ルームウェア", "その他"],
  // GU もアウターとパンツを分ける(以前は「アウター・パンツ」の1つ。Issue #117・#133)。
  gu: ["アウター", "トップス", "パンツ", "ワンピース", "グッズ・その他"],
};

// 曜日タブの「すべて」。数値(0=日〜6=土)と混ざらない値にしておく。
const ALL_WEEKDAYS = "all";

// 商品の並べ方。"cards" がカード（初期表示）、"table" は1商品1行の表。
const VIEW_STORAGE_KEY = "uniqlo-gu-tracker:view";
function loadView() {
  try {
    const saved = localStorage.getItem(VIEW_STORAGE_KEY);
    return saved === "table" ? "table" : "cards";
  } catch {
    return "cards";
  }
}
function saveView(view) {
  try {
    localStorage.setItem(VIEW_STORAGE_KEY, view);
  } catch {
    // プライベートウィンドウなどで保存できなくても、表示はそのまま切り替わる。
  }
}

// 値下げのまとめ方。日付ごと(既定)かカテゴリごとか。表/カードと同じく前回の選択を覚える。
const MARKDOWN_GROUP_STORAGE_KEY = "markdownGroup";
function loadMarkdownGroup() {
  try {
    return localStorage.getItem(MARKDOWN_GROUP_STORAGE_KEY) === "category" ? "category" : "date";
  } catch {
    return "date";
  }
}
function saveMarkdownGroup(mode) {
  try {
    localStorage.setItem(MARKDOWN_GROUP_STORAGE_KEY, mode);
  } catch {
    // 保存できない環境(プライベートブラウズ等)では、その場の切り替えだけ効けばよい。
  }
}

// 一覧の並べ替え。既定は従来どおりの並び(日付・カテゴリ・段階でまとめた順)。
// 既定以外を選ぶと、まとめ方に関係なく、いま見ている一覧を1つにまとめて並べ替える。
const SORT_STORAGE_KEY = "uniqlo-gu-tracker:sort";
const SORT_OPTIONS = [
  ["default", "並べ替え：既定"],
  ["new", "新しい順（値段が変わった日）"],
  ["price_asc", "値段が安い順"],
  ["price_desc", "値段が高い順"],
  ["off_amount", "値下げ額が大きい順"],
  ["off_rate", "値下げ率が高い順"],
  ["times", "回数が多い順（期間限定の周期・値下げの段階）"],
];
const SORT_LABELS = Object.fromEntries(SORT_OPTIONS);
function loadSort() {
  try {
    const saved = localStorage.getItem(SORT_STORAGE_KEY);
    return saved && saved in SORT_LABELS ? saved : "default";
  } catch {
    return "default";
  }
}
function saveSort(sort) {
  try {
    localStorage.setItem(SORT_STORAGE_KEY, sort);
  } catch {
    // 保存できない環境でも、その場の切り替えは効く。
  }
}

let state = { brand: "uniqlo", gender: "all", weekday: ALL_WEEKDAYS, view: loadView(), markdownGroup: loadMarkdownGroup(), sort: loadSort(), section: "today", query: "", category: null };
let latestCrawlDay = null; // 最新の巡回日(JST)。この日に動いたカードを光らせる
let index = null; // brand -> gender -> event_type -> category -> [{ latest, history }]
// 値下げ前の通常価格(product_id -> 円)。スクレイパーが、値下げ・期間限定の一覧に
// 載る前の商品の価格を毎朝記録している(regular_prices 表)。UNIQLO は値下げした日から
// 定価欄も書き換えてしまうので、元の価格を出せるのはこの記録があるときだけ。
let regularPrices = new Map();
// 35日の窓より前の「価格・区分などが変わった行と、変わらない区間の最後の行」
// (price_change_points ビュー)。
// product_id -> 古い順の配列。値下げの段階と元の値段を、窓の外の履歴まで含めて
// 出すために使う(Issue #121)。読めないときは空のまま、窓の中だけで計算する。
let olderChangePoints = new Map();
// 履歴から分かる値下げ前の価格(product_id -> 円)。期間限定の行の定価欄、値上げ後の
// 価格のうち、いちばん新しいもの。regular_prices に記録が無い商品の補い。
let historicalRegular = new Map();
// 通常価格の記録を商品の番号(価格グループを除く)ごとにまとめたもの。/01 に分かれて
// 値下げされたグループの通常価格を /00 の記録で補う(Issue #142)。
let regularByBase = new Map();
// 商品の番号ごとの、記録した中でいちばん高い価格。通常価格がどこにも無い商品の目安。
let maxPriceByBase = new Map();
// 感謝祭など「公式が先行公開している、まだ始まっていない価格」。docs/preview.json から読む。
let previewData = null;
// データ全体で最新の巡回日(JST)。先行公開のカードで「いまの値下げ」と比べる基準(Issue #135)。
let lastCrawlDayAll = null;
// データ全体の最新の巡回時刻(scraped_at)。自動点検で、開始日の切り替え後に巡回したかを見る(Issue #175)。
let lastCrawlAtAll = null;
// 商品名に入っているコラボ先ブランド名(product_lines で拾えない商品の補助)。
// 大文字小文字は区別しない。見つかったら、表示用のブランド名を返す。
// 商品名にコラボ先のブランド名が入っているときの判定（product_lines に無い商品用）。
// [商品名で探す文字（大文字）, バッジに出す名前]。前後が英字のときは別の語とみなして一致させない。
const COLLAB_BRANDS_IN_NAME = [
  ["ENGINEERED GARMENTS", "ENGINEERED GARMENTS"],
  ["JW ANDERSON", "JW ANDERSON"],
  ["ROKH", "rokh"],
  ["UNIQLO : C", "UNIQLO : C"],
  ["UNIQLO U", "UNIQLO U"],
  ["FACTORY RECORDS", "Factory Records"],
  ["COCHAE", "COCHAE"],
  ["WAMERICANBEY", "WamericanBEY"],
  ["NTQ", "NTQ"],
  ["NAGA", "NAGA"],
  ["NANODESIGN", "NANODESIGN"],
];
function collabBrandInName(name) {
  const text = String(name ?? "").toUpperCase();
  for (const [key, label] of COLLAB_BRANDS_IN_NAME) {
    let from = 0;
    for (;;) {
      const i = text.indexOf(key, from);
      if (i < 0) break;
      const before = text[i - 1] ?? "";
      const after = text[i + key.length] ?? "";
      if (!/[A-Z]/.test(before) && !/[A-Z]/.test(after)) return label;
      from = i + 1;
    }
  }
  return "";
}

// コラボ・特別ライン(UNIQLO : C など)。product_id -> ライン名の配列(product_lines 表)。
// 同じ商品名でもラインが違う別商品があるため、カードにライン名を出して区別する。
let productLines = new Map();
// 販売場所の制限(product_id → ['limitedStore'|'onlineOnly'])。
let productFlags = new Map();
// 公式の属性(product_id → { search: 正規化した検索用文字列, colors: [{code,name}] })。
// 検索と、カードの対象カラー表示に使う。最初の表示を待たせないよう、一覧を出した後で読む。
let productAttributes = new Map();
// カードの品番・対象カラーの行 → その行の元になった記録(属性を読んだ後の書き換え用)。
const identRows = new WeakMap();
function attributeSearchTextOf(productId) {
  return productAttributes.get(productId)?.search ?? "";
}

const currencyFormatter = (currency) =>
  new Intl.NumberFormat("ja-JP", { style: "currency", currency, maximumFractionDigits: 0 });

const dateFormatter = new Intl.DateTimeFormat("ja-JP", {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

// limited_price_end_date is a plain YYYY-MM-DD (no time component) — format
// it in UTC explicitly so the displayed day never shifts by one due to the
// viewer's local timezone.
const endDateFormatter = new Intl.DateTimeFormat("ja-JP", { month: "long", day: "numeric", timeZone: "UTC" });
function formatLimitedPriceEndDate(isoDate) {
  if (!isoDate) return null;
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return null;
  return `${endDateFormatter.format(date)}まで`;
}

const MARKDOWN_EVENT_TYPES = new Set(["first_markdown", "markdown"]);
const LIMITED_EVENT_TYPES = new Set(["first_limited", "limited"]);

// The points at which this product's price actually changed, keeping only rows
// whose event_type is in `eventTypes` (pass null to keep every row).
//
// The scraper writes a fresh row every scrape even when the price hasn't moved
// (see scripts/scrape.mjs), so same-price rows collapse into a single point
// here. Rows outside `eventTypes` are skipped rather than breaking the
// sequence, so an observation of a different kind in the middle doesn't split
// one run of markdowns into two.
// 35日の窓の前の変化点を足した、商品の全履歴。段階・期間限定の回数・定価のままの
// 判定など、「これまでに何があったか」を数える処理はこちらを使う(窓は読み込みを
// 軽くするためだけのもので、去年のモデルの値下げも数え漏らさないため)。
function fullHistoryOf(history) {
  const older = olderChangePoints.get(history[0]?.product_id);
  return older ? older.concat(history) : history;
}

// 同じ商品の別の価格グループ(/00・/01)。product_id -> 窓の中の履歴(buildIndex が作る)と、
// 商品の番号(末尾の -00 / -01 を除いたもの) -> グループの product_id の一覧。
// 一部の色・サイズだけ別グループに分かれて値下げされたとき、そのグループを
// 「初値下げ」「1段階目」と数えないために使う(Issue #132)。
let historiesById = new Map();
let groupIdsByBase = new Map();
function siblingFullHistories(history) {
  const id = history[0]?.product_id;
  if (!id) return [];
  const ids = groupIdsByBase.get(baseProductId(id)) ?? [];
  const out = [];
  for (const sid of ids) {
    if (sid === id) continue;
    const recent = historiesById.get(sid) ?? [];
    const older = olderChangePoints.get(sid) ?? [];
    const full = older.concat(recent);
    if (full.length > 0) out.push(full);
  }
  return out;
}

function priceStagePoints(history, eventTypes) {
  const points = [];
  for (const row of history) {
    if (eventTypes && !eventTypes.has(row.event_type)) continue;
    const last = points[points.length - 1];
    if (!last || last.price !== row.price) {
      points.push({ price: row.price, currency: row.currency, scraped_at: row.scraped_at, event_type: row.event_type });
    }
  }
  return points;
}

// A distinct "値下げ段階" — "3段階目" means "the 3rd distinct price this
// product has had while markdown-listed", not "3 rows in the DB".
//
// 値上げの行(price_up)も系列に含め、価格が上がった時点で段階を数え直す。
// 以前は値上げの行を飛ばしていたため、¥1,990 → (9/29 値上げ ¥2,990) →
// (9/30 同じ¥2,990が値下げ一覧で記録)が「9/30に2段階目へ値下げ」に見えていた。
// 値上げで始まった系列は先頭に risen を立て、その点は段階に数えない
// (markdownStageCount)。値上げ後にまだ下がっていない商品は0段階＝「値上げ後」。
const MARKDOWN_SEQUENCE_TYPES = new Set([...MARKDOWN_EVENT_TYPES, "price_up"]);

function markdownStagePoints(history) {
  const full = fullHistoryOf(history);
  const prefix = markdownSiblingPrefix(full, siblingFullHistories(history));
  const points = priceStagePoints(prefix.length > 0 ? prefix.concat(full) : full, MARKDOWN_SEQUENCE_TYPES);
  let start = 0;
  for (let i = 1; i < points.length; i++) {
    if (points[i].price > points[i - 1].price) start = i;
  }
  const current = points.slice(start);
  // 値下げ一覧で見つかる前に値上げの行しか無い商品(先頭が price_up)も、値上げ
  // から始まった系列として扱う。
  current.risen = start > 0 || current[0]?.event_type === "price_up";
  return current;
}

function markdownStageCount(points) {
  return points.length - (points.risen ? 1 : 0);
}

function markdownStageLabel(count) {
  return count === 0 ? "値上げ後" : `${count}段階目`;
}

// 値下げも期間限定も日本時間で回っているので、日付も日本時間で出す。
// limited_price_end_date は日本時間の日付として入っているため、こちらを
// 閲覧者のローカル時間で出すと「8/21〜8/20」のような並びになりうる。
const stageDateFormatter = new Intl.DateTimeFormat("ja-JP", {
  month: "numeric",
  day: "numeric",
  timeZone: "Asia/Tokyo",
});

// limited_price_end_date は時刻を持たない YYYY-MM-DD なので、UTC として
// 解釈しないと閲覧者のタイムゾーンで1日ずれる(endDateFormatter と同じ理由)。
const shortEndDateFormatter = new Intl.DateTimeFormat("ja-JP", {
  month: "numeric",
  day: "numeric",
  timeZone: "UTC",
});

// 2つの時点が日本時間で何日離れているか。時刻ではなく暦日の差で数えるので、
// 巡回時刻が3:00の日と4:00の日をまたいでも「1日」がぶれない。
function daysBetween(fromIso, toIso) {
  const from = jstDayOf(fromIso);
  const to = jstDayOf(toIso);
  if (!from || !to) return null;
  return Math.round((new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / (24 * 60 * 60 * 1000));
}

// 「21日ぶり」「3週間ぶり」— 直前の段階からどれだけ空いたか。2週間を超えたら
// 週で言い換える。日数のままだと「35日」がどれくらいかを頭の中で割ることになる。
function formatInterval(days) {
  if (days === null || days <= 0) return null;
  if (days < 14) return `${days}日ぶり`;
  return `${Math.round(days / 7)}週間ぶり`;
}

// e.g. "¥1,990(7/8)→¥1,290(7/13)→¥990(7/28)→¥790(8/18)"
function formatMarkdownStageHistory(points) {
  const fmt = currencyFormatter(points[0]?.currency ?? "JPY");
  return points.map((p) => `${fmt.format(p.price)}(${stageDateFormatter.format(new Date(p.scraped_at))})`).join(" → ");
}

// 値下げの段階を「何段階目・いくら・いつ・前回から何日」まで含めて組み立てる。
// カード1枚で「いつ値下げになり、いまが何段階目で、前回からどれだけ空いたか」が
// 読めるようにするためのもので、段階でグループを開いて回る必要をなくす。
function markdownStageSteps(points) {
  const fmt = currencyFormatter(points[0]?.currency ?? "JPY");
  const offset = points.risen ? 0 : 1;
  return points.map((point, i) => {
    const gap = i === 0 ? null : daysBetween(points[i - 1].scraped_at, point.scraped_at);
    return {
      stage: i + offset,
      price: fmt.format(point.price),
      date: stageDateFormatter.format(new Date(point.scraped_at)),
      gapDays: gap,
      current: i === points.length - 1,
    };
  });
}

// The date this product was first ever recorded as 期間限定 (event_type
// 'first_limited'/'limited') — history is sorted ascending, so the first
// matching row is the earliest.
function firstLimitedSeenDate(history) {
  for (const row of fullHistoryOf(history)) {
    if (LIMITED_EVENT_TYPES.has(row.event_type)) return row.scraped_at;
  }
  return null;
}

// 期間限定の「周期」。値下げと違い、期間限定は終わると価格が元に戻るので、
// 値下げと同じ一本の折れ線で結ぶと戻りの上昇が値上げのように見えてしまう。
// 周期そのものを単位にして、何回目・いつからいつまで・いくらだったかを出す。
//
// 区切りは limited_price_end_date。期間限定は金曜開始・木曜終了で毎週
// 入れ替わるため、終了日が変われば別の周期。終了日が読めなかった行どうしは
// 価格が変わった時点で別の周期として扱う。
function isSamePeriod(period, row) {
  const endDate = row.limited_price_end_date || null;
  if (period.endDate !== null || endDate !== null) return period.endDate === endDate;
  return period.price === row.price;
}

function limitedPeriods(history) {
  const periods = [];
  const full = fullHistoryOf(history);
  const prefix = limitedSiblingPrefix(full, siblingFullHistories(history));
  for (const row of prefix.length > 0 ? prefix.concat(full) : full) {
    if (!LIMITED_EVENT_TYPES.has(row.event_type)) continue;
    const current = periods[periods.length - 1];
    if (current && isSamePeriod(current, row)) {
      current.to = row.scraped_at;
      // 同じ周期の途中で価格が動いたら安い方を代表値にする(会員価格が後から
      // 読めるようになった場合など)。
      if (row.price < current.price) current.price = row.price;
      continue;
    }
    periods.push({
      from: row.scraped_at,
      to: row.scraped_at,
      endDate: row.limited_price_end_date || null,
      price: row.price,
      currency: row.currency,
    });
  }
  return periods;
}

// e.g. "¥2,490(7/11〜7/17) → ¥1,990(8/1〜8/7) → ¥1,990(8/15〜)"
// 終了日が読めている周期はそれを終わりに使う。読めない周期は最後に確認できた
// 日で代用する。まだ終わっていない周期は終わりを空けたままにする。
function formatLimitedPeriods(periods, todayJst = jstDayOf(new Date())) {
  const fmt = currencyFormatter(periods[0]?.currency ?? "JPY");
  return periods
    .map((period) => {
      const from = stageDateFormatter.format(new Date(period.from));
      const ongoing = period.endDate !== null && todayJst !== null && period.endDate >= todayJst;
      const to = ongoing
        ? ""
        : period.endDate !== null
          ? shortEndDateFormatter.format(new Date(period.endDate))
          : stageDateFormatter.format(new Date(period.to));
      return `${fmt.format(period.price)}(${from}〜${to})`;
    })
    .join(" → ");
}

// Buckets `products` by the JST calendar day `dateOf(product)` falls on,
// most-recent-day first, capped to the most recent 14 distinct days so a
// long-tracked section doesn't produce an unbounded row of chips.
//
// キーは日本時間の暦日("YYYY-MM-DD")。日付チップは押して絞り込めるので、
// 表示用の "9/1" ではなく、商品を突き合わせられる値を持たせる(年をまたぐと
// "9/1" は2つありうる)。
//
// bucket で単位を変えられる(期間限定は週単位。DATE_BUCKET を参照)。
function groupProductsByDate(products, dateOf, bucket = DAY_BUCKET) {
  const counts = new Map(); // bucket key -> count
  for (const product of products) {
    const key = dateBucketKeyOf(product, dateOf, bucket);
    if (!key) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  // 動きがあった日(週)だけを並べる。以前は0件の日も埋めていたが、0件のチップが
  // 並ぶと読みにくい。日単位のラベルには曜日が入る(#127)。
  const keys = [...counts.keys()].sort((a, b) => (b < a ? -1 : 1));
  return keys.slice(0, 14).map((key) => ({ key, label: bucket.labelOf(key), count: counts.get(key) }));
}

function dateBucketKeyOf(product, dateOf, bucket) {
  const day = jstDayOf(dateOf(product) ?? "");
  return day ? bucket.keyOf(day) : null;
}

// 期間限定の週。日本時間の暦日を、その日を含む週の金曜日("YYYY-MM-DD")に丸める。
function limitedWeekOf(jstDay) {
  const date = new Date(`${jstDay}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return null;
  const daysSinceFriday = (date.getUTCDay() - 5 + 7) % 7;
  return new Date(date.getTime() - daysSinceFriday * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// "2026-09-25" → "9/25(金)〜10/1(木)"
function formatLimitedWeekLabel(fridayJstDay) {
  const thursday = new Date(new Date(`${fridayJstDay}T00:00:00Z`).getTime() + 6 * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  return `${formatJstDayLabel(fridayJstDay)}(金)〜${formatJstDayLabel(thursday)}(木)`;
}

// 値下げ・期間限定はすべて日本時間で回っている(期間限定は金曜開始・木曜終了)。
// 「今日」も日本時間で判定しないと、日付をまたぐ時間帯に見ている人には
// 終了済みが有効に見えたり、その逆が起きる。
function jstDayOf(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Date(date.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// 期間限定価格が終了しているか。limited_price_end_date は「その日まで有効」
// なので、終了日そのものはまだ有効。翌日から終了とみなす。
function isLimitedOfferOver(row, todayJst) {
  if (!row.limited_price_end_date) return false;
  return row.limited_price_end_date < todayJst;
}

// 直近の巡回で確認できなかった商品か。
//
// 一覧から外れた商品はスクレイパーが二度と触らないため、最後に記録した行が
// そのまま残り続ける。「値下げ中」の表示のまま何日でも居座るので、確認できた
// 最後の日を見て区別する。
//
// 基準は固定の日数ではなく「データ全体で最も新しい巡回日」。定期実行が失敗した
// 日があっても、基準日はその前の成功時のままなので、全商品が一斉に古い扱いに
// なることはない。
function lastCrawlDayOf(rows) {
  let newest = null;
  for (const row of rows) {
    const day = jstDayOf(row.scraped_at);
    if (day && (newest === null || day > newest)) newest = day;
  }
  return newest;
}

// --- 曜日別の価格変動集計 ---------------------------------------------------

// 曜日も日本時間で数える。値下げも期間限定も日本時間の早朝(期間限定は金曜
// 2:00)に入れ替わるので、閲覧者のローカル時間で曜日を出すと切り替えの前後が
// 1日ずれる地域が出る。jstDayOf() が返すのは日本時間の暦日 "YYYY-MM-DD" なので、
// UTC の0時として解釈して getUTCDay() を読めば、閲覧者のタイムゾーンに関係なく
// 同じ曜日になる。
const WEEKDAY_LABELS = ["日", "月", "火", "水", "木", "金", "土"];
// 表示は月曜始まり(日本の暦の並び)。
const WEEKDAY_DISPLAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

function weekdayIndexOf(jstDay) {
  const date = new Date(`${jstDay}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? null : date.getUTCDay();
}

function nextJstDay(jstDay) {
  const date = new Date(`${jstDay}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return null;
  return new Date(date.getTime() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function prevJstDay(jstDay) {
  const date = new Date(`${jstDay}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return null;
  return new Date(date.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// 商品の履歴を「日本時間の1日につき1行」に畳む。
//
// スクレイパーは同じ商品・同じ日の行を上書きするので基本は1日1行だが、
// 同日判定が UTC だった頃(〜2026-08)の行だけは、日本時間で見ると同じ日に
// 2行あることがある。その日の最後の記録を採る。
function rowsByJstDay(history) {
  const byDay = new Map();
  for (const row of history) {
    const day = jstDayOf(row.scraped_at);
    if (day) byDay.set(day, row);
  }
  return byDay;
}

// 曜日ごとに「前日から価格が動いていた回数」を数える。
//
// 数えているのは *変化を確認した* 曜日であって、値札が書き換わった瞬間の曜日
// ではない。巡回は日本時間の3:00(と、取りこぼし用の4:00)で、記録は1日1行に
// 畳まれるため、ある日の巡回で見つかる変化は「前日の巡回以降のどこかで起きた」
// までしか分からない。値下げ・期間限定価格の入れ替わりは日本時間の朝3時前後
// なので、このずれが実用上いちばん効くケースでは曜日は一致する。
//
// 前日の記録が無い商品日(巡回の失敗、一覧に載っていなかった日、記録開始前)は
// 比較の対象にしない。「前々日から動いていた」ことは分かっても、それが
// どちらの日に起きたのかは決められないため。数えずに捨てるのではなく
// skippedChanges として持ち帰り、除外した件数を画面に出す。
function weekdayPriceChangeStats(products) {
  const byWeekday = WEEKDAY_LABELS.map(() => ({
    comparisons: 0,
    downs: 0,
    ups: 0,
    // この曜日を何回観測できたか(前日と比較できた日の集合)と、そのうち値下げが
    // あったのはどの日か。曜日タブの「定例/緊急」の判定と、タブを開いたときに
    // 出す日付ごとの商品一覧に使う。件数だけでは「毎週きまって来る曜日」と
    // 「たまに大量に来る曜日」を区別できない。
    observedDays: new Set(),
    downsByDay: new Map(), // "YYYY-MM-DD" -> [product]
  }));
  let skippedChanges = 0;

  // 巡回した日を区分(メンズ/キッズ等)ごとに持つ。初値下げを数えるのに使う。
  // 区分ごとに記録の開始日が違う(キッズは10/9から)ので、ALLでまとめて見たときに
  // キッズの開始日の商品が全部「新規入り」に見えないよう、区分ごとに判定する。
  const segmentOf = (product) => product.latest.gender || "unknown";
  const crawlDaysBySegment = new Map();
  for (const product of products) {
    const seg = segmentOf(product);
    if (!crawlDaysBySegment.has(seg)) crawlDaysBySegment.set(seg, new Set());
    const set = crawlDaysBySegment.get(seg);
    for (const row of product.history) set.add(jstDayOf(row.scraped_at));
  }
  // 区分ごとの、読み込んだ一番古い日とその翌日。途中で読み込みが切れている
  // (あるいは記録を始めた日)可能性があるので「初登場」を数えない。
  const segmentEdge = new Map();
  for (const [seg, set] of crawlDaysBySegment) {
    const first = [...set].filter(Boolean).sort()[0] ?? null;
    segmentEdge.set(seg, new Set([first, first ? nextJstDay(first) : null]));
  }
  const firstsByDay = new Map(); // "YYYY-MM-DD" -> [product](初登場)

  for (const product of products) {
    // 初値下げ(前日まで一覧に無かった商品が、その日値下げ一覧に入った)は前日の行が無く、
    // 下の前日比較に乗らない。いったん日ごとに集めておき、あとで数えるか決める。
    const first = product.history[0];
    const firstDay = first ? jstDayOf(first.scraped_at) : null;
    const seg = segmentOf(product);
    if (
      firstDay &&
      !segmentEdge.get(seg).has(firstDay) &&
      MARKDOWN_EVENT_TYPES.has(first.event_type) &&
      crawlDaysBySegment.get(seg).has(prevJstDay(firstDay))
    ) {
      if (!firstsByDay.has(firstDay)) firstsByDay.set(firstDay, []);
      firstsByDay.get(firstDay).push(product);
    }

    const byDay = rowsByJstDay(product.history);
    const days = [...byDay.keys()].sort();
    for (let i = 1; i < days.length; i++) {
      const previousDay = days[i - 1];
      const day = days[i];
      const diff = byDay.get(day).price - byDay.get(previousDay).price;
      if (nextJstDay(previousDay) !== day) {
        if (diff !== 0) skippedChanges += 1;
        continue;
      }
      const weekday = weekdayIndexOf(day);
      if (weekday === null) continue;
      const bucket = byWeekday[weekday];
      bucket.comparisons += 1;
      bucket.observedDays.add(day);
      if (diff < 0) {
        bucket.downs += 1;
        if (!bucket.downsByDay.has(day)) bucket.downsByDay.set(day, []);
        bucket.downsByDay.get(day).push(product);
      } else if (diff > 0) bucket.ups += 1;
    }
  }

  // 初登場を値下げに数えるのは、その日に実際の値下げ(前日比)があるか、初登場が
  // まとまってある日だけ。一覧から外れた商品が数件戻っただけの日(例: 9/19 土・
  // 9/20 日のシルバーウィーク中の再掲載 3件ずつ)を値下げの日にしない。
  const FIRSTS_MIN = 10;
  for (const [day, list] of firstsByDay) {
    const weekday = weekdayIndexOf(day);
    if (weekday === null) continue;
    const bucket = byWeekday[weekday];
    if (!bucket.downsByDay.has(day) && list.length < FIRSTS_MIN) continue;
    bucket.comparisons += list.length;
    bucket.downs += list.length;
    bucket.observedDays.add(day);
    if (!bucket.downsByDay.has(day)) bucket.downsByDay.set(day, []);
    bucket.downsByDay.get(day).push(...list);
  }

  return { byWeekday, skippedChanges };
}

function buildIndex(rows) {
  const byProduct = new Map();
  for (const row of rows) {
    if (!byProduct.has(row.product_id)) byProduct.set(row.product_id, []);
    byProduct.get(row.product_id).push(normalizeListingRow(row));
  }

  historiesById = new Map();
  groupIdsByBase = new Map();
  for (const [id, list] of byProduct) {
    historiesById.set(id, list.slice().sort((a, b) => new Date(a.scraped_at) - new Date(b.scraped_at)));
  }
  for (const id of new Set([...byProduct.keys(), ...olderChangePoints.keys()])) {
    const base = baseProductId(id);
    if (!groupIdsByBase.has(base)) groupIdsByBase.set(base, []);
    groupIdsByBase.get(base).push(id);
  }

  const todayJst = jstDayOf(new Date());
  const lastCrawlDay = lastCrawlDayOf(rows);

  const idx = {};
  for (let history of byProduct.values()) {
    history.sort((a, b) => new Date(a.scraped_at) - new Date(b.scraped_at));
    let latest = history[history.length - 1];
    // まとめ買いの一覧に載ったまま、1点の価格が前より下がった商品は値下げとして出す。
    // あとで普通の値下げ一覧に移った商品も、まとめ買いの間の値下げを段階に残す。
    if (
      (latest.price_type === "member" && isBulkListingRow(latest) && !isListedAtListPrice(latest, history)) ||
      MARKDOWN_EVENT_TYPES.has(latest.event_type)
    ) {
      history = asBulkMarkdownHistory(history);
      latest = history[history.length - 1];
    }
    const offerOver = isLimitedOfferOver(latest, todayJst);
    const unconfirmed = lastCrawlDay !== null && jstDayOf(latest.scraped_at) < lastCrawlDay;
    // いま買えない商品。期間限定が終了したもの(価格がもう戻っている)と、
    // 全サイズ在庫切れのもの。一覧の主役から下ろすが、消しはしない
    // (appendProductGroup がグループ内の折りたたみに退避する)。
    // stock_status が null の商品は「在庫が読めなかった」であって在庫なしでは
    // ないため、ここには入れない。
    const soldOut = latest.stock_status === "stock_out";
    const hidden = offerOver || soldOut;
    const brand = latest.brand;
    const gender = latest.gender || "unknown";
    // GU の「アプリ会員まとめ買い」(3点で¥1,290 等)は1点の価格が定価のまま会員価格の
    // 一覧に載り、まとめ買いの期限(12/31 等)が終了日として入ってくる。値下げではない。
    if (latest.price_type === "member" && isListedAtListPrice(latest, history)) continue;
    const rawEventType = latest.event_type || "markdown";
    // 期間限定として記録されていても、価格の種類が会員価格なら別セクションへ。
    const eventType = LIMITED_EVENT_TYPES.has(rawEventType) && latest.price_type === "member" ? "member" : rawEventType;
    // 分類は巡回が公式の分類(一覧の絞り込みタグ・商品ページのパンくず)から決めたもの
    // (scripts/official-category.mjs)。画面側での上書きはしない。
    const category = latest.category || (brand === "gu" ? "グッズ・その他" : "その他");

    idx[brand] ??= {};
    // 男女兼用はメンズにもレディースにも出す(どちらの一覧にも載っている商品)。
    const genderKeys = gender === "unisex" ? ["men", "women"] : [gender];
    for (const g of genderKeys) {
      idx[brand][g] ??= {};
      idx[brand][g][eventType] ??= {};
      idx[brand][g][eventType][category] ??= [];
    }
    const entry = {
      latest,
      history,
      // カテゴリはこの時点で解決済み(latest.category が空なら既定値)。日付で
      // 絞り込んだあとにカテゴリで組み直すので、商品自身に持たせておく。
      category,
      offerOver,
      unconfirmed,
      soldOut,
      hidden,
      eventType,
    };
    for (const g of genderKeys) idx[brand][g][eventType][category].push(entry);
    // ALL タブ用。ジェンダーレス化やサイズ展開で、メンズ/レディース/キッズの
    // 区分をまたいで探す人が多いため、全区分をまとめた一覧も持つ。
    idx[brand].all ??= {};
    idx[brand].all[eventType] ??= {};
    idx[brand].all[eventType][category] ??= [];
    idx[brand].all[eventType][category].push(entry);

    // 初値下げは「最初に値下げ一覧で見つけた日」の記録で、翌日以降の巡回で最新の行が
    // 'markdown' に変わっても、いま値下げ中ならその日の初値下げとして残す。
    // 最新の行だけで振り分けると、初値下げの欄には「今日初めて見つけた商品」しか
    // 残らず、前日までの初値下げが消えてしまう。値下げの欄にも残す(同じ商品が両方に出る)。
    if (eventType === "markdown" && history[0]?.event_type === "first_markdown") {
      const firstEntry = { ...entry, latest: { ...latest, event_type: "first_markdown" }, eventType: "first_markdown" };
      for (const g of genderKeys) {
        idx[brand][g].first_markdown ??= {};
        idx[brand][g].first_markdown[category] ??= [];
        idx[brand][g].first_markdown[category].push(firstEntry);
      }
      idx[brand].all.first_markdown ??= {};
      idx[brand].all.first_markdown[category] ??= [];
      idx[brand].all.first_markdown[category].push(firstEntry);
    }
  }
  return idx;
}

function categoryOrderFor(brand, categories) {
  const known = CATEGORY_ORDER[brand] || [];
  const ordered = known.filter((c) => categories.includes(c));
  const extra = categories.filter((c) => !known.includes(c)).sort();
  return [...ordered, ...extra];
}

// 値下げは「何段階目」、期間限定は「何回目」。1回目は定義上必ず1なので出さない。
function countSuffixFor(eventType, stagePoints, periods) {
  if (eventType === "markdown" && stagePoints.length > 0) return `(${markdownStageLabel(markdownStageCount(stagePoints))})`;
  if (eventType === "limited" && periods.length > 1) return `(${periods.length}回目)`;
  return "";
}

// カード下部に出す価格推移の文字列。出すものが無ければ null。
function priceHistoryTextFor({ isMarkdownFamily, isLimitedFamily, stagePoints, periods, history }) {
  if (isMarkdownFamily) return stagePoints.length > 0 ? formatMarkdownStageHistory(stagePoints) : null;
  // 期間限定が1回だけの商品は、価格・終了日・確認開始日がすでにカードに
  // 出ているので、同じことを繰り返さない。
  if (isLimitedFamily) return periods.length > 1 ? formatLimitedPeriods(periods) : null;
  // 値下げでも期間限定でもない商品(値上げなど)。価格が実際に動いた時点だけを並べる。
  const points = priceStagePoints(history, null);
  return points.length > 1 ? formatMarkdownStageHistory(points) : null;
}

// 期間限定の一覧に載っていた行(終了日があり、定価より安い)は、前の周期より高くても
// 期間限定。巡回は前回の価格より高いと「値上げ」と記録していたため(Issue #124:
// 前回の会員価格¥1,990 → 今週¥2,490 の4品番が、期間限定にも今日の変動にも出なかった)、
// その行を期間限定として読み直す。
function normalizeListingRow(row) {
  if (
    row.event_type === "price_up" &&
    row.limited_price_end_date != null &&
    row.list_price != null &&
    row.list_price > row.price
  ) {
    return { ...row, event_type: "limited" };
  }
  return row;
}

// まとめ買いの一覧の行。GU の会員価格の一覧に、1点の価格が定価欄と同じまま載って
// いる。値下げ品や UNIQLO の期間限定も定価欄が書き換わって同じ値になることがある
// ので、会員価格として期間限定に記録された行に限る。
function isBulkListingRow(row) {
  return (
    row.price_type === "member" &&
    LIMITED_EVENT_TYPES.has(row.event_type) &&
    row.list_price != null &&
    row.price >= row.list_price
  );
}

// まとめ買いの一覧に載ったまま、1点の価格が前より下がった商品(例: ウォームクルー
// ソックス ¥490 → ¥290、定価欄も¥290に書き換わる)。期間限定ではなく値下げとして
// 扱う(本人の指示、Issue #124)。前より安くなった行を値下げの行に、それ以外は
// 値下げ前の価格として段階に数えない。元の値段は、それまでの最高値を使う
// (通常価格の記録があればそちらを優先する。originalPriceOf)。
function asBulkMarkdownHistory(history) {
  const productId = history[0]?.product_id;
  let maxSoFar = -Infinity;
  const lowered = new Set();
  for (const row of fullHistoryOf(history)) {
    // 定価欄より安い行は、その時の本物の期間限定・会員価格。値下げに読み替えない。
    if (isBulkListingRow(row) && row.price < maxSoFar) lowered.add(row);
    maxSoFar = Math.max(maxSoFar, row.price);
  }
  if (lowered.size === 0) return history;
  // 値下げにした行は、まとめ買いの会員価格・期限(2030/12/31 等)の表示も外す。
  const remap = (row) =>
    lowered.has(row) ? { ...row, event_type: "markdown", price_type: "markdown", limited_price_end_date: null } : row;
  const older = olderChangePoints.get(productId);
  if (older) olderChangePoints.set(productId, older.map(remap));
  const latest = history[history.length - 1];
  if (!historicalRegular.has(productId) && maxSoFar > latest.price) historicalRegular.set(productId, maxSoFar);
  return history.map(remap);
}

// 定価のまま一覧に載っている商品か。値下げ品はサイトの「定価」欄自体が値下げ後の
// 価格になっていることが多く(点検で UNIQLO 402件・GU 259件が該当)、値下げ品の目印には
// 使えない。GU のアプリ会員まとめ買い(1点は定価のまま)を会員価格から外す判定にだけ使う。
// サイトが返す「定価」は値下げ後の価格に書き換わっていることがある(例: メリノシルク
// クルーネックカーディガン ¥6,990→¥5,990 なのに定価も¥5,990)。過去に今より高い価格で
// 記録していれば値下げは実在するので、目印は付けない。
function isListedAtListPrice(latest, history = []) {
  if (latest.list_price == null || latest.price < latest.list_price) return false;
  if (!(MARKDOWN_EVENT_TYPES.has(latest.event_type) || LIMITED_EVENT_TYPES.has(latest.event_type))) return false;
  return !fullHistoryOf(history).some((row) => row.price > latest.price);
}

// セクション名はブランドで変えることがある。GU の期間限定はほぼ全てアプリ会員価格
// なので、GU では「期間限定(アプリ会員)」と呼ぶ。
function sectionLabelOf(e) {
  return e.labelByBrand?.[state.brand] ?? e.label;
}

// 値下げ前の価格として出せるものを返す。出どころの順番と理由は original-price.mjs。
// { price, kind } で、kind が 'regular' なら通常価格、'recorded_max' なら記録の最高値。
function referencePriceFor(latest) {
  return referencePriceOf(latest, { regularPrices, regularByBase, historicalRegular, maxByBase: maxPriceByBase });
}

// 通常価格(確かなものだけ)。先行公開との比べなど、「通常価格」と言い切る所で使う。
// 記録の最高値は通常価格とは限らないので、ここでは返さない。
function originalPriceOf(latest) {
  const ref = referencePriceFor(latest);
  return ref?.kind === "regular" ? ref.price : null;
}

// 履歴から値下げ前の価格を拾う。値下げの行は定価欄も値下げ後の価格になっている
// ので使わない。期間限定などで定価欄が今の価格より高い行の定価を候補にし、
// いちばん新しい候補を採る。値上げの行の価格は使わない(期間限定が終わって
// 値下げ価格へ戻っただけでも「値上げ」と記録されるため、元の値段とは限らない)。
function buildHistoricalRegular(rowLists) {
  const best = new Map();
  for (const rows of rowLists) {
    for (const row of rows) {
      if (row.list_price == null || !(row.list_price > row.price)) continue;
      const candidate = row.list_price;
      const cur = best.get(row.product_id);
      if (!cur || row.scraped_at > cur.scraped_at) best.set(row.product_id, { price: candidate, scraped_at: row.scraped_at });
    }
  }
  const map = new Map();
  for (const [id, v] of best) map.set(id, v.price);
  return map;
}

// 公式の画像ホスト(uniqlo.com / gu-global.com)の https のURLだけを使う。
function isOfficialImageUrl(url) {
  if (typeof url !== "string") return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && /(^|\.)(uniqlo\.com|gu-global\.com)$/i.test(u.hostname);
  } catch {
    return false;
  }
}
function photoUrlOf(latest, history) {
  if (isOfficialImageUrl(latest?.image_url)) return latest.image_url;
  for (let i = (history?.length ?? 0) - 1; i >= 0; i--) {
    if (isOfficialImageUrl(history[i]?.image_url)) return history[i].image_url;
  }
  return null;
}

function renderCard(product) {
  const { latest, history, offerOver, unconfirmed } = product;
  const previous = history.length > 1 ? history[history.length - 2] : null;
  const fmt = currencyFormatter(latest.currency);

  // The whole card is the product link (click/tap anywhere opens the
  // official product page in a new tab), so it's an <a>, not a <div>.
  const card = document.createElement("a");
  // 終了・未確認の商品は消さずに残し、見た目を落として区別する。消してしまうと
  // 「昨日まで載っていた商品がなぜ消えたのか」が分からなくなるため。
  const changedToday = !offerOver && latestCrawlDay !== null && changedOnDay(product, product.eventType, latestCrawlDay);
  card.className = `card${offerOver ? " offer-over" : ""}${unconfirmed && !offerOver ? " unconfirmed" : ""}${changedToday ? " changed-today" : ""}`;
  card.href = latest.url;
  card.target = "_blank";
  card.rel = "noopener noreferrer";

  // 商品写真(公式の一覧の代表色)。今日の行に無ければ、履歴の新しい順に探す。
  const photoUrl = photoUrlOf(latest, history);
  if (photoUrl) {
    const photo = document.createElement("img");
    photo.className = "card-photo";
    photo.src = photoUrl;
    photo.alt = "";
    photo.loading = "lazy";
    photo.decoding = "async";
    photo.referrerPolicy = "no-referrer";
    photo.addEventListener("error", () => photo.remove());
    card.appendChild(photo);
  }

  const topRow = document.createElement("div");
  topRow.className = "top-row";

  const title = document.createElement("h2");
  title.textContent = latest.product_name || latest.product_id;
  topRow.appendChild(title);

  // ライン名(UNIQLO : C / Uniqlo U など)。商品名の直後に黒いバッジで出す。
  const lineLabels = [...(productLines.get(latest.product_id) ?? [])];
  // ライン情報(product_lines)に無い商品でも、商品名にコラボ先のブランド名が入っていれば
  // 「コラボ」と分かる表記を出す(例: ENGINEERED GARMENTS)。ライン情報と同じ名前は二重に出さない。
  if (lineLabels.length === 0) {
    const collab = collabBrandInName(latest.product_name);
    if (collab) lineLabels.push(`コラボ：${collab}`);
  }
  for (const label of lineLabels) {
    const lineBadge = document.createElement("span");
    lineBadge.className = "line-badge";
    lineBadge.textContent = label;
    topRow.appendChild(lineBadge);
  }

  // 販売場所の制限(一部店舗のみ / オンライン限定)。控えめな灰色のバッジ。
  for (const flag of productFlags.get(latest.product_id) ?? []) {
    const storeBadge = document.createElement("span");
    storeBadge.className = "store-badge";
    storeBadge.textContent = flag === "limitedStore" ? "一部店舗のみ" : "オンライン限定";
    topRow.appendChild(storeBadge);
  }

  const cardScopeChange = scopeChangesOn(history, jstDayOf(latest.scraped_at));
  for (const text of cardScopeChange ? scopeChangeTexts(cardScopeChange) : []) {
    const addedBadge = document.createElement("span");
    addedBadge.className = "scope-badge colors-added";
    addedBadge.textContent = text;
    if (text.startsWith("対象カラー追加") && cardScopeChange.colors.added.some((c) => c.name)) {
      addedBadge.title = "増えた色: " + cardScopeChange.colors.added.map((c) => (c.name ? `${c.name}(${c.code})` : c.code)).join("、");
    }
    topRow.appendChild(addedBadge);
  }

  const scopeInfo = scopeInfoOf(latest);
  if (scopeInfo) {
    const scopeBadge = document.createElement("span");
    scopeBadge.className = "scope-badge";
    scopeBadge.textContent = scopeInfo.text;
    if (scopeInfo.title) scopeBadge.title = scopeInfo.title;
    topRow.appendChild(scopeBadge);
  }

  const isMarkdownFamily = MARKDOWN_EVENT_TYPES.has(latest.event_type);
  const isLimitedFamily = LIMITED_EVENT_TYPES.has(latest.event_type);
  const stagePoints = isMarkdownFamily ? markdownStagePoints(history) : [];
  const periods = isLimitedFamily ? limitedPeriods(history) : [];

  const eventConfig = EVENT_TYPE_CONFIG.find((e) => e.key === latest.event_type);
  if (eventConfig) {
    const badge = document.createElement("span");
    badge.className = "status-badge";
    badge.style.setProperty("--status-color", `var(--status-${eventConfig.key})`);
    // "初値下げ"/"初期間限定" are always exactly the 1st by definition (see
    // classifyEventType in scripts/scrape.mjs), so the count only adds
    // information for a *follow-up* observation — append it there instead of
    // duplicating "(1段階目)" on every 初値下げ badge.
    badge.textContent = `${eventConfig.label}${countSuffixFor(latest.event_type, stagePoints, periods)}`;
    topRow.appendChild(badge);
  }

  // 期間限定が終了日を過ぎている場合は、それを最優先で伝える。価格行はもう
  // 現在の価格ではないため。
  if (offerOver) {
    const over = document.createElement("span");
    over.className = "state-badge over";
    over.textContent = "終了";
    topRow.appendChild(over);
  } else if (unconfirmed) {
    const stale = document.createElement("span");
    stale.className = "state-badge stale";
    stale.textContent = "未確認";
    topRow.appendChild(stale);
  }
  card.appendChild(topRow);

  const priceRow = document.createElement("div");
  priceRow.className = "price-row";

  const price = document.createElement("span");
  price.className = "price";
  price.textContent = fmt.format(latest.price);
  priceRow.appendChild(price);

  // 元の値段と割引率を添える。通常価格が分かれば「通常」、記録を始めた時点で
  // もう値下げ中だった商品は記録の最高値を「記録の最高」として出す(Issue #142)。
  // どれも今の価格以下なら出さない(「0%OFF」を出さないため)。
  const ref = referencePriceFor(latest);
  const original = ref?.price ?? null;
  if (original != null) {
    const wasPrice = document.createElement("span");
    wasPrice.className = "was-price";
    wasPrice.textContent = `${referenceLabelOf(ref.kind)} ${fmt.format(original)}`;
    priceRow.appendChild(wasPrice);

    const off = document.createElement("span");
    off.className = "discount";
    off.textContent = `${Math.round((1 - latest.price / original) * 100)}%OFF`;
    priceRow.appendChild(off);
  }

  if (previous && previous.price !== latest.price) {
    const diff = latest.price - previous.price;
    const delta = document.createElement("span");
    delta.className = `delta ${diff < 0 ? "down" : "up"}`;
    delta.textContent = `${diff > 0 ? "+" : ""}${fmt.format(diff)}`;
    priceRow.appendChild(delta);
  }
  card.appendChild(priceRow);

  // 商品ページ自身のデータから決まる価格の種類と在庫。どの一覧ページで
  // 見つけたかに由来する event_type(セクション分け)とは別物なので、
  // セクションと重複する情報は出さない。
  const facts = document.createElement("div");
  facts.className = "facts";

  const PRICE_TYPE_LABELS = {
    member: "アプリ会員価格",
    remarkdown: "再値下げ",
  };
  // 'limited' / 'markdown' はセクション名と重複するので出さない。
  const priceTypeLabel = PRICE_TYPE_LABELS[latest.price_type];
  if (priceTypeLabel) {
    const typeTag = document.createElement("span");
    typeTag.className = `fact ${latest.price_type}`;
    typeTag.textContent = priceTypeLabel;
    facts.appendChild(typeTag);
  }

  // 前回の値下げ(期間限定なら前回の周期)からどれだけ空いたか。カードを見た
  // 瞬間に「今日きたばかりか、ずっと据え置きか」が分かるようにする。
  const intervalText = formatInterval(
    isMarkdownFamily && stagePoints.length > 1
      ? daysBetween(stagePoints[stagePoints.length - 2].scraped_at, stagePoints[stagePoints.length - 1].scraped_at)
      : isLimitedFamily && periods.length > 1
        ? daysBetween(periods[periods.length - 2].from, periods[periods.length - 1].from)
        : null
  );
  if (intervalText) {
    const interval = document.createElement("span");
    interval.className = "fact interval";
    interval.textContent = intervalText;
    facts.appendChild(interval);
  }

  // 同じ商品名でも、メンズとウィメンズで別の商品になる。どちら向きか分かるよう、カードに必ず出す。
  const GENDER_CHIP_LABELS = { men: "メンズ", women: "ウィメンズ", unisex: "ユニセックス", kids: "キッズ", baby: "ベビー" };
  const genderLabel = GENDER_CHIP_LABELS[latest.gender];
  if (genderLabel) {
    const genderChip = document.createElement("span");
    genderChip.className = `fact gender-chip gender-${latest.gender}`;
    genderChip.textContent = genderLabel;
    facts.insertBefore(genderChip, facts.firstChild);
  }

  if (latest.stock_status === "stock_out") {
    const soldOut = document.createElement("span");
    soldOut.className = "fact sold-out";
    soldOut.textContent = "在庫なし";
    facts.appendChild(soldOut);
  } else if (latest.in_stock_size_count != null && latest.in_stock_size_count > 0) {
    const sizes = document.createElement("span");
    sizes.className = "fact sizes";
    // 数えているのは色×サイズの組み合わせ(SKU)。「サイズ」だけだとサイズの種類数に読める(Issue #111)。
    sizes.textContent = `在庫 色×サイズ${latest.in_stock_size_count}通り`;
    facts.appendChild(sizes);
  }

  if (facts.childElementCount > 0) card.appendChild(facts);

  // 品番と対象カラー。値下げ・期間限定が一部の色だけのとき、どの色かをその場で
  // 判断できるようにする(#92)。一部の色のときは範囲の記録から、それ以外は価格グループの
  // 色(公式の属性)から出す。属性がまだ読めていない間は品番だけ。
  const ident = identLineOf(latest);
  if (ident) {
    const line = document.createElement("div");
    line.className = "ident";
    line.textContent = ident;
    // 属性を後から読んだとき、一覧を描き直さずにこの行だけ書き換えるため。
    identRows.set(line, latest);
    card.appendChild(line);
  }

  const endDateText = formatLimitedPriceEndDate(latest.limited_price_end_date);
  if (endDateText) {
    const endDate = document.createElement("div");
    endDate.className = `end-date${offerOver ? " over" : ""}`;
    endDate.textContent = offerOver ? `${endDateText}(終了)` : endDateText;
    card.appendChild(endDate);
  }

  if (unconfirmed) {
    const note = document.createElement("div");
    note.className = "unconfirmed-note";
    // 一覧から外れた商品はスクレイパーが二度と触らないので、この価格が今も
    // 有効とは限らない。最後に確認できた日を添える。
    note.textContent = `直近の巡回では確認できませんでした(最終確認 ${stageDateFormatter.format(new Date(latest.scraped_at))})`;
    card.appendChild(note);
  }

  // 周期が2回以上ある商品は、下の周期の一覧に開始日が入っているので出さない。
  // 「7/11〜」だけを出すと、今の期間限定が7/11から続いているように読める。
  if (isLimitedFamily && periods.length <= 1) {
    const sinceIso = firstLimitedSeenDate(history);
    if (sinceIso) {
      const since = document.createElement("div");
      since.className = "limited-since";
      since.textContent = `期間限定価格を確認: ${stageDateFormatter.format(new Date(sinceIso))}〜`;
      card.appendChild(since);
    }
  }

  const updated = document.createElement("div");
  updated.className = "updated";
  // 同じ情報を長短2通り持たせ、どちらを出すかは幅に応じてCSSが決める。
  // スマホでは「最終確認: 2026年8月21日 21:20」が1行を丸ごと使ってしまう。
  const scrapedAt = new Date(latest.scraped_at);
  const updatedFull = document.createElement("span");
  updatedFull.className = "updated-full";
  updatedFull.textContent = `最終確認: ${dateFormatter.format(scrapedAt)}`;
  const updatedShort = document.createElement("span");
  updatedShort.className = "updated-short";
  updatedShort.textContent = `確認 ${stageDateFormatter.format(scrapedAt)}`;
  updated.appendChild(updatedFull);
  updated.appendChild(updatedShort);
  card.appendChild(updated);

  // 価格の推移は折れ線ではなく文字で出す。期間限定は終わると価格が戻るため、
  // 折れ線にすると戻りの上昇が値上げのように見えてしまうし、値下げ側も
  // 目盛りの無い線より実際の金額と日付が並んでいる方が読める。
  if (isMarkdownFamily && stagePoints.length > 0) {
    // 値下げは段階そのものが読みたい情報なので、1行のテキストではなく段階ごとの
    // 塊にする。「1段階目 ¥3,490 8/4 → 2段階目 ¥2,990 8/11(7日後)」のように、
    // 何段階目・いくら・いつ・前回からどれだけ空いたかが1枚で追える。
    const timeline = document.createElement("div");
    timeline.className = "stage-history stage-timeline";
    const steps = markdownStageSteps(stagePoints);
    steps.forEach((step, i) => {
      if (i > 0) {
        const arrow = document.createElement("span");
        arrow.className = "stage-arrow";
        arrow.textContent = "→";
        timeline.appendChild(arrow);
      }
      const el = document.createElement("span");
      el.className = `stage-step${step.current ? " current" : ""}`;
      const stage = document.createElement("span");
      stage.className = "stage-no";
      stage.textContent = markdownStageLabel(step.stage);
      el.appendChild(stage);
      const price = document.createElement("span");
      price.className = "stage-price";
      price.textContent = step.price;
      el.appendChild(price);
      const date = document.createElement("span");
      date.className = "stage-date";
      // 2段階目以降は前の段階からの間隔を添える。ここが「前回の値下げから
      // どれだけ空いたか」を段階ごとに示す部分。
      date.textContent = step.gapDays ? `${step.date}(${step.gapDays}日後)` : step.date;
      el.appendChild(date);
      timeline.appendChild(el);
    });
    card.appendChild(timeline);
  } else {
    const historyText = priceHistoryTextFor({ isMarkdownFamily, isLimitedFamily, stagePoints, periods, history });
    if (historyText) {
      const priceHistory = document.createElement("div");
      priceHistory.className = "stage-history";
      priceHistory.textContent = historyText;
      card.appendChild(priceHistory);
    }
  }

  return card;
}

// --- 表示: 表 ---------------------------------------------------------------
//
// 1商品1行の表。カードは1枚に情報を積むぶん、1画面に数件しか入らず、
// 「どれがいちばん安いか」「何段階目か」を見比べるには縦に何画面もスクロール
// する必要があった。表なら同じ列に同じ種類の値が縦に揃うので、目で上下に
// 追うだけで比べられる。カードと同じ材料(段階・周期・在庫・終了日)を使い、
// 出す情報は減らさない。

function stageCellTextFor(latest, stagePoints, periods) {
  switch (latest.event_type) {
    case "first_markdown":
      return "初値下げ";
    case "first_limited":
      return "初期間限定";
    case "markdown":
      return stagePoints.length > 0 ? markdownStageLabel(markdownStageCount(stagePoints)) : "値下げ";
    case "limited":
      return `${Math.max(periods.length, 1)}回目`;
    case "price_up":
      return "値上げ";
    default:
      return "";
  }
}

// 値下げの段階を「¥1,990 7/8 → ¥1,290 7/13 → ¥990 7/28」の形で並べる。いまの
// 段階だけを濃く出し、過去の段階は経緯として薄く出す(カードと同じ考え方)。
function appendStageTrail(cell, points) {
  const fmt = currencyFormatter(points[0]?.currency ?? "JPY");
  points.forEach((point, i) => {
    if (i > 0) {
      const arrow = document.createElement("span");
      arrow.className = "trail-arrow";
      arrow.textContent = "→";
      cell.appendChild(arrow);
    }
    const step = document.createElement("span");
    step.className = `trail-step${i === points.length - 1 ? " current" : ""}`;
    const price = document.createElement("span");
    price.className = "trail-price";
    price.textContent = fmt.format(point.price);
    const date = document.createElement("span");
    date.className = "trail-date";
    date.textContent = stageDateFormatter.format(new Date(point.scraped_at));
    step.appendChild(price);
    step.appendChild(date);
    cell.appendChild(step);
  });
}

function renderTableRow(product) {
  const { latest, history, offerOver, unconfirmed } = product;
  const fmt = currencyFormatter(latest.currency);
  const isMarkdownFamily = MARKDOWN_EVENT_TYPES.has(latest.event_type);
  const isLimitedFamily = LIMITED_EVENT_TYPES.has(latest.event_type);
  const stagePoints = isMarkdownFamily ? markdownStagePoints(history) : [];
  const periods = isLimitedFamily ? limitedPeriods(history) : [];

  const row = document.createElement("tr");
  row.className = offerOver ? "offer-over" : unconfirmed ? "unconfirmed" : "";

  // 商品名。行の中でリンクになっているのはここだけ(表の中で行全体をリンクに
  // すると、推移の日付を選んでコピーしたいときに誤って開いてしまう)。
  const nameCell = document.createElement("td");
  nameCell.className = "col-name";
  const link = document.createElement("a");
  link.href = latest.url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = latest.product_name || latest.product_id;
  nameCell.appendChild(link);

  const notes = document.createElement("div");
  notes.className = "row-notes";
  const addNote = (text, className) => {
    const note = document.createElement("span");
    note.className = `row-note${className ? ` ${className}` : ""}`;
    note.textContent = text;
    notes.appendChild(note);
  };
  if (offerOver) addNote("終了", "over");
  else if (unconfirmed) addNote(`未確認(最終確認 ${stageDateFormatter.format(new Date(latest.scraped_at))})`, "stale");
  const tableScope = scopeInfoOf(latest);
  if (tableScope) addNote(tableScope.text, "scope");
  const rowScopeChange = scopeChangesOn(history, jstDayOf(latest.scraped_at));
  for (const text of rowScopeChange ? scopeChangeTexts(rowScopeChange) : []) addNote(text, "scope");
  if (latest.price_type === "member") addNote("アプリ会員価格", "member");
  if (latest.price_type === "remarkdown") addNote("再値下げ", "remarkdown");
  const endDateText = formatLimitedPriceEndDate(latest.limited_price_end_date);
  if (endDateText && !offerOver) addNote(endDateText, "end-date");
  if (latest.stock_status === "stock_out") addNote("在庫なし", "sold-out");
  else if (latest.in_stock_size_count != null && latest.in_stock_size_count > 0) {
    addNote(`在庫 色×サイズ${latest.in_stock_size_count}通り`, "sizes");
  }
  if (notes.childElementCount > 0) nameCell.appendChild(notes);
  row.appendChild(nameCell);

  const priceCell = document.createElement("td");
  priceCell.className = "col-price";
  const price = document.createElement("span");
  price.className = "row-price";
  price.textContent = fmt.format(latest.price);
  priceCell.appendChild(price);
  const ref = referencePriceFor(latest);
  const original = ref?.price ?? null;
  if (original != null) {
    const was = document.createElement("div");
    was.className = "row-was";
    const wasPrice = document.createElement("span");
    wasPrice.className = "was-price";
    wasPrice.textContent = `${referenceLabelOf(ref.kind)} ${fmt.format(original)}`;
    const off = document.createElement("span");
    off.className = "discount";
    off.textContent = `${Math.round((1 - latest.price / original) * 100)}%OFF`;
    was.appendChild(wasPrice);
    was.appendChild(off);
    priceCell.appendChild(was);
  }
  row.appendChild(priceCell);

  const stageCell = document.createElement("td");
  stageCell.className = "col-stage";
  const stage = document.createElement("span");
  stage.className = "row-stage";
  stage.textContent = stageCellTextFor(latest, stagePoints, periods);
  stageCell.appendChild(stage);
  const intervalText = formatInterval(
    isMarkdownFamily && stagePoints.length > 1
      ? daysBetween(stagePoints[stagePoints.length - 2].scraped_at, stagePoints[stagePoints.length - 1].scraped_at)
      : isLimitedFamily && periods.length > 1
        ? daysBetween(periods[periods.length - 2].from, periods[periods.length - 1].from)
        : null
  );
  if (intervalText) {
    const interval = document.createElement("div");
    interval.className = "row-interval";
    interval.textContent = intervalText;
    stageCell.appendChild(interval);
  }
  row.appendChild(stageCell);

  const historyCell = document.createElement("td");
  historyCell.className = "col-history";
  if (isMarkdownFamily && stagePoints.length > 0) {
    appendStageTrail(historyCell, stagePoints);
  } else if (isLimitedFamily && periods.length > 0) {
    // 期間限定は1回だけでも周期(いつからいつまで)を出す。表では終了日の注記が
    // 終わった周期に付かないので、ここが「いつの期間限定だったか」の唯一の手がかり。
    historyCell.textContent = formatLimitedPeriods(periods);
  } else {
    historyCell.textContent =
      priceHistoryTextFor({ isMarkdownFamily, isLimitedFamily, stagePoints, periods, history }) ?? "";
  }
  row.appendChild(historyCell);

  return row;
}

function renderTable(products) {
  const wrap = document.createElement("div");
  wrap.className = "table-wrap";
  const table = document.createElement("table");
  table.className = "product-table";

  const head = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const [text, className] of [
    ["商品", "col-name"],
    ["価格", "col-price"],
    ["段階", "col-stage"],
    ["推移", "col-history"],
  ]) {
    const th = document.createElement("th");
    th.scope = "col";
    th.className = className;
    th.textContent = text;
    headRow.appendChild(th);
  }
  head.appendChild(headRow);
  table.appendChild(head);

  const body = document.createElement("tbody");
  for (const product of products) {
    try {
      body.appendChild(renderTableRow(product));
    } catch (err) {
      console.error(`failed to render row for ${product.latest.product_id}`, err);
    }
  }
  table.appendChild(body);
  wrap.appendChild(table);
  return wrap;
}

// 日付チップ。押すとその日に値下げ(期間限定なら期間限定入り)が確認された商品
// だけに絞り込む。以前は読むだけの一覧だったが、「今日値下げされたのはどれで、
// それぞれ何段階目なのか」は日付で切れないと答えが出ない。
// selected は日本時間の暦日、null は「すべて」。
function appendDateFilter(container, entries, { selected, onSelect }) {
  if (entries.length === 0) return;
  const bar = document.createElement("div");
  bar.className = "date-summary";

  const chips = [{ key: null, label: "すべて", count: null }, ...entries];
  for (const chip of chips) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "date-chip";
    // dataset は文字列しか持てないので、「すべて」は空文字で表す。
    btn.dataset.date = chip.key ?? "";
    // 件数は「34件」と書き、ラベルの(火)などの括弧と混ざらないようにする(#127)。
    btn.textContent = chip.count === null ? chip.label : `${chip.label} ${chip.count}件`;
    // 今日の日付には印を付ける。「今朝の値下げはどれか」を探す手間を省くため。
    if (chip.key && chip.key === jstDayOf(new Date())) {
      const mark = document.createElement("span");
      mark.className = "today-mark";
      mark.textContent = "今日";
      btn.prepend(mark);
    }
    const active = (chip.key ?? null) === selected;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
    bar.appendChild(btn);
  }

  bar.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-date]");
    if (!btn) return;
    const day = btn.dataset.date || null;
    // 選択中の日をもう一度押したら解除。指1本で戻れるようにする。
    onSelect(day === selected ? null : day);
  });

  container.appendChild(bar);
}

// 商品1件の「段階」。値下げは何段階目、期間限定は何回目。カードのバッジと
// 同じ数え方(countSuffixFor と同じ材料)を、グループの見出しでも使う。
function stageLabelOf(product) {
  const type = product.latest.event_type;
  if (MARKDOWN_EVENT_TYPES.has(type)) return markdownStageLabel(markdownStageCount(markdownStagePoints(product.history)));
  if (LIMITED_EVENT_TYPES.has(type)) return `期間限定${limitedPeriods(product.history).length}回目`;
  return "値上げ";
}

// 並び順の材料。1段階目→5段階目→期間限定1回目→…→値上げ の順に並べる。
function stageRankOf(label) {
  const n = Number(label.match(/\d+/)?.[0] ?? 0);
  if (label.endsWith("段階目")) return n;
  if (label.startsWith("期間限定")) return 100 + n;
  return 999;
}

// 「2段階目3・5段階目4」。日付でまとめたグループの見出しに添える —
// その日に値下げされた商品が、それぞれ何段階目なのかを開かずに把握するため。
function stageBreakdownOf(products) {
  const counts = new Map();
  for (const product of products) {
    const label = stageLabelOf(product);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => stageRankOf(a[0]) - stageRankOf(b[0]))
    .map(([label, n]) => `${label}${n}`)
    .join("・");
}

// 値段が最後に変わった日時。変わった記録がなければ、最初に見つけた日時。
function changedAtOf(product) {
  const h = product.history;
  for (let i = h.length - 1; i > 0; i--) if (h[i].price !== h[i - 1].price) return h[i].scraped_at;
  return h[0].scraped_at;
}

// 選んでいる並べ替えで並べ直した配列を返す(既定のときはそのまま)。
// 値下げ前の価格が分からない商品は、値下げ額・率の並べ替えでは最後に回す。
function timesOf(p) {
  const type = p.latest.event_type;
  if (LIMITED_EVENT_TYPES.has(type)) return limitedPeriods(p.history).length;
  if (MARKDOWN_EVENT_TYPES.has(type)) return markdownStagePoints(p.history).length;
  return 0;
}

function sortProductsForDisplay(products) {
  if (state.sort === "default") return products;
  const off = (p) => {
    const original = referencePriceFor(p.latest)?.price ?? null;
    return original == null ? null : { amount: original - p.latest.price, rate: 1 - p.latest.price / original };
  };
  const desc = (x, y) => (x == null ? 1 : 0) - (y == null ? 1 : 0) || (x == null ? 0 : y - x);
  const compare = {
    new: (a, b) => desc(new Date(changedAtOf(a)).getTime(), new Date(changedAtOf(b)).getTime()),
    price_asc: (a, b) => a.latest.price - b.latest.price,
    price_desc: (a, b) => b.latest.price - a.latest.price,
    off_amount: (a, b) => desc(off(a)?.amount, off(b)?.amount),
    off_rate: (a, b) => desc(off(a)?.rate, off(b)?.rate),
    // 期間限定は周期の数、値下げは段階の数。同じ回数なら安い順。
    times: (a, b) => timesOf(b) - timesOf(a) || a.latest.price - b.latest.price,
  }[state.sort];
  // 未確認(直近の巡回で見つからなかった)も混ぜて、選んだ基準どおりに並べる(カードのバッジで区別できる)。
  return [...products].sort(compare);
}

// 商品の一覧を、選んでいる表示(表/カード)で組み立てる。
function buildProductList(rawProducts) {
  const products = sortProductsForDisplay(rawProducts);
  if (state.view === "table") return renderTable(products);
  const grid = document.createElement("div");
  grid.className = "grid";
  for (const product of products) {
    try {
      grid.appendChild(renderCard(product));
    } catch (err) {
      console.error(`failed to render card for ${product.latest.product_id}`, err);
    }
  }
  return grid;
}

// 買えない商品(終了した期間限定・在庫なし)の退避先。グループの中にもう一段
// 折りたたみを作って、そこにまとめる。消さないのは「昨日まで並んでいた商品が
// なぜ消えたのか」が分からなくなるためで、開けばこれまでどおりカードが出る。
function buildUnbuyableGroup(products) {
  const group = document.createElement("details");
  group.className = "category-group hidden-group";

  const summary = document.createElement("summary");
  const label = document.createElement("span");
  label.className = "group-label";
  label.textContent = "終了・在庫なし";
  summary.appendChild(label);
  const count = document.createElement("span");
  count.className = "group-count";
  count.textContent = `${products.length}件`;
  summary.appendChild(count);
  group.appendChild(summary);

  let rendered = false;
  group.addEventListener("toggle", () => {
    if (!group.open || rendered) return;
    rendered = true;
    // 終了を後ろへ。在庫なしはまだ復活しうるが、終了した期間限定は戻らない。
    group.appendChild(buildProductList([...products].sort((a, b) => (a.offerOver ? 1 : 0) - (b.offerOver ? 1 : 0))));
  });

  return group;
}

// open: 最初から開いた状態で描く(日付で絞り込んだ直後など、件数が少なく
// 「開く」操作がただの手間になる場面用)。
//
// includeHidden: 終了・在庫なしも畳まずに本編に並べる(過去の週の期間限定を
// 振り返るときは、並ぶ商品がすべて終了済みなので、畳むと何も見えなくなる)。
function appendProductGroup(
  section,
  labelText,
  products,
  { breakdown = false, sortByStage = breakdown, sortByDateOf = null, open = false, includeHidden = false } = {}
) {
  // 買えるものだけを一覧の主役にする。終了した期間限定と在庫なしは、開かないと
  // 出てこない位置(グループ内の「終了・在庫なし」)へ落とす。見出しの件数も
  // 買えるものだけを数える — 「12件」を開いたら8件がもう買えなかった、が
  // いちばん時間を無駄にする。
  const buyable = includeHidden ? products : products.filter((p) => !p.hidden);
  const unbuyable = includeHidden ? [] : products.filter((p) => p.hidden);

  // <details>/<summary> をそのまま使う。開閉の状態・キーボード操作・スクリーン
  // リーダーへの伝わり方が標準で付いてくるので、自前で真似しない。
  const group = document.createElement("details");
  group.className = "category-group";

  const summary = document.createElement("summary");

  const label = document.createElement("span");
  label.className = "group-label";
  label.textContent = labelText;
  // 日付でまとめたグループは、開かなくても「その日の何が何段階目か」が分かる
  // ようにする。段階ごとに分けてしまうと、1日ぶんが細かく割れて読みにくい。
  if (breakdown && buyable.length > 0) {
    const sub = document.createElement("span");
    sub.className = "group-sub";
    sub.textContent = stageBreakdownOf(buyable);
    label.appendChild(sub);
  }
  summary.appendChild(label);

  const count = document.createElement("span");
  count.className = "group-count";
  count.textContent = `${buyable.length}件`;
  summary.appendChild(count);

  // 買えない商品が何件そこに畳まれているかは、開かなくても分かるようにする。
  if (unbuyable.length > 0) {
    const over = document.createElement("span");
    over.className = "group-over";
    over.textContent = `終了・在庫なし ${unbuyable.length}`;
    summary.appendChild(over);
  }
  group.appendChild(summary);

  // 閉じている間はカードを作らない。全カテゴリぶんを最初に組み立てると1,000件
  // 超のカードがDOMに載るが、実際に開かれるのはそのうちのごく一部。初めて
  // 開かれた時に一度だけ描く。
  let rendered = false;
  const renderBody = () => {
    if (rendered) return;
    rendered = true;
    if (buyable.length > 0) {
      // 未確認(直近の巡回で見つからなかった)は後ろへ。日付でまとめたグループは
      // そのうえで段階順に並べる — 見出しの内訳と同じ並びでカードが出る。
      // 段階順にしないときは、カテゴリ順(トップス→シャツ→…)にまとめて並べる。
      const categoryOrder = categoryOrderFor(state.brand, [...new Set(buyable.map((p) => p.category))]);
      const categoryRank = (c) => categoryOrder.indexOf(c);
      const ordered = [...buyable].sort(
        (a, b) =>
          (a.unconfirmed ? 1 : 0) - (b.unconfirmed ? 1 : 0) ||
          (sortByDateOf ? String(sortByDateOf(b) ?? "").localeCompare(String(sortByDateOf(a) ?? "")) : 0) ||
          (sortByStage
            ? stageRankOf(stageLabelOf(a)) - stageRankOf(stageLabelOf(b))
            : categoryRank(a.category) - categoryRank(b.category))
      );
      group.appendChild(buildProductList(ordered));
    }
    if (unbuyable.length > 0) group.appendChild(buildUnbuyableGroup(unbuyable));
  };

  group.addEventListener("toggle", () => {
    if (group.open) renderBody();
  });

  // toggle イベント経由ではなく直接描く。開いた状態を先に立ててからだと、
  // イベントが飛ぶ前に読まれてカードが無いように見えることがある。
  if (open) {
    group.open = true;
    renderBody();
  }

  section.appendChild(group);
}

const countFormatter = new Intl.NumberFormat("ja-JP");

// 曜日タブの見出しに出す「値下げの型」。
//
// 定例 = その曜日に来ればだいたい値下げがある(毎週の入れ替え)。
// 緊急 = 来る週と来ない週がある(在庫処分などの臨時値下げ)。
//
// 判定はデータだけを見て決める。「火曜が定例」と決め打ちにしないのは、値下げの
// 曜日は店側の都合で変わりうるうえ、UNIQLO と GU、MEN と WOMEN で揃っている
// 保証も無いため。観測できた週のうち何週で値下げがあったかで分ける。
const ROUTINE_MIN_DAYS = 2; // 1回だけの曜日を「定例」と呼ばない
const ROUTINE_MIN_RATIO = 0.6; // 観測できた回数の6割以上で値下げがあれば定例
const MARKDOWN_KIND_LABELS = { routine: "定例値下げ", spot: "緊急値下げ" };

function markdownKindOf(stats) {
  const observed = stats.observedDays.size;
  const hitDays = stats.downsByDay.size;
  if (hitDays === 0) return null; // 値下げを一度も確認していない曜日
  return hitDays >= ROUTINE_MIN_DAYS && hitDays / observed >= ROUTINE_MIN_RATIO ? "routine" : "spot";
}

// "2026-09-02"(日本時間の暦日)→ "9/2"。stageDateFormatter は Asia/Tokyo なので、
// UTC の0時として渡せばその日の朝9時＝同じ日として出る。
// "2026-10-06" → "火"。日付グループの見出しで、定例(火)か緊急(木)かを一目で分けるため。
function weekdayJaOf(jstDay) {
  return WEEKDAY_LABELS[new Date(`${jstDay}T00:00:00Z`).getUTCDay()] ?? "";
}

function formatJstDayLabel(jstDay) {
  return stageDateFormatter.format(new Date(`${jstDay}T00:00:00Z`));
}

// 7曜日ぶんの棒(「すべて」タブの中身)。
//
// 棒の長さは件数ではなく変化率(比較1件あたり何回動いたか)にしている。曜日ごとに
// 比較できた商品日数が揃わない — 巡回が失敗した日、商品が一覧から外れた日、
// 記録開始前の日はそのぶん母数が減る — ため、件数をそのまま並べると
// 「巡回できた日が多い曜日」が長く出るだけの図になる。件数は数字で併記する。
function appendWeekdayBars(container, byWeekday) {
  const rateOf = (w) => (w.comparisons === 0 ? 0 : (w.downs + w.ups) / w.comparisons);
  const maxRate = Math.max(...byWeekday.map(rateOf));

  const rows = document.createElement("ul");
  rows.className = "weekday-rows";

  for (const weekday of WEEKDAY_DISPLAY_ORDER) {
    const stats = byWeekday[weekday];
    const rate = rateOf(stats);
    const changes = stats.downs + stats.ups;

    const row = document.createElement("li");
    row.className = "weekday-row";
    // 母数まで画面に並べると7行が読めなくなるので、行そのものに持たせる。
    row.title =
      stats.comparisons === 0
        ? `${WEEKDAY_LABELS[weekday]}曜: 前日と比較できた記録がありません`
        : `${WEEKDAY_LABELS[weekday]}曜: 前日と比較できた${countFormatter.format(stats.comparisons)}件のうち` +
          `${countFormatter.format(changes)}件で価格が動きました(値下げ${countFormatter.format(stats.downs)}・値上げ${countFormatter.format(stats.ups)})`;

    const day = document.createElement("span");
    day.className = "weekday-day";
    day.textContent = WEEKDAY_LABELS[weekday];
    row.appendChild(day);

    // 棒は絵として読むもので、同じ数字が右側に文字でも出ている。
    // 読み上げでは二度手間になるだけなので外す。
    const track = document.createElement("span");
    track.className = "weekday-track";
    track.setAttribute("aria-hidden", "true");
    const fill = document.createElement("span");
    fill.className = "weekday-fill";
    fill.style.width = maxRate > 0 ? `${(rate / maxRate) * 100}%` : "0%";
    // 棒の中の値下げ・値上げの比。0件の側は要素ごと作らない(幅0の要素が
    // border-radius だけ残って点に見えるため)。
    for (const [kind, value] of [["down", stats.downs], ["up", stats.ups]]) {
      if (value === 0) continue;
      const part = document.createElement("span");
      part.className = `weekday-part ${kind}`;
      part.style.flexGrow = String(value);
      fill.appendChild(part);
    }
    track.appendChild(fill);
    row.appendChild(track);

    const counts = document.createElement("span");
    counts.className = "weekday-counts";
    // 0件の曜日は色を落とす。7行のうち動きのある曜日は数えるほどしかなく、
    // すべて同じ濃さで並べると、どこを見ればいいのかが読み取りにくい。
    for (const [kind, word, value] of [["down", "値下げ", stats.downs], ["up", "値上げ", stats.ups]]) {
      const el = document.createElement("span");
      el.className = value === 0 ? `${kind} zero` : kind;
      el.textContent = `${word}${countFormatter.format(value)}`;
      counts.appendChild(el);
    }
    row.appendChild(counts);

    const rateEl = document.createElement("span");
    rateEl.className = "weekday-rate";
    rateEl.textContent = stats.comparisons === 0 ? "—" : `${(rate * 100).toFixed(1)}%`;
    row.appendChild(rateEl);

    rows.appendChild(row);
  }

  container.appendChild(rows);
}

// 曜日タブの中身。その曜日に値下げを確認した日を新しい順に並べ、日付ごとに
// 商品を折りたたむ。「火曜の値下げ」と「木曜の値下げ」を混ぜずに見るための
// 画面なので、セクション(値下げ/期間限定…)やカテゴリではなく日付で切る。
function appendWeekdayDetail(container, weekday, stats) {
  const days = [...stats.downsByDay.keys()].sort().reverse();
  const kind = markdownKindOf(stats);

  const lead = document.createElement("p");
  lead.className = "weekday-lead";
  lead.textContent =
    `${WEEKDAY_LABELS[weekday]}曜は前日と比較できた${countFormatter.format(stats.observedDays.size)}回のうち` +
    `${countFormatter.format(days.length)}回で値下げを確認しました(のべ${countFormatter.format(stats.downs)}件)。` +
    (kind === "routine"
      ? "毎週のように値下げが来る曜日です。"
      : "毎週ではなく、来る週と来ない週がある曜日です。") +
    "見出しの「2段階目3」は、その日に値下げされた商品が何段階目だったかの内訳です。" +
    "カードに出るのは商品の現在の状態で、その日の価格ではありません。";
  container.appendChild(lead);

  for (const day of days) {
    appendProductGroup(
      container,
      `${formatJstDayLabel(day)}(${WEEKDAY_LABELS[weekday]})`,
      stats.downsByDay.get(day),
      // その日の商品が何段階目なのかを見出しに出す。曜日タブは「いつ値下げに
      // なったか」で切った画面なので、「何段階目か」が並んで初めて答えになる。
      { breakdown: true }
    );
  }
}

// 「曜日別の価格変動」パネル。いま選んでいるブランド・性別の全商品が対象。
//
// 上段は曜日タブ。「すべて」は7曜日ぶんの棒、値下げを確認した曜日のタブは
// その曜日に値下げがあった日ごとの商品一覧になる。タブに出す曜日は
// 決め打ちではなく、実際に値下げが検出された曜日だけ(markdownKindOf)。
function appendWeekdaySummary(container, products) {
  const { byWeekday, skippedChanges } = weekdayPriceChangeStats(products);

  const totalComparisons = byWeekday.reduce((sum, w) => sum + w.comparisons, 0);
  if (totalComparisons === 0) return; // 2日以上の履歴がある商品がまだ無い

  const totalChanges = byWeekday.reduce((sum, w) => sum + w.downs + w.ups, 0);

  const section = document.createElement("section");
  section.className = "section weekday-summary";

  const header = document.createElement("div");
  header.className = "section-header";
  const label = document.createElement("span");
  label.className = "label";
  label.textContent = "曜日別の価格変動";
  const count = document.createElement("span");
  count.className = "count";
  count.textContent = `直近${HISTORY_WINDOW_DAYS}日・${countFormatter.format(totalChanges)}件`;
  header.appendChild(label);
  header.appendChild(count);
  section.appendChild(header);

  // 値下げを実際に確認できた曜日だけをタブにする。ブランド・性別を切り替えると
  // 顔ぶれが変わるので、選択中の曜日が消えたら「すべて」に戻す。
  const markdownWeekdays = WEEKDAY_DISPLAY_ORDER.filter((w) => byWeekday[w].downs > 0);
  if (state.weekday !== ALL_WEEKDAYS && !markdownWeekdays.includes(state.weekday)) {
    state = { ...state, weekday: ALL_WEEKDAYS };
  }

  const body = document.createElement("div");
  body.className = "weekday-body";

  const renderBody = () => {
    body.innerHTML = "";
    if (state.weekday === ALL_WEEKDAYS) appendWeekdayBars(body, byWeekday);
    else appendWeekdayDetail(body, state.weekday, byWeekday[state.weekday]);
  };

  if (markdownWeekdays.length > 0) {
    const tabs = document.createElement("div");
    tabs.className = "tabs weekday-tabs";
    for (const value of [ALL_WEEKDAYS, ...markdownWeekdays]) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.dataset.weekday = String(value);
      btn.textContent =
        value === ALL_WEEKDAYS
          ? "すべて"
          : `${WEEKDAY_LABELS[value]}曜(${MARKDOWN_KIND_LABELS[markdownKindOf(byWeekday[value])]})`;
      tabs.appendChild(btn);
    }
    tabs.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-weekday]");
      if (!btn) return;
      const value = btn.dataset.weekday === ALL_WEEKDAYS ? ALL_WEEKDAYS : Number(btn.dataset.weekday);
      if (value === state.weekday) return;
      state = { ...state, weekday: value };
      setActiveTab(tabs, "weekday", String(state.weekday));
      // このパネルの中身だけを描き直す。renderContent() をやり直すと、下の
      // セクションで開いていたカテゴリが全部閉じてしまう。
      renderBody();
    });
    setActiveTab(tabs, "weekday", String(state.weekday));
    section.appendChild(tabs);
  }

  renderBody();
  section.appendChild(body);

  const note = document.createElement("p");
  note.className = "weekday-note";
  // この集計が何を数えていないのかを、数字の隣に置く。
  note.textContent =
    "前日の巡回から価格が変わっていた商品を、変化を確認した曜日で数えています。巡回は日本時間の早朝(3:00と、" +
    "取りこぼし用の4:00)なので、値札が実際に変わったのは前日の巡回以降のどこかです。%と棒の長さは前日と比較できた" +
    "件数に対する割合 — 曜日ごとに比較できた件数が違うためです。期間限定価格が終わって元に戻った商品は値上げに" +
    `数えます。曜日タブの「${MARKDOWN_KIND_LABELS.routine}」は観測できた回数の` +
    `${Math.round(ROUTINE_MIN_RATIO * 100)}%以上で値下げがあった曜日、「${MARKDOWN_KIND_LABELS.spot}」は` +
    "それ以外(来る週と来ない週がある曜日)です。";
  if (skippedChanges > 0) {
    note.textContent +=
      `前日の記録が無く、どちらの日に動いたか決められない変化${countFormatter.format(skippedChanges)}件は数えていません。`;
  }
  section.appendChild(note);

  container.appendChild(section);
}

// 「今日の変動」— 最新の巡回日に価格が動いた(値下げ・初値下げ)か、期間限定に
// 入った商品だけを、カテゴリごとにまとめて出す。巡回がまだ今日分を取り込んで
// いなければ、最新の巡回日の分を出し、そう分かる見出しにする。
function changedOnDay(product, key, day) {
  if (product.hidden) return false;
  if (key === "limited" || key === "first_limited" || key === "member") {
    const periods = limitedPeriods(product.history);
    const current = periods[periods.length - 1];
    return Boolean(current) && jstDayOf(current.from) === day;
  }
  if (key === "price_up") return false;
  const at = DATE_AXIS[key]?.(product);
  return Boolean(at) && jstDayOf(at) === day;
}

// 価格は同じまま、その日に中身だけ変わった商品(Issue #146)。価格が動かないので「今日の変動」に
// 出ず、「緊急値下げ(新色追加)」を拾えていないように見えていた(12/22 極暖ヒートテックカシミヤ
// ブレンドクルーネックT 3色→6色、フェイクファーショートブルゾン 期間限定→値下げ など)。
// その日の最後の行と、前の日の最後の行を比べて、次を返す。どれも無ければ null。
// - colors: 値下げ・期間限定の対象色が増えた(色の一覧どうしで比べる)
// - sizes: 対象サイズが増えた(サイズの一覧どうしで比べる)
// - toMarkdown: 同じ価格のまま、期間限定から値下げに変わった
// 一部の色 → 全色(範囲が all)の広がりは、外れていた色が消えただけの場合と見分けられない
// (all の行は色の一覧を持たない)ので数えない。
function scopeChangesOn(history, day) {
  if (!Array.isArray(history) || history.length < 2) return null;
  let cur = null;
  let prev = null;
  for (const h of history) {
    const d = jstDayOf(h.scraped_at);
    if (d === day) cur = h;
    else if (d < day) prev = h;
  }
  if (!cur || !prev || cur.price !== prev.price) return null;
  const listOf = (h, key, kinds) =>
    h && kinds.includes(h.scope_kind) && Array.isArray(h.scope_detail?.[key]) && h.scope_detail[key].length ? h.scope_detail[key] : null;
  const addedIn = (key, kinds) => {
    const before = listOf(prev, key, kinds);
    const now = listOf(cur, key, kinds);
    if (!before || !now) return null;
    const had = new Set(before.map((c) => String(c.code)));
    const added = now.filter((c) => !had.has(String(c.code)));
    return added.length ? { from: before.length, to: now.length, added } : null;
  };
  const colors = addedIn("colors", ["color", "color_size"]);
  const sizes = addedIn("sizes", ["size", "color_size"]);
  const toMarkdown = LIMITED_EVENT_TYPES.has(prev.event_type) && MARKDOWN_EVENT_TYPES.has(cur.event_type);
  return colors || sizes || toMarkdown ? { colors, sizes, toMarkdown } : null;
}

// 画面に出す短い文。追加分のコードが分かる形にする(「対象カラー追加:15・32・69(3色→6色)」)。
function scopeChangeTexts(info) {
  const out = [];
  if (info.colors) out.push(`対象カラー追加:${info.colors.added.map((c) => c.code).join("・")}(${info.colors.from}色→${info.colors.to}色)`);
  if (info.sizes) out.push(`対象サイズ追加:${info.sizes.added.map((c) => c.name ?? c.code).join("・")}`);
  if (info.toMarkdown) out.push("期間限定→値下げ(同じ価格)");
  return out;
}

// 最新の巡回日時。絞り込み前の全商品から取る(カテゴリで絞っても「今日」の基準は動かさない)。
function latestCrawlOf(bucket) {
  let latestAt = "";
  for (const e of EVENT_TYPE_CONFIG)
    for (const list of Object.values(bucket[e.key] || {}))
      for (const p of list) if (p.latest.scraped_at > latestAt) latestAt = p.latest.scraped_at;
  return latestAt ? { latestAt, latestDay: jstDayOf(latestAt) } : null;
}

function todayChangesOf(bucket, latestDay) {
  const changed = [];
  for (const e of EVENT_TYPE_CONFIG)
    for (const list of Object.values(bucket[e.key] || {}))
      for (const p of list) if (changedOnDay(p, e.key, latestDay)) changed.push(p);
  // 価格は同じまま中身だけ変わった商品(対象の色・サイズの追加、期間限定→値下げ)。同じ商品が初値下げの欄にも入っているので、品番で1回だけ足す。
  const seen = new Set(changed.map((p) => p.latest.product_id));
  for (const e of EVENT_TYPE_CONFIG)
    for (const list of Object.values(bucket[e.key] || {}))
      for (const p of list) {
        if (p.hidden || seen.has(p.latest.product_id) || !scopeChangesOn(p.history, latestDay)) continue;
        seen.add(p.latest.product_id);
        changed.push(p);
      }
  return changed;
}

function appendTodaySection(container, bucket, crawl) {
  if (!crawl) return;
  const { latestAt, latestDay } = crawl;
  const latestTime = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit" }).format(new Date(latestAt));

  const changed = todayChangesOf(bucket, latestDay);
  const isToday = latestDay === jstDayOf(new Date());

  const section = document.createElement("section");
  section.className = "section today-section";
  section.style.setProperty("--status-color", "var(--down)");
  const header = document.createElement("div");
  header.className = "section-header";
  const label = document.createElement("span");
  label.className = "label";
  label.textContent = isToday ? "今日の変動" : `${formatJstDayLabel(latestDay)}の変動`;
  const count = document.createElement("span");
  count.className = "count";
  // いつの巡回の結果なのかを見出しに出す。「今日の変動」が何時時点の話かが分からないと、
  // まだ今朝の分が入っていないのか、本当に変動が無いのかを区別できない。
  count.textContent = `${formatJstDayLabel(latestDay)}(${weekdayJaOf(latestDay)}) ${latestTime}に確認・変動${changed.length}件`;
  header.appendChild(label);
  header.appendChild(count);
  section.appendChild(header);

  if (changed.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "この日に値下げ・期間限定入り・対象の色やサイズが増えた商品はありません。";
    section.appendChild(empty);
  } else {
    const byCategory = new Map();
    for (const p of changed) {
      if (!byCategory.has(p.category)) byCategory.set(p.category, []);
      byCategory.get(p.category).push(p);
    }
    for (const category of categoryOrderFor(state.brand, [...byCategory.keys()])) {
      const group = byCategory.get(category);
      appendProductGroup(section, category, group, {
        breakdown: true,
        sortByStage: false,
        open: changed.length <= AUTO_OPEN_MAX,
      });
    }
  }
  container.appendChild(section);
}

// 検索語の正規化。全角/半角・大文字小文字・ひらがな/カタカナ・長音や記号の違いで外さない。
function normalizeQuery(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u3041-\u3096]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60))
    .replace(/[\s\u30fb\u30fc\-_/・.,、。()（）［］\[\]%％]+/g, "");
}

// 呼び方の違い(略称・通称・表記ゆれ)。同じグループはどれで検索しても互いに当たる。
const SEARCH_SYNONYM_GROUPS = [
  ["ウルトラライトダウン", "ULD", "ライトダウン"],
  ["スウェット", "トレーナー", "スエット"],
  ["パーカー", "パーカ", "フーディ", "フーディー", "フード付き"],
  ["ヒートテック", "HEATTECH"],
  ["エアリズム", "AIRism"],
  ["フリース", "FLEECE", "ボア"],
  ["ジーンズ", "デニム", "ジーパン"],
  ["Tシャツ", "ティーシャツ", "半袖"],
  ["ワイドフィット", "ワイド"],
  ["ストレッチ", "伸縮"],
  ["ブラトップ", "ブラ"],
  ["ソックス", "靴下"],
  ["ジャケット", "ブルゾン", "アウター"],
  ["レギンス", "スパッツ", "タイツ"],
  ["バッグ", "鞄", "カバン"],
  // 素材の表記ゆれ(Issue #101)。名前は「メリノ」だけ、探す側は「メリノウール」、のような割れ方。
  ["メリノウール", "メリノ", "エクストラファインメリノ"],
  ["スフレヤーン", "スフレ"],
  // 「ウール」⇔「毛」は同義語にしない(「裏起毛」「毛玉」に当たるため)。素材構成に毛が
  // あるときは、巡回が属性の文字列に「ウール」を入れている(product-attributes.mjs)。
  ["プレミアムラム", "ラムウール", "ラム"],
  ["カシミヤ", "カシミア"],
  ["コットン", "綿"],
  ["リネン", "麻"],
  ["シルク", "絹"],
  ["タートルネック", "タートル"],
  ["ドライ", "速乾"],
  // 「洗濯機可」は入れない(手洗いだけの商品が「洗濯機可」で当たってしまうため)。
  ["ウォッシャブル", "洗える"],
  ["UVカット", "UVプロテクション"],
].map((g) => g.map(normalizeQuery));

// 一方向の言い換え(広い言葉 → 当たってほしい商品名)。「肌着」で探したらヒートテックやエアリズムも
// 出したいが、「ヒートテック」で探してエアリズムは出さない、という使い方のため同義語とは分ける。
const SEARCH_BROAD_TERMS = {
  "肌着": ["ヒートテック", "エアリズム", "インナー", "ブラトップ", "ブラキャミ"],
  "インナー": ["ヒートテック", "エアリズム", "ブラトップ", "ブラキャミ"],
  "下着": ["ヒートテック", "エアリズム", "ブラトップ", "ブラキャミ", "ボクサー", "ショーツ", "トランクス", "ブリーフ"],
  "防寒": ["ヒートテック", "ウルトラウォーム", "フリース", "ダウン", "ボア", "ウォーム"],
  "あったか": ["ヒートテック", "ウルトラウォーム", "フリース", "ダウン", "ボア", "ウォーム"],
  "暖かい": ["ヒートテック", "ウルトラウォーム", "フリース", "ダウン", "ボア", "ウォーム"],
  "涼しい": ["エアリズム", "ドライ", "メッシュ", "クール"],
  "ズボン": ["パンツ", "ジーンズ", "チノ", "スラックス", "ジョガー", "レギンス"],
  "上着": ["ジャケット", "コート", "ブルゾン", "ダウン", "パーカ", "カーディガン"],
  "アウター": ["ジャケット", "コート", "ブルゾン", "ダウン", "パーカ", "フリース"],
  "ルームウェア": ["ラウンジ", "パジャマ", "スウェット", "リラコ"],
  "部屋着": ["ラウンジ", "パジャマ", "スウェット", "リラコ", "ルームウェア"],
  "ルーム": ["ルームウェア", "ラウンジ", "パジャマ", "リラコ"],
}
const SEARCH_BROAD_NORMALIZED = Object.entries(SEARCH_BROAD_TERMS).map(([k, v]) => [normalizeQuery(k), v.map(normalizeQuery)]);

function bigramsOf(key) {
  const set = new Set();
  for (let i = 0; i < key.length - 1; i++) set.add(key.slice(i, i + 2));
  return set;
}

// 検索語1つ(空白で区切った単位)が、商品の検索用文字列に当たるか。
// 1) そのまま含む 2) 同義語のどれかを含む 3) 3文字以上なら、2文字ずつの一致率で
// 語順の入れ替わり・1文字の違いを許す。
function tokenMatches(token, hay, hayBigrams) {
  if (hay.includes(token)) return true;
  for (const group of SEARCH_SYNONYM_GROUPS) {
    if (group.some((m) => m === token || (token.length >= 3 && m.includes(token)))) {
      if (group.some((m) => hay.includes(m))) return true;
    }
  }
  for (const [k, targets] of SEARCH_BROAD_NORMALIZED) {
    if (k === token && targets.some((m) => hay.includes(m))) return true;
  }
  if (token.length < 3) return false;
  const tb = bigramsOf(token);
  let hit = 0;
  for (const g of tb) if (hayBigrams.has(g)) hit++;
  return tb.size > 0 && hit / tb.size >= 0.75;
}

// 公式の属性(素材構成・素材や形のタグ・パンくず・特徴)の検索用文字列に当たるか。
// 説明文まで入っていて長いので、2文字ずつの一致率(あいまい一致)は使わない。そのまま含むか、
// 同義語のどれかを含むか、広い言葉の言い換えを含むかだけを見る(関係ない商品を拾わないため)。
function attributeMatches(token, attrHay) {
  if (!attrHay) return false;
  if (attrHay.includes(token)) return true;
  for (const group of SEARCH_SYNONYM_GROUPS) {
    if (group.some((m) => m === token) && group.some((m) => attrHay.includes(m))) return true;
  }
  for (const [k, targets] of SEARCH_BROAD_NORMALIZED) {
    if (k === token && targets.some((m) => attrHay.includes(m))) return true;
  }
  return false;
}

// 検索語を空白で区切り、すべての語が商品名・カテゴリ・品番、または公式の属性(素材・形・特徴)の
// どこかに当たる商品を残す。名前に素材や形が入っていない商品も、素材名・形・混率(綿100)で引ける。
function makeProductMatcher(rawQuery) {
  const tokens = String(rawQuery ?? "")
    .split(/[\s\u3000]+/)
    .map(normalizeQuery)
    .filter(Boolean);
  if (!tokens.length) return null;
  return (p) => {
    const l = p.latest || {};
    const nameHay = normalizeQuery(`${l.product_name ?? ""} ${p.category ?? l.category ?? ""}`);
    const hay = nameHay + normalizeQuery(l.product_id ?? "");
    // あいまい一致(2文字ずつ)は商品名・カテゴリだけで見る。品番の数字(例: E485421-000-00 の「10」「00」)
    // まで入れると、「ウール100」が「ウル」「10」「00」でエアリズムウルトラストレッチセットに当たっていた(Issue #110)。
    const hayBigrams = bigramsOf(nameHay);
    const attrHay = attributeSearchTextOf(l.product_id);
    return tokens.every((t) => tokenMatches(t, hay, hayBigrams) || attributeMatches(t, attrHay));
  };
}

function countBuyable(byCategory) {
  return Object.values(byCategory || {}).reduce((n, list) => n + list.filter((p) => !p.hidden).length, 0);
}

// 上部の操作バー: 検索・カテゴリ・セクションタブ。検索窓は作り直すと入力中の
// 文字やフォーカスが飛ぶので、index.html 側に1つだけ置いて中身(選択肢とタブ)だけ描き直す。
function renderToolbar(rawBucket, bucket, crawl) {
  toolbarEl.hidden = false;

  // カテゴリの選択肢はブランドごとに変わる。
  const cats = new Set();
  for (const e of EVENT_TYPE_CONFIG) for (const c of Object.keys(rawBucket[e.key] || {})) cats.add(c);
  const ordered = categoryOrderFor(state.brand, [...cats]);
  if (state.category && !cats.has(state.category)) state.category = null;
  categoryFilterEl.innerHTML = "";
  const all = document.createElement("option");
  all.value = "";
  all.textContent = "全カテゴリ";
  categoryFilterEl.appendChild(all);
  for (const c of ordered) {
    const opt = document.createElement("option");
    opt.value = c;
    opt.textContent = c;
    categoryFilterEl.appendChild(opt);
  }
  categoryFilterEl.value = state.category ?? "";

  const previewCount = (state.gender === "all" ? new Set(previewItemsFor(state.brand, state.gender).map((it) => `${it.name}|${it.price}|${it.normal ?? ""}`)).size : previewItemsFor(state.brand, state.gender).length);
  const tabs = [
    ...(previewCount > 0 ? [{ key: "preview", label: previewNamesOf(previewSetFor(state.brand)).tab, count: previewCount }] : []),
    { key: "today", label: "今日", count: crawl ? todayChangesOf(bucket, crawl.latestDay).filter((p) => !p.hidden).length : 0 },
    ...EVENT_TYPE_CONFIG.map((e) => ({ key: e.key, label: sectionLabelOf(e), count: countBuyable(bucket[e.key]) })),
    { key: "new_arrivals", label: "新作", count: new Set(releasesFor(state.brand, state.gender).filter((r) => !state.category || r.category === state.category).map((r) => r.product_id)).size },
    { key: "trend", label: "曜日の傾向", count: null },
  ];
  sectionTabsEl.innerHTML = "";
  for (const t of tabs) {
    // 0件の一覧のタブは出さない(タブが横にあふれるだけなので)。今日と、いま開いている一覧は残す。
    if (t.count === 0 && t.key !== "today" && t.key !== state.section) continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.section = t.key;
    btn.textContent = t.count === null ? t.label : `${t.label} ${t.count}`;
    const on = !state.query && t.key === state.section;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", String(on));
    sectionTabsEl.appendChild(btn);
  }
  // 件数の足し算が合わない理由(初値下げは値下げにも含む・ユニセックスは男女の両方に入る)を、短く添える。
  let noteEl = document.getElementById("count-note");
  if (!noteEl) {
    noteEl = document.createElement("p");
    noteEl.id = "count-note";
    noteEl.className = "count-note";
    sectionTabsEl.insertAdjacentElement("afterend", noteEl);
  }
  noteEl.textContent =
    state.gender === "all"
      ? "「値下げ」の件数には「初値下げ」の商品も含みます。ユニセックス商品はメンズとウィメンズの両方に入るため、性別ごとの合計は全体より多くなります。"
      : "「値下げ」の件数には「初値下げ」の商品も含みます。ユニセックス商品はメンズとウィメンズの両方に入ります。";
}

// muse-inbox/{brand}.json(Museが置く読み取り結果)。公開リポジトリのrawから読む。無ければ何もしない。
const MUSE_INBOX_BASE = "https://raw.githubusercontent.com/ai-z-lab/uniqlo-gu-tracker/main/muse-inbox";

async function fetchMuseInbox(brand) {
  try {
    const res = await fetch(`${MUSE_INBOX_BASE}/${brand}.json?d=${Math.floor(Date.now() / 300000)}`);
    if (!res.ok) return null;
    const data = await res.json();
    return data && data.brand === brand && Array.isArray(data.items) ? data : null;
  } catch {
    return null;
  }
}

// 同じ性別・同じ商品名なら inbox 側を優先して、先行公開のまとまりに重ねる。
function overlayMuseInbox(data, inbox) {
  const sets = [data, ...(data.extra ?? [])];
  const set = sets.find((s) => s.brand === inbox.brand);
  if (!set) return;
  const keyOf = (it) => `${it.gender ?? ""}|${it.name}`;
  const incoming = new Map(inbox.items.filter((it) => it.name && Number.isFinite(it.price)).map((it) => [keyOf(it), it]));
  // inbox の期間が、いまのまとまりの期間と違うときは、古い期間の商品(先週の感謝祭の価格など)を引き継がない。
  // extra の要素は period を持たず、最上位(data)の期間を引き継ぐので、実際に効く期間で比べる。
  const currentPeriod = set.period ?? data.period;
  const sameWindow = !inbox.period || !currentPeriod || inbox.period === currentPeriod;
  const kept = sameWindow ? set.items.filter((it) => !incoming.has(keyOf(it))) : [];
  // 期間が変わったら、前の期間の開始日(from)を残さない(新しい期間の始まりは period から読む)。
  if (!sameWindow && !inbox.from) delete set.from;
  set.items = [...kept, ...incoming.values()].map((it) => ({ ...it, url: it.url || `https://www.${inbox.brand === "gu" ? "gu-global" : "uniqlo"}.com/jp/ja/search?q=${encodeURIComponent(it.name)}` }));
  for (const k of ["title", "tab", "fact", "checked", "from", "period", "until", "note"]) if (inbox[k]) set[k] = inbox[k];
}

async function fetchPreview() {
  try {
    const res = await fetch(`preview.json?d=${Math.floor(Date.now() / 600000)}`);
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || !Array.isArray(data.items)) return null;
    for (const inbox of await Promise.all(["uniqlo", "gu"].map(fetchMuseInbox))) {
      if (inbox) overlayMuseInbox(data, inbox);
    }
    return data;
  } catch {
    return null;
  }
}

// 表示中のブランド・性別に当てはまる先行公開の商品。期間(until)を過ぎたら出さない。
// ブランドに合う先行公開のまとまり。最上位がGU分、extra に他ブランド分(UNIQLOなど)が入る。
function previewSetFor(brand) {
  if (!previewData) return null;
  const set = [previewData, ...(previewData.extra ?? [])].find((s) => s.brand === brand);
  if (!set) return null;
  if (set === previewData) return { ...previewData };
  // extra(他ブランド分)には、最上位(GU分)の開始日・タブ名・価格の呼び名を引き継がない(年末祭の名前がUNIQLOに出ないように)。
  const { from: _from, tab: _tab, fact: _fact, extra: _extra, ...shared } = previewData;
  return { ...shared, ...set };
}

// 先行公開のまとまりの呼び名。感謝祭・年末祭の先行は GU の preview.json、UNIQLO のチラシ読み取り(muse-inbox)は説明文に「チラシ」が入る。
// 先行公開のタブ名は tab があればそれ、無ければ見出し(「年末祭 先行公開」なら「年末祭 先行」)から作る(Issue #135)。
// チラシの分を「感謝祭 先行公開」と出さないために、中身で呼び分ける(Museが title を置けばそれを優先)。
function previewNamesOf(set) {
  const fromFlyer = /チラシ/.test(set?.note ?? "");
  // fact(価格の種類の呼び名)は、チラシ由来では感謝祭の「感謝価格」を引き継いで出さない。
  const ownFact = set?.fact && set.fact !== "感謝価格" ? set.fact : "";
  return {
    tab: fromFlyer ? "期間限定予想" : set?.tab || String(set?.title ?? "").replace(/公開$/, "").trim() || "感謝祭 先行",
    title: fromFlyer && (!set.title || set.title === previewData?.title) ? "期間限定予想" : set.title,
    fact: fromFlyer ? ownFact || "チラシ掲載価格(予想)" : set?.fact ?? "アプリ会員 感謝価格",
  };
}

// 先行公開の商品のカテゴリ。巡回データに同じ商品があればその分類、無ければ巡回と同じ規則(docs/category-rules.mjs)で商品名から決める。
// 以前はここに規則の写しを持っていて、巡回側と食い違った(Issue #167)。
function previewCategoryOf(brand, it) {
  return previewCategoryFor(brand, it.name, trackerMatchesFor(brand, it).map((c) => c.category));
}

// 自動点検(.github/workflows/page-check.yml)用。?check で開いたときだけ、期間限定予想の中身を window に出す。
// チラシ(muse-inbox)の各商品が、出ている(カテゴリつき)・継続品で外した・期間外 のどれかを点検が突き合わせる。
function exposePageCheck() {
  const brands = {};
  for (const brand of ["uniqlo", "gu"]) {
    const set = previewSetFor(brand);
    if (!set) continue;
    const visible = new Set(forecastVisibleItemsOf(set));
    brands[brand] = {
      tab: previewNamesOf(set).tab,
      fallback: FALLBACK_CATEGORY[brand],
      items: set.items.map((it) => ({
        name: it.name,
        gender: it.gender ?? null,
        price: it.price,
        status: visible.has(it)
          ? forecastContinuingOf(brand, set, it) ? "continuing" : "shown"
          : forecastItemVisible(it, { setStart: previewStartOf(set), setUntil: set.until, today: jstDayOf(new Date()) }) ? "arrived" : "out_of_period",
        started: forecastItemStarted(it, { setStart: previewStartOf(set), today: jstDayOf(new Date()) }),
        category: previewCategoryOf(brand, it),
        fromTracker: trackerMatchesFor(brand, it).some((c) => c.category),
        goods: isGoodsName(it.name),
        start: forecastItemStartOf(it, previewStartOf(set)),
        until: it.until || set.until || null,
      })),
      today: jstDayOf(new Date()),
      latestLimitedDay: latestLimitedDayByBrand.get(brand) ?? null,
      lastCrawlAt: lastCrawlAtAll,
    };
  }
  window.__pageCheck = { appVersion: document.querySelector('script[src*="app.js"]')?.getAttribute("src") ?? null, brands };
}

// 通常価格が書かれていない先行の商品(チラシ読み取りなど)に、巡回データの通常価格を突き合わせる。
// 商品名(表記ゆれを除いた一致)と性別が合う商品が巡回データにあり、通常価格が1つに決まるときだけ使う。
// 決まらない・巡回データに無い商品は、価格のみで「通常価格 未確認」と出す。
let trackerNormalByName = new Map();
// 表記ゆれを除く: 「 - 色」「/タイプ」の後ろと、KIDS/BABYの頭を落とす。「(コラボ名)」は残す(コラボ品に、ふつうの品の通常価格を当てない)。
function previewNameKey(name) {
  return String(name ?? "").normalize("NFKC").split(/\s[–-]\s|\//)[0].replace(/^\s*(kids|baby)\s*/i, "").replace(/\s+/g, "").toLowerCase();
}
// チラシの商品名の頭の KIDS/BABY は、巡回データの kids/baby の商品だけに合わせる(大人向けの価格を当てない)。
function previewAudienceOf(name) {
  const m = String(name ?? "").normalize("NFKC").match(/^\s*(kids|baby)\b/i);
  return m ? m[1].toLowerCase() : "";
}
function buildTrackerNormalLookup(rows) {
  const todayJst = jstDayOf(new Date());
  const lastCrawlDay = lastCrawlDayOf(rows);
  const latestById = new Map();
  for (const row of rows) {
    const cur = latestById.get(row.product_id);
    if (!cur || new Date(row.scraped_at) > new Date(cur.scraped_at)) latestById.set(row.product_id, row);
  }
  const map = new Map();
  for (const latest of latestById.values()) {
    // 通常価格は、定価欄または事前に記録した通常価格(regular_prices)があるときだけ使う。
    // 期間限定が終わっても、記録の価格は戻った価格に更新されない(通常価格に戻っただけの商品は記録しない)ので、
    // 終了後のいまの価格を通常価格とはみなさない。
    const original = originalPriceOf(latest);
    const key = `${latest.brand}|${previewNameKey(latest.product_name)}`;
    if (!map.has(key)) map.set(key, []);
    // 「いま」の価格は、最新の巡回で確認でき、期間限定が終わっていない行だけ使う(古い・終了した価格を出さない)。
    const fresh = !isLimitedOfferOver(latest, todayJst) && (lastCrawlDay === null || jstDayOf(latest.scraped_at) >= lastCrawlDay);
    map.get(key).push({ gender: latest.gender || "unknown", original, current: fresh ? latest.price : null, category: latest.category || null });
  }
  return map;
}
function trackerMatchesFor(brand, it) {
  return (trackerNormalByName.get(`${brand}|${previewNameKey(it.name)}`) ?? []).filter(
    (c) => {
      const aud = previewAudienceOf(it.name);
      if (aud) return c.gender === aud;
      if (c.gender === "kids" || c.gender === "baby") return false;
      return !it.gender || c.gender === it.gender || c.gender === "unisex" || c.gender === "unknown";
    },
  );
}
// 通常価格が分からない商品に、巡回データの「いまの価格」を1つに決まるときだけ添える。
function trackerCurrentFor(brand, it) {
  const cur = [...new Set(trackerMatchesFor(brand, it).map((c) => c.current).filter((v) => v != null))];
  return cur.length === 1 ? cur[0] : null;
}
function trackerNormalFor(brand, it) {
  const found = trackerMatchesFor(brand, it);
  const originals = [...new Set(found.map((c) => c.original).filter((v) => v != null))];
  return originals.length === 1 ? originals[0] : null;
}

// チラシの期間限定予想が始まる日("YYYY-MM-DD")。from があればそれ、無ければ period の
// 最初の「月/日」に until(無ければ checked)の年を当てる(12/28〜1/3 のような年またぎは前年)。
function previewStartOf(set) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(set?.from ?? "")) return set.from;
  const m = String(set?.period ?? "").normalize("NFKC").match(/(\d{1,2})\/(\d{1,2})/);
  const ref = String(set?.until || set?.checked || "").match(/^(\d{4})-(\d{2})/);
  if (!m || !ref) return null;
  const month = Number(m[1]);
  const year = Number(ref[1]) - (set?.until && month > Number(ref[2]) ? 1 : 0);
  return `${year}-${String(month).padStart(2, "0")}-${String(m[2]).padStart(2, "0")}`;
}

// ブランドごとの、期間限定の記録が最後に入った日(日本時間)。期間限定予想を消す基準に使う。
let latestLimitedDayByBrand = new Map();

function latestLimitedDaysOf(rows) {
  const map = new Map();
  for (const row of rows) {
    if (!LIMITED_EVENT_TYPES.has(row.event_type)) continue;
    const day = jstDayOf(row.scraped_at);
    if (day && !(map.get(row.brand) >= day)) map.set(row.brand, day);
  }
  return map;
}

// 期間限定予想は、商品の開始日を迎え、その商品の本物の期間限定が巡回で記録されたら出さない(Issue #107)。
// 開始日からは本物の期間限定価格が一覧に出るので、予想と並ぶと二重表示になるため。
// 記録されたかは商品ごとに、最新の巡回の期間限定と「同じ商品・同じ価格・同じ終了日」で突き合わせる(継続品と同じ見分け方)。
// 以前はブランドの期間限定の記録がその日に1件でも入ったら消していたため、公式サイトの切り替え(2〜3時ごろ)より前の
// 巡回(0時台)で、まだ移っていない1/3開始分まで消え、どこにも出なくなった(Issue #175)。
// 開始日は商品ごとに見る(12/30号と1/1開始分が同じチラシに並ぶとき、12/30の巡回で1/1開始分まで消さない。Issue #160)。
function forecastVisibleItemsOf(set) {
  const isForecast = previewNamesOf(set).tab === "期間限定予想";
  const opts = {
    setStart: previewStartOf(set),
    setUntil: set.until,
    today: jstDayOf(new Date()),
    arrived: isForecast ? (it) => forecastArrivedOf(set.brand, set, it) : undefined,
  };
  return set.items.filter((it) => forecastItemVisible(it, opts));
}

// 開始日を迎えた予想の商品が、巡回で本物の期間限定として記録されたか(Issue #175)。
function forecastArrivedOf(brand, set, it) {
  return Boolean(continuingMatchOf(brand, it, set.until, continuingCandidates));
}

// いま期間限定中で、そのまま続く商品(継続品)の候補。期間限定予想から継続品を外すのに使う(Issue #155)。
let continuingCandidates = [];

// 期間限定予想のうち、いま期間限定中で同じ価格・同じ終了日のまま続く商品(継続品)。
// 継続品は一覧の「期間限定」に出ているので、予想には出さない(明日から始まるように二重に見えるため)。
function forecastContinuingOf(brand, set, it) {
  if (previewNamesOf(set).tab !== "期間限定予想") return null;
  return continuingMatchOf(brand, it, set.until, continuingCandidates);
}

function previewSetItemsFor(brand, gender) {
  const set = previewSetFor(brand);
  if (!set) return null;
  const visible = forecastVisibleItemsOf(set);
  if (visible.length === 0) return null;
  return { set, items: visible.filter((it) => gender === "all" || !it.gender || it.gender === gender) };
}

// 継続品として予想から外した商品の数(見出しの下の説明に出す)。
function previewSkippedCountFor(brand, gender) {
  const found = previewSetItemsFor(brand, gender);
  if (!found) return 0;
  const skipped = found.items.filter((it) => forecastContinuingOf(brand, found.set, it));
  return gender === "all" ? new Set(skipped.map((it) => `${it.name}|${it.price}`)).size : skipped.length;
}

function previewItemsFor(brand, gender) {
  const found = previewSetItemsFor(brand, gender);
  if (!found) return [];
  return found.items
    .filter((it) => !forecastContinuingOf(brand, found.set, it))
    .map((it) => {
      if (it.normal != null) return it;
      const normal = trackerNormalFor(brand, it);
      if (normal != null) return { ...it, normal, normalFromTracker: true };
      const nowPrice = trackerCurrentFor(brand, it);
      return nowPrice != null ? { ...it, nowPrice, normalUnknown: true } : { ...it, normalUnknown: true };
    });
}

function appendPreviewSection(container) {
  const set = previewSetFor(state.brand);
  // 選んでいる並べ替えを、先行公開のカードにも効かせる(「新しい順」と既定は公開データの並びのまま)。
  const sortKeys = {
    price_asc: (a, b) => a.price - b.price,
    price_desc: (a, b) => b.price - a.price,
    // 通常価格が分からない商品(チラシのみ)は値引き順の最後に回す。
    off_amount: (a, b) => (b.normal ? b.normal - b.price : -1) - (a.normal ? a.normal - a.price : -1),
    off_rate: (a, b) => (b.normal ? 1 - b.price / b.normal : -1) - (a.normal ? 1 - a.price / a.normal : -1),
  };
  const matcher = makeProductMatcher(state.query);
  let items = previewItemsFor(state.brand, state.gender)
    .map((it) => ({ ...it, category: previewCategoryOf(state.brand, it) }))
    // 上の「カテゴリ」「検索」の絞り込みを、先行公開の一覧にも効かせる。
    .filter((it) => (!state.category || it.category === state.category) && (!matcher || matcher({ latest: { product_name: it.name }, category: it.category })));
  // 「すべて」では、男女どちらにも出す商品(性別なし)や、同じ商品名・同じ価格のメンズ/ウィメンズを1枚にまとめる。
  if (state.gender === "all") {
    const merged = new Map();
    for (const it of items) {
      const key = `${it.name}|${it.price}|${it.normal ?? ""}`;
      const found = merged.get(key);
      if (!found) merged.set(key, { ...it, genders: new Set(it.gender ? [it.gender] : []) });
      else if (it.gender) found.genders.add(it.gender);
    }
    items = [...merged.values()];
  }
  const sorted = Boolean(sortKeys[state.sort]);
  if (sorted) items.sort(sortKeys[state.sort]);
  const section = document.createElement("section");
  section.className = "section";
  section.style.setProperty("--status-color", "var(--status-limited)");
  const header = document.createElement("div");
  header.className = "section-header";
  const label = document.createElement("span");
  label.className = "label";
  label.textContent = `${previewNamesOf(set).title}(${set.period})`;
  const count = document.createElement("span");
  count.className = "count";
  count.textContent = `${items.length}件`;
  header.appendChild(label);
  header.appendChild(count);
  section.appendChild(header);

  const note = document.createElement("p");
  note.className = "count-note";
  note.textContent = `${set.note}(確認 ${set.checked.slice(5).replace("-", "/")})`;
  section.appendChild(note);
  const skippedCount = previewSkippedCountFor(state.brand, state.gender);
  if (skippedCount > 0) {
    const skippedNote = document.createElement("p");
    skippedNote.className = "count-note";
    skippedNote.textContent = `いま期間限定中で、同じ価格・同じ期間のまま続く${skippedCount}品は、一覧の「期間限定」に出ているのでここには出していません。`;
    section.appendChild(skippedNote);
  }

  const fmt = new Intl.NumberFormat("ja-JP", { style: "currency", currency: "JPY", maximumFractionDigits: 0 });
  // チラシ由来(期間限定予想)のカードは、ふだんの「期間限定」のカードと同じ形にする(本人の指摘、2026-11-26)。
  // 「予想」であることはタブ名と見出しで分かるので、カード側には特別なバッジを付けない。
  const fromFlyer = previewNamesOf(set).tab === "期間限定予想";
  const makeCard = (it) => {
    const card = document.createElement("a");
    card.className = "card";
    card.href = it.url;
    card.target = "_blank";
    card.rel = "noopener noreferrer";

    const topRow = document.createElement("div");
    topRow.className = "top-row";
    const title = document.createElement("h2");
    title.textContent = it.name;
    topRow.appendChild(title);
    const badge = document.createElement("span");
    badge.className = "status-badge";
    badge.style.setProperty("--status-color", "var(--status-limited)");
    badge.textContent = fromFlyer
      ? EVENT_TYPE_CONFIG.find((e) => e.key === "limited")?.label ?? "期間限定"
      : `${(String(set.period ?? "").match(/^\d{1,2}\/\d{1,2}/) ?? ["11/20"])[0]}から`;
    topRow.appendChild(badge);
    card.appendChild(topRow);

    const priceRow = document.createElement("div");
    priceRow.className = "price-row";
    const price = document.createElement("span");
    price.className = "price";
    price.textContent = fmt.format(it.price);
    priceRow.appendChild(price);
    // 予想価格が通常価格と同額なら、値下げとは限らないので「通常」は出さない。
    // 通常価格が分からないときは、巡回データの「いまの価格」と比べる(同額なら「いま」だけ)。
    const baseLabel = it.normal ? "通常" : it.nowPrice ? "いま" : "";
    const base = it.normal || it.nowPrice || 0;
    if (base && !(it.normal && it.normal === it.price)) {
      const was = document.createElement("span");
      was.className = "was-price";
      was.textContent = `${baseLabel} ${fmt.format(base)}`;
      priceRow.appendChild(was);
      // 通常価格より安いときだけ「○%OFF」と「−¥○○○」を出す(同額・高いときは通常価格だけ)。
      // ふだんのカードと同じ並び(%OFF、続けて金額)にそろえる。
      if (it.price < base) {
        const off = document.createElement("span");
        off.className = "discount";
        off.textContent = `${Math.round((1 - it.price / base) * 100)}%OFF`;
        priceRow.appendChild(off);
        const amount = document.createElement("span");
        amount.className = "delta down";
        amount.textContent = `−${fmt.format(base - it.price)}`;
        priceRow.appendChild(amount);
      }
    }
    card.appendChild(priceRow);

    const facts = document.createElement("div");
    facts.className = "facts";
    // チラシ由来は、価格の種類の印も「通常価格 未確認」の印も付けない(通常価格が決まらない商品は、価格だけ出す)。
    if (!fromFlyer) {
      const fact = document.createElement("span");
      fact.className = "fact";
      fact.textContent = previewNamesOf(set).fact;
      facts.appendChild(fact);
    }
    // まとまりより後に始まる商品(12/30号のチラシの中の1/1開始分など)は、開始日の印を付ける(Issue #160)。
    const laterStart = fromFlyer ? forecastLaterStartOf(it, previewStartOf(set)) : null;
    // 開始日を迎えたのに、巡回でまだ本物の期間限定が記録されていない商品(公式サイトの切り替え前・巡回待ち)。
    // 消さずに残し、切り替え待ちと分かる印を付ける(Issue #175)。
    const waiting = previewNamesOf(set).tab === "期間限定予想" && forecastItemStarted(it, { setStart: previewStartOf(set), today: jstDayOf(new Date()) });
    if (waiting) {
      const t = document.createElement("span");
      t.className = "fact fact-condition";
      t.textContent = "公式サイトの切り替え待ち";
      facts.appendChild(t);
    } else if (laterStart) {
      const t = document.createElement("span");
      t.className = "fact fact-condition";
      t.textContent = `${Number(laterStart.slice(5, 7))}月${Number(laterStart.slice(8, 10))}日から`;
      facts.appendChild(t);
    }
    // 「一部の色・サイズのみ」「オンライン限定」など、対象に条件がある商品は、カードに目立つ印を付ける。
    for (const tag of Array.isArray(it.tags) ? it.tags : []) {
      const t = document.createElement("span");
      t.className = "fact fact-condition";
      t.textContent = tag;
      facts.appendChild(t);
    }
    const genderKey = it.genders ? (it.genders.size === 1 ? [...it.genders][0] : "") : it.gender ?? "";
    const genderLabel = { men: "メンズ", women: "ウィメンズ" }[genderKey] ?? "";
    if (genderLabel) {
      const g = document.createElement("span");
      // ふだんのカードと同じ性別の印(先頭に置く)。
      g.className = `fact gender-chip gender-${genderKey}`;
      g.textContent = genderLabel;
      facts.insertBefore(g, facts.firstChild);
    }
    card.appendChild(facts);

    // 対象範囲の注記(「〜は対象外」「サイズ110〜160cm」など)。Museが scope に書いた文をそのまま小さく出す。
    if (typeof it.scope === "string" && it.scope.trim()) {
      const scope = document.createElement("div");
      scope.className = "ident";
      scope.textContent = it.scope.trim();
      card.appendChild(scope);
    }

    // 品番が分かる商品は、巡回の記録と比べて「前回の期間限定」「いまの値下げ」を添える(Issue #135)。
    // 先行公開の価格が前回と同じ・いまの値下げと同じなら、実質の値下げではないと分かるようにする。
    if (it.productId) {
      const history = rowsByProduct.get(`${state.brand}-${it.productId}`) ?? [];
      const comparison = previewComparisonOf(history, { start: forecastItemStartOf(it, previewStartOf(set)), lastCrawlDay: lastCrawlDayAll });
      for (const line of previewComparisonLines(it.price, comparison)) {
        const el = document.createElement("div");
        el.className = line.warn ? "ident preview-compare warn" : "ident preview-compare";
        el.textContent = line.text;
        card.appendChild(el);
      }
    }

    // ふだんの期間限定のカードと同じ「12月3日まで」の行(チラシ由来のとき)。
    // 商品ごとに終了日が違うチラシ(12/27・1/3まで など)は、商品の until を優先する(Issue #138)。
    const endDateText = fromFlyer ? formatLimitedPriceEndDate(it.until || set.until) : null;
    if (endDateText) {
      const endDate = document.createElement("div");
      endDate.className = "end-date";
      endDate.textContent = endDateText;
      card.appendChild(endDate);
    }

    return card;
  };
  const addGrid = (parent, list) => {
    const grid = document.createElement("div");
    grid.className = "grid";
    for (const it of list) grid.appendChild(makeCard(it));
    parent.appendChild(grid);
  };
  if (items.length === 0) {
    const empty = document.createElement("p");
    empty.className = "count-note";
    empty.textContent = "条件に合う商品はありません。";
    section.appendChild(empty);
  } else if (sorted) {
    // 並べ替え中は、カテゴリで分けず1つの一覧にして並べる(ほかの一覧と同じ)。
    addGrid(section, items);
  } else {
    // 既定はカテゴリ別にまとめる。見出しに件数を出す。
    const byCategory = new Map();
    for (const it of items) {
      if (!byCategory.has(it.category)) byCategory.set(it.category, []);
      byCategory.get(it.category).push(it);
    }
    for (const category of categoryOrderFor(state.brand, [...byCategory.keys()])) {
      const list = byCategory.get(category);
      if (!list) continue;
      const head = document.createElement("h3");
      head.className = "preview-category";
      head.textContent = `${category}　${list.length}件`;
      section.appendChild(head);
      addGrid(section, list);
    }
  }
  container.appendChild(section);
}

function appendSearchResults(container, bucket) {
  const section = document.createElement("section");
  section.className = "section";
  section.style.setProperty("--status-color", "var(--text)");
  const header = document.createElement("div");
  header.className = "section-header";
  const label = document.createElement("span");
  label.className = "label";
  label.textContent = `「${state.query.trim()}」の検索結果`;
  const count = document.createElement("span");
  count.className = "count";
  header.appendChild(label);
  header.appendChild(count);
  section.appendChild(header);

  let total = 0;
  for (const e of EVENT_TYPE_CONFIG) {
    const list = Object.values(bucket[e.key] || {}).flat();
    if (list.length === 0) continue;
    total += list.length;
    appendProductGroup(section, sectionLabelOf(e), list, {
      breakdown: e.key === "markdown" || e.key === "limited",
      sortByStage: false,
      open: true,
    });
  }
  count.textContent = `${total}件`;
  if (total === 0) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "一致する商品はありません(値下げ・期間限定の一覧に載っている商品だけが対象です)。";
    section.appendChild(empty);
  }
  container.appendChild(section);
}

function renderContent() {
  contentEl.innerHTML = "";
  contentEl.style.setProperty("--brand-color", BRAND_CONFIG[state.brand].color);

  let bucket = index?.[state.brand]?.[state.gender];
  const hasAny = bucket && EVENT_TYPE_CONFIG.some((e) => bucket[e.key] && Object.keys(bucket[e.key]).length > 0);

  if (!hasAny) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "このブランド・性別に該当する商品データがまだありません。";
    contentEl.appendChild(empty);
    return;
  }

  const rawBucket = bucket;
  const everyProduct = EVENT_TYPE_CONFIG.flatMap((e) => Object.values(rawBucket[e.key] || {}).flat());
  const crawl = latestCrawlOf(rawBucket);
  latestCrawlDay = crawl?.latestDay ?? null;

  // カテゴリと検索語で絞った bucket。以降のセクションはすべてこれを使う。
  const query = makeProductMatcher(state.query);
  bucket = {};
  for (const e of EVENT_TYPE_CONFIG) {
    const byCat = {};
    for (const [cat, list] of Object.entries(rawBucket[e.key] || {})) {
      if (state.category && cat !== state.category) continue;
      const kept = query ? list.filter(query) : list;
      if (kept.length) byCat[cat] = kept;
    }
    bucket[e.key] = byCat;
  }

  renderToolbar(rawBucket, bucket, crawl);

  // 検索中は、どのセクションかに関わらず一致した商品を種類ごとに全部出す。
  // 「この商品いまいくら?」に1画面で答えるため。
  if (query) {
    appendSearchResults(contentEl, bucket);
    return;
  }

  // 一度に1セクションだけ出す。全部を縦に並べると、見たい一覧まで長く
  // スクロールすることになる(上のタブで切り替える)。
  if (state.section === "preview") {
    if (previewItemsFor(state.brand, state.gender).length > 0) {
      appendPreviewSection(contentEl);
      return;
    }
    state = { ...state, section: "today" };
  }
  if (state.section === "new_arrivals") {
    appendNewArrivalsSection(contentEl);
    return;
  }
  if (state.section === "today") {
    appendTodaySection(contentEl, bucket, crawl);
    return;
  }
  if (state.section === "trend") {
    appendWeekdaySummary(contentEl, everyProduct.filter((p) => !state.category || p.category === state.category));
    return;
  }

  for (const eventConfig of EVENT_TYPE_CONFIG) {
    if (eventConfig.key !== state.section) continue;
    const byCategory = bucket[eventConfig.key];
    if (!byCategory) continue;
    const categories = Object.keys(byCategory);
    if (categories.length === 0) continue;

    const allProducts = categories.flatMap((c) => byCategory[c]);
    // 見出しにもチップにも「いま買えるもの」だけを数えて出す。終了・在庫なしは
    // カテゴリの中の折りたたみに落ちているので、何件あるかは括弧で添える
    // (件数の書き込みは renderGroups が担当 — 絞り込みで変わるため)。
    const buyableProducts = allProducts.filter((p) => !p.hidden);

    const section = document.createElement("section");
    section.className = "section";
    section.style.setProperty("--status-color", `var(--status-${eventConfig.key})`);

    const header = document.createElement("div");
    header.className = "section-header";
    const label = document.createElement("span");
    label.className = "label";
    label.textContent = sectionLabelOf(eventConfig);
    const count = document.createElement("span");
    count.className = "count";
    header.appendChild(label);
    header.appendChild(count);
    section.appendChild(header);

    const dateOf = DATE_AXIS[eventConfig.key] ?? null;
    const dateBucket = DATE_BUCKET[eventConfig.key] ?? DAY_BUCKET;

    const chipsHost = document.createElement("div");
    const groupsHost = document.createElement("div");
    // 期間限定は過去の週も振り返れるようにする。過去の週の商品は定義上すべて
    // 終了済みなので、買えるものだけを数えると過去の週のチップが1つも出ない。
    const reviewsPastPeriods = eventConfig.key === "limited";
    const dateEntries = dateOf
      ? groupProductsByDate(reviewsPastPeriods ? allProducts : buyableProducts, dateOf, dateBucket)
      : [];
    const currentBucketKey = dateBucket.keyOf(jstDayOf(new Date()));
    // 既定は直近の日付。「今日は何が値下げになったか」がこのダッシュボードを
    // 開く理由なので、全期間を混ぜた一覧より先にその日の分を出す(期間限定は
    // 今週の分)。値上げだけは「すべて」から。
    // 並べ替え中は、直近の日付だけに絞らず、全期間をまとめて並べる(日付のチップで絞れる)。
    let selectedDate =
      state.sort === "default" && DEFAULT_TO_LATEST_DATE.has(eventConfig.key) ? (dateEntries[0]?.key ?? null) : null;

    const renderGroups = () => {
      groupsHost.innerHTML = "";
      const shown =
        selectedDate === null
          ? allProducts
          : allProducts.filter((p) => dateBucketKeyOf(p, dateOf, dateBucket) === selectedDate);
      // 過去の週を選んだときは、終了済みも本編として並べる(色も落とさない)。
      const pastPeriod = reviewsPastPeriods && selectedDate !== null && selectedDate < currentBucketKey;
      groupsHost.classList.toggle("past-period", pastPeriod);
      const shownBuyable = pastPeriod ? shown : shown.filter((p) => !p.hidden);
      const shownUnbuyable = shown.length - shownBuyable.length;
      // 絞り込み中はその日の件数を出す。見出しの数字と目の前の一覧がずれると、
      // どちらが本当なのか確かめようがない。
      count.textContent =
        (selectedDate === null ? "" : dateBucket.countLabelOf(selectedDate)) +
        `${shownBuyable.length}件` +
        (shownUnbuyable > 0 ? `(ほかに終了・在庫なし ${shownUnbuyable}件)` : "");

      if (state.sort !== "default") {
        // 並べ替え中は、日付やカテゴリで分けず、いま見ている商品を1つの一覧にして並べる。
        appendProductGroup(groupsHost, `すべて（${SORT_LABELS[state.sort]}）`, shown, {
          sortByStage: false,
          includeHidden: pastPeriod,
          open: true,
        });
      } else if (eventConfig.key === "markdown" && selectedDate === null && state.markdownGroup === "date") {
        // 値下げは「いつ下がったか」が主軸。段階でまとめると、ある日に何が
        // 下がったかを見るのに段階グループを全部開いて回ることになる。
        // 日付ごと(新しい順)にまとめ、段階は見出しの内訳とカードのバッジで読む。
        const byDay = new Map();
        const undated = [];
        for (const product of shown) {
          const key = dateBucketKeyOf(product, dateOf, dateBucket);
          if (!key) {
            undated.push(product);
            continue;
          }
          if (!byDay.has(key)) byDay.set(key, []);
          byDay.get(key).push(product);
        }
        const days = [...byDay.keys()].sort((a, b) => (a < b ? 1 : -1));
        days.forEach((day, i) => {
          const group = byDay.get(day);
          appendProductGroup(groupsHost, dateBucket.labelOf(day), group, {
            breakdown: true,
            sortByStage: false,
            open: i === 0 && group.filter((p) => !p.hidden).length <= AUTO_OPEN_MAX,
          });
        });
        if (undated.length > 0) appendProductGroup(groupsHost, "日付不明", undated, { sortByStage: false });
      } else {
        const byCategoryNow = new Map();
        for (const product of shown) {
          if (!byCategoryNow.has(product.category)) byCategoryNow.set(product.category, []);
          byCategoryNow.get(product.category).push(product);
        }
        for (const category of categoryOrderFor(state.brand, [...byCategoryNow.keys()])) {
          const group = byCategoryNow.get(category);
          appendProductGroup(groupsHost, category, group, {
            // 期間限定は「何回目の周期か」が段階に相当する。初値下げ・初期間限定は
            // 定義上いつも1回目なので、内訳を出しても情報が増えない。
            // 値下げで日付を選んだときは、カテゴリの見出しに「2段階目3・3段階目1」を
            // 添える — その日に下がった商品が何段階目かを開かずに読むため。
            breakdown: (selectedDate !== null && eventConfig.key === "limited") || eventConfig.key === "markdown",
            sortByStage: eventConfig.key !== "markdown",
            // 値下げをカテゴリでまとめたときは、グループの中を新しく下がった順に並べる。
            sortByDateOf: eventConfig.key === "markdown" ? dateOf : null,
            includeHidden: pastPeriod,
            open: selectedDate !== null && group.filter((p) => pastPeriod || !p.hidden).length <= AUTO_OPEN_MAX,
          });
        }
      }

      if (shown.length === 0) {
        const empty = document.createElement("div");
        empty.className = "empty";
        empty.textContent = "この期間に確認された商品はありません。";
        groupsHost.appendChild(empty);
      }
    };

    if (dateOf) {
      const renderChips = () => {
        chipsHost.innerHTML = "";
        appendDateFilter(chipsHost, dateEntries, {
          selected: selectedDate,
          onSelect: (day) => {
            selectedDate = day;
            renderChips();
            renderGroups();
          },
        });
      };
      renderChips();
      section.appendChild(chipsHost);
    }

    // 値下げだけ「まとめ方」を切り替えられる。日付ごとが既定、カテゴリごとにすると
    // 「シャツで今どれが下がっているか」を日付をまたいで見られる。
    if (eventConfig.key === "markdown") {
      const sw = document.createElement("div");
      sw.className = "view-switch group-switch";
      const lab = document.createElement("span");
      lab.className = "view-switch-label";
      lab.textContent = "まとめ方";
      sw.appendChild(lab);
      const tabs = document.createElement("div");
      tabs.className = "tabs view-tabs";
      tabs.setAttribute("role", "group");
      for (const [mode, text] of [["date", "日付"], ["category", "カテゴリ"]]) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.mode = mode;
        btn.textContent = text;
        tabs.appendChild(btn);
      }
      const sync = () => {
        for (const btn of tabs.querySelectorAll("button")) {
          const on = btn.dataset.mode === state.markdownGroup;
          btn.classList.toggle("active", on);
          btn.setAttribute("aria-pressed", String(on));
        }
      };
      tabs.addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-mode]");
        if (!btn || btn.dataset.mode === state.markdownGroup) return;
        state.markdownGroup = btn.dataset.mode;
        saveMarkdownGroup(state.markdownGroup);
        sync();
        renderGroups();
      });
      sync();
      sw.appendChild(tabs);
      section.appendChild(sw);
    }

    renderGroups();
    section.appendChild(groupsHost);

    contentEl.appendChild(section);
  }

  if (!contentEl.hasChildNodes()) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "この条件に該当する商品はありません。";
    contentEl.appendChild(empty);
  }
}

function setActiveTab(container, attr, value) {
  for (const btn of container.querySelectorAll("button")) {
    const isActive = btn.dataset[attr] === value;
    btn.classList.toggle("active", isActive);
    // 選択状態を色だけに頼らせない。スクリーンリーダーには押下状態として
    // 伝わり、ハイコントラスト設定などで配色が置き換わる環境でも意味が残る。
    btn.setAttribute("aria-pressed", String(isActive));
  }
}

function updateTabs() {
  // データの無い区分のタブは隠す(GU にはベビーの一覧が無い等)。選んでいた区分が
  // 隠れたら ALL に戻す。
  if (index) {
    for (const btn of genderTabsEl.querySelectorAll("button[data-gender]")) {
      const g = btn.dataset.gender;
      btn.hidden = g !== "all" && !index[state.brand]?.[g];
    }
    if (state.gender !== "all" && !index[state.brand]?.[state.gender]) state = { ...state, gender: "all" };
  }
  setActiveTab(brandTabsEl, "brand", state.brand);
  setActiveTab(genderTabsEl, "gender", state.gender);
  setActiveTab(viewTabsEl, "view", state.view);
  applyBrandTheme();
}

// ページ全体(ヘッダーの帯など)の色を選択中のブランドに合わせる。
// スマホのブラウザのアドレスバーの色(theme-color)も同じ色にする。
const THEME_COLOR = { uniqlo: "#e60012", gu: "#0b2d84" };
function applyBrandTheme() {
  document.documentElement.dataset.brand = state.brand;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta && THEME_COLOR[state.brand]) meta.setAttribute("content", THEME_COLOR[state.brand]);
}

brandTabsEl.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-brand]");
  if (!btn) return;
  state = { ...state, brand: btn.dataset.brand };
  updateTabs();
  renderContent();
});

genderTabsEl.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-gender]");
  if (!btn) return;
  state = { ...state, gender: btn.dataset.gender };
  updateTabs();
  renderContent();
});

viewTabsEl.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-view]");
  if (!btn || btn.dataset.view === state.view) return;
  state = { ...state, view: btn.dataset.view };
  saveView(state.view);
  updateTabs();
  renderContent();
});

// 値下げ・期間限定の対象範囲(全色全サイズでないときだけ表示)。
// scripts/product-scope.mjs の describeScope と同じ文面にしてある。
const SCOPE_LABELS = {
  color: "一部の色のみ",
  size: "一部のサイズのみ",
  color_size: "一部の色・サイズのみ",
};
// "uniqlo-E450536-000-01" → "450536"(公式サイトの品番の表記)。
function productNumberOf(productId) {
  const m = String(productId ?? "").match(/-E?(\d{6})-\d{3}/i);
  return m ? m[1] : null;
}

// カードの「品番 450536 ・ 対象カラー 03 GRAY / 09 BLACK」。
function identLineOf(row) {
  const parts = [];
  const number = productNumberOf(row?.product_id);
  if (number) parts.push(`品番 ${number}`);
  const kind = row?.scope_kind;
  const scopedColors = (kind === "color" || kind === "color_size") ? row?.scope_detail?.colors : null;
  const groupColors = productAttributes.get(row?.product_id)?.colors ?? [];
  const colors = scopedColors?.length ? scopedColors : groupColors;
  if (colors.length) {
    // 範囲の記録に色名が無いときは、公式の属性の色名で補う(同じ価格グループの色なので一致する)。
    const nameByCode = new Map(groupColors.filter((c) => c.name).map((c) => [c.code, c.name]));
    const names = colors.map((c) => {
      const name = c.name ?? nameByCode.get(c.code);
      return name ? `${c.code} ${name}` : c.code;
    });
    parts.push(`対象カラー ${names.join(" / ")}`);
  }
  return parts.join(" ・ ");
}

function scopeInfoOf(row) {
  const kind = row?.scope_kind;
  const label = SCOPE_LABELS[kind];
  if (!label) return null;
  const detail = row.scope_detail ?? null;
  const parts = [];
  const titleLines = [];
  if (detail?.colors?.length && (kind === "color" || kind === "color_size")) {
    parts.push(`${detail.colors.length}/${detail.total_colors}色`);
    titleLines.push("対象の色: " + detail.colors.map((c) => (c.name ? `${c.name}(${c.code})` : c.code)).join("、"));
  }
  if (detail?.sizes?.length && (kind === "size" || kind === "color_size")) {
    const names = detail.sizes.map((x) => x.name ?? x.code);
    parts.push(kind === "size" ? names.join("・") : `${detail.sizes.length}/${detail.total_sizes}サイズ`);
    titleLines.push("対象のサイズ: " + names.join("・"));
  }
  return { text: parts.length ? `${label}(${parts.join("、")})` : label, title: titleLines.join("\n") };
}

const PRICE_EVENT_COLUMNS =
  "product_id, product_name, brand, gender, category, event_type, url, price, list_price, currency, price_type, stock_status, in_stock_size_count, scraped_at, limited_price_end_date";
// 対象範囲の列(migration 0012)。DBにまだ無い間は、これを付けた問い合わせが失敗する。
// その場合は範囲なしで読み直す(範囲が出ないだけで、価格の表示は止めない)。
const SCOPE_COLUMNS = ", scope_kind, scope_detail";
// 商品写真の列(migration 0013)。考え方は範囲の列と同じで、無ければ写真なしで読む。
const IMAGE_COLUMNS = ", image_url";
let priceEventColumns = PRICE_EVENT_COLUMNS + SCOPE_COLUMNS + IMAGE_COLUMNS;

// PostgREST は1リクエストで返す行数に上限を持っていて、超えた分は
// エラーにならず黙って切り捨てられる。このプロジェクトの上限は1,000行。
//
// 2026-08-25 に実際にこれで壊れていた。上限を付けずに scraped_at の昇順で
// 取っていたため、全3,057行のうち「いちばん古い1,000行」(8/15〜8/22)だけが
// 返り、8/23以降が丸ごと見えなくなっていた。巡回は毎朝成功して書き込めて
// いたのに、公開サイトだけが数日前で止まって見えていた。
//
// range で最後まで辿る。降順で取るのは失敗の仕方を変えるため — 何かの理由で
// 全件を取り切れなくても、欠けるのは古い履歴であって現在の価格ではない。
// buildIndex は商品ごとに時系列へ並べ直すので、渡す順序は問わない。
const PAGE_SIZE = 1000;
// 1日あたり約900行増えるため、無制限に読むと表示までの待ち時間と通信量が
// 際限なく伸びる。値下げの段階も期間限定の周期もこの範囲に収まる。
const HISTORY_WINDOW_DAYS = 35;
// 窓を広げすぎた時の保険。ここに達したら、黙って切り捨てず気づけるようにする。
const MAX_ROWS = 80000;
// 窓の境目。price_events(窓の中)と price_change_points(窓より前)で同じ値を使い、
// 重なりも抜けも出さない。
const HISTORY_SINCE = new Date(Date.now() - HISTORY_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();

// 窓より前の変化点を読む。ビューがまだ無い・読めないときは空にして、窓の中だけの
// 計算に戻す(段階が少なく出るだけで、一覧は止めない)。
function groupOlderChangePoints(rows) {
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.product_id)) map.set(r.product_id, []);
    map.get(r.product_id).push(normalizeListingRow(r));
  }
  return map;
}

// 巡回の最後に作る軽いデータ(site_snapshot、migration 0022)。価格の記録と、それより前の変化点が
// 1行にまとまっていて、表から1,000行ずつ読むより速い。price_events の最新の記録と同じ時点で
// 作られたときだけ使い、違えば(巡回中・作り損ね・まだ無い) null を返して、今までどおり表から読む。
async function fetchSnapshot() {
  try {
    const [snapRes, latestRes] = await Promise.all([
      supabase.from("site_snapshot").select("built_at, events_since, older_before, latest_scraped_at, payload").eq("id", "main").maybeSingle(),
      supabase.from("price_events").select("scraped_at").order("scraped_at", { ascending: false }).limit(1),
    ]);
    if (snapRes.error || latestRes.error) return null;
    const snap = snapRes.data;
    const liveLatest = latestRes.data?.[0]?.scraped_at;
    return snapshotUsable(snap, { liveLatest, historySince: HISTORY_SINCE }) ? snap : null;
  } catch (err) {
    console.warn("軽いデータを読めませんでした(表から読みます):", err?.message ?? err);
    return null;
  }
}

async function fetchOlderChangePoints() {
  try {
    // 一部の色だけの値下げを見分ける列(0019)。まだ無いときは列なしで読み直す。
    // 商品名・ブランド・性別・カテゴリは、窓より前にしか記録のないコラボ商品を
    // ニュースの発売日と結ぶのに使う(それより前のコラボの集計)。
    let columns = "product_id, event_type, price, list_price, currency, scraped_at, limited_price_end_date, price_type, product_name, brand, gender, category" + SCOPE_COLUMNS;
    // 以前は列の有無を1行だけ読んで確かめてから読んでいた(ビューの計算が1回余分にかかる)。
    // いまは最初のページで確かめ、列が無いときだけ列を外して読み直す。
    if (LEGACY_FETCH) {
      const probe = await supabase.from("price_change_points").select(columns).limit(1);
      if (probe.error) columns = columns.replace(SCOPE_COLUMNS, "");
    }
    const fetchPage = (from, withCount) =>
      supabase
        .from("price_change_points")
        .select(columns, withCount ? { count: "exact" } : undefined)
        .lt("scraped_at", HISTORY_SINCE)
        .order("product_id", { ascending: true })
        .order("scraped_at", { ascending: true })
        .range(from, from + PAGE_SIZE - 1);
    // このビューは1ページごとに全履歴を計算し直すので、同時に頼みすぎると時間切れで落ちることがある
    // (落ちると値下げの段階が直近の範囲だけになる)。同時は3枚までにし、落ちたら1枚ずつ読み直す。
    let res = await fetchAllPages(fetchPage, { ...pagedOptions(3, 4), maxRows: 100000 });
    if (res.error && /scope_/.test(`${res.error.message ?? ""}`) && columns.includes(SCOPE_COLUMNS)) {
      columns = columns.replace(SCOPE_COLUMNS, "");
      res = await fetchAllPages(fetchPage, { ...pagedOptions(3, 4), maxRows: 100000 });
    }
    if (res.error) {
      console.warn("price_change_points を1枚ずつ読み直します:", res.error?.message ?? res.error);
      res = await fetchAllPages(fetchPage, { pageSize: PAGE_SIZE, concurrency: 1, useCount: false, maxRows: 100000 });
    }
    if (res.error) throw res.error;
    return groupOlderChangePoints(res.rows);
  } catch (err) {
    console.warn("price_change_points を読めませんでした(値下げの段階は直近の範囲だけで数えます):", err?.message ?? err);
    return new Map();
  }
}

async function fetchPriceEvents() {
  const since = HISTORY_SINCE;
  const fetchPage = (from, withCount) =>
    supabase
      .from("price_events")
      .select(priceEventColumns, withCount ? { count: "exact" } : undefined)
      .gte("scraped_at", since)
      .order("scraped_at", { ascending: false })
      .range(from, from + PAGE_SIZE - 1);

  // 以前は数ページずつ順に待って読んでいた(キッズ追加後は35日で4万行近く、7〜8往復)。
  // いまは最初のページで行数を受け取り、残りを並行して頼む(paged-fetch.mjs)。
  if (LEGACY_FETCH) await fetchPage(0); // 以前の「列の確かめ」の1往復(比べ用)
  // まだDBに無い列(範囲・写真)を外して読み直す。どちらが欠けていても価格は出す。
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetchAllPages(fetchPage, { ...pagedOptions(8, 6), maxRows: MAX_ROWS });
    const message = `${res.error?.message ?? ""}`;
    if (res.error && /image_url/.test(message) && priceEventColumns.includes(IMAGE_COLUMNS)) {
      console.warn("image_url 列がまだDBに無いため、写真なしで読み込みます");
      priceEventColumns = priceEventColumns.replace(IMAGE_COLUMNS, "");
      continue;
    }
    if (res.error && /scope_/.test(message) && priceEventColumns.includes(SCOPE_COLUMNS)) {
      console.warn("scope_kind 列がまだDBに無いため、対象範囲なしで読み込みます");
      priceEventColumns = priceEventColumns.replace(SCOPE_COLUMNS, "");
      continue;
    }
    if (res.error) return { rows: null, error: res.error };
    if (res.truncated) console.warn(`price_events: ${MAX_ROWS}行の上限に達しました。これより古い履歴は読み込んでいません。`);
    return { rows: res.rows, error: null };
  }
  return { rows: null, error: new Error("price_events を読めませんでした") };
}

// 画面上部の「最終更新」。今朝の巡回がもう入ったのか、まだ昨日のデータなのかを
// 開いてすぐ分かるようにする(巡回はGitHub側の混雑で数時間遅れる日がある)。
const updatedTimeFormatter = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function renderUpdated(rows) {
  const latest = rows.reduce((max, r) => (r.scraped_at > max ? r.scraped_at : max), "");
  if (!latest) return;
  const today = jstDayOf(new Date());
  const latestDay = jstDayOf(latest);
  const fresh = latestDay === today;

  updatedEl.innerHTML = "";
  const badge = document.createElement("span");
  badge.className = `updated-badge ${fresh ? "fresh" : "stale"}`;
  badge.textContent = fresh ? "今日の巡回済み" : "今日はまだ巡回前";
  updatedEl.appendChild(badge);

  const when = document.createElement("span");
  when.textContent = `最終確認 ${updatedTimeFormatter.format(new Date(latest))}(${weekdayJaOf(latestDay)})`;
  updatedEl.appendChild(when);
  updatedEl.hidden = false;

  // 巡回中は記録が途中までしか入っていない(UNIQLOは済んだがGUはまだ、など)。
  // そのまま「今日の変動なし」と読まれないよう、巡回中であることを出す。
  // リポジトリは公開なので、GitHubのAPIを認証なしで読める。失敗しても黙って何もしない。
  checkCrawlInProgress().then((running) => {
    if (!running) return;
    badge.className = "updated-badge running";
    badge.textContent = "巡回中・反映途中";
    const note = document.createElement("span");
    note.className = "updated-note";
    note.textContent = "10分ほどで揃います。揃ってから再読み込みしてください";
    updatedEl.appendChild(note);
  });
}

async function checkCrawlInProgress() {
  try {
    const base = "https://api.github.com/repos/ai-z-lab/uniqlo-gu-tracker/actions/workflows/scrape.yml/runs?per_page=1&status=";
    for (const status of ["in_progress", "queued"]) {
      const res = await fetch(base + status, { headers: { Accept: "application/vnd.github+json" } });
      if (!res.ok) return false;
      const body = await res.json();
      if ((body.total_count ?? 0) > 0) return true;
    }
  } catch {
    // ネットワーク・回数制限などは表示に影響させない。
  }
  return false;
}

// 通常価格の記録を全件読む。表がまだ無い・読めないときは空にして、通常価格が出ない
// だけで他の表示には影響させない。
async function fetchRegularPrices() {
  const map = new Map();
  try {
    const res = await fetchAllPages(
      (from, withCount) =>
        supabase
          .from("regular_prices")
          .select("product_id, regular_price", withCount ? { count: "exact" } : undefined)
          .order("product_id", { ascending: true })
          .range(from, from + PAGE_SIZE - 1),
      pagedOptions(4, 1),
    );
    if (res.error) throw res.error;
    const data = res.rows;
    for (const r of data) map.set(r.product_id, r.regular_price);
  } catch (err) {
    console.warn("regular_prices を読めませんでした(通常価格は出しません):", err?.message ?? err);
    return new Map();
  }
  return map;
}

// ライン名の対応を全件読む。表がまだ無い・読めないときは空にして、バッジが出ない
// だけで他の表示には影響させない。
async function fetchProductLines() {
  const map = new Map();
  try {
    const res = await fetchAllPages(
      (from, withCount) =>
        supabase
          .from("product_lines")
          .select("product_id, line_label", withCount ? { count: "exact" } : undefined)
          .order("product_id", { ascending: true })
          .order("line_key", { ascending: true })
          .range(from, from + PAGE_SIZE - 1),
      pagedOptions(4, 1),
    );
    if (res.error) throw res.error;
    const data = res.rows;
    for (const r of data) {
      const list = map.get(r.product_id) ?? [];
      if (!list.includes(r.line_label)) list.push(r.line_label);
      map.set(r.product_id, list);
    }
  } catch (err) {
    console.warn("product_lines を読めませんでした(ライン名は出しません):", err?.message ?? err);
    return new Map();
  }
  return map;
}

// 販売場所の制限フラグを読む。48時間以内に確認できた行だけ使う(外れた商品を出さない)。
// 表が無い・読めないときは空にして、バッジが出ないだけにする。
async function fetchProductFlags() {
  const map = new Map();
  try {
    const since = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const res = await fetchAllPages(
      (from, withCount) =>
        supabase
          .from("product_flags")
          .select("product_id, flag_key", withCount ? { count: "exact" } : undefined)
          .gte("checked_at", since)
          .order("product_id", { ascending: true })
          .order("flag_key", { ascending: true })
          .range(from, from + PAGE_SIZE - 1),
      pagedOptions(4, 1),
    );
    if (res.error) throw res.error;
    const data = res.rows;
    for (const r of data) {
      const list = map.get(r.product_id) ?? [];
      if (!list.includes(r.flag_key)) list.push(r.flag_key);
      map.set(r.product_id, list);
    }
  } catch (err) {
    console.warn("product_flags を読めませんでした(店舗バッジは出しません):", err?.message ?? err);
    return new Map();
  }
  return map;
}

// 公式の属性を全件読む。表がまだ無い・読めないときは空にして、検索が商品名だけになり、
// 対象カラーが出ないだけにする。
async function fetchProductAttributes() {
  const map = new Map();
  try {
    const res = await fetchAllPages(
      (from, withCount) =>
        supabase
          .from("product_attributes")
          .select("product_id, search_text, colors", withCount ? { count: "exact" } : undefined)
          .order("product_id", { ascending: true })
          .range(from, from + PAGE_SIZE - 1),
      pagedOptions(4, 1),
    );
    if (res.error) throw res.error;
    const data = res.rows;
    for (const r of data) {
      map.set(r.product_id, { search: normalizeQuery(r.search_text ?? ""), colors: Array.isArray(r.colors) ? r.colors : [] });
    }
  } catch (err) {
    console.warn("product_attributes を読めませんでした(検索は商品名だけ・対象カラーは出しません):", err?.message ?? err);
    return new Map();
  }
  return map;
}

// --- 新作・新色・近日販売予定(product_releases) ---
//
// 巡回(scripts/new-arrivals.mjs)が公式の「新作」「新色・新柄」「近日販売予定」の印から
// 色ごとに記録している。発売日(release_date)は公式データの新作の開始日。近日販売予定は
// 「1月中旬」のような公式の表示だけで、日付は出していない(推定で埋めない)。
// 古い商品の発売日は公式データに無いため、2026-12-14 以降に見えた商品だけが対象。
let productReleases = [];
// 商品ごとの価格の記録(直近の price_events と、それより前の変化点)。発売から何日で
// 期間限定・値下げになったかを数えるのに使う。
// 価格グループ(末尾の -00 / -01 など)をまたいで集める。値下げになった色は別のグループに
// 移るので(scripts/product-scope.mjs)、発売時の -00 だけを見ると値下げを見落とす。
let rowsByProduct = new Map();
const baseProductId = (id) => String(id).replace(/-\d{2}$/, "");

async function fetchProductReleases() {
  const rows = [];
  try {
    const res = await fetchAllPages(
      (from, withCount) =>
        supabase
          .from("product_releases")
          .select("product_id, color_code, brand, product_code, name, color_name, gender, category, lines, image_url, sizes, release_kind, release_date, release_period_label, release_month, release_period, coming_soon_at, first_price, on_sale, online_only, limited_store, first_seen_at, last_seen_at", withCount ? { count: "exact" } : undefined)
          .order("product_id", { ascending: true })
          .order("color_code", { ascending: true })
          .range(from, from + PAGE_SIZE - 1),
      pagedOptions(4, 1),
    );
    if (res.error) throw res.error;
    const data = res.rows;
    rows.push(...data);
  } catch (err) {
    console.warn("product_releases を読めませんでした(新作のタブは出しません):", err?.message ?? err);
    return [];
  }
  return rows;
}

// --- コラボの発売日(collab_news) ---
//
// 特別コラボの発売日は、ニュースの見出しに出たものを巡回(scripts/collab-news.mjs)が記録している。
// 公式の新作欄より前に分かるので、近日販売予定の横に添え、2026-12-14 より前に出た
// コラボ商品の「発売から何日で期間限定・値下げになったか」にも使う。
let collabNews = [];

async function fetchCollabNews() {
  try {
    const { data, error } = await supabase
      .from("collab_news")
      .select("brand, collab_key, collab_label, release_date, match_lines, match_names, articles, article_count")
      .order("release_date", { ascending: false })
      .limit(2000);
    if (error) throw error;
    return data ?? [];
  } catch (err) {
    console.warn("collab_news を読めませんでした(コラボの発売日は出しません):", err?.message ?? err);
    return [];
  }
}

// scripts/collab-news-lib.mjs の normalizeText / containsTerm と同じ決まり。
const COLLAB_SEPARATORS = /[\s・･:：'’"“”「」『』【】()（）\[\]〈〉《》.,、。!！?？＆&\/\\=＝_~〜-]/g;
function normalizeCollabText(s) {
  return String(s ?? "").normalize("NFKC").toUpperCase().replace(COLLAB_SEPARATORS, "");
}
// 英字で終わる(始まる)名前は、すぐ隣が英字なら別の語とみなす(UNIQLO U と UNIQLO UT)。
// 間に空白や記号があれば別の語として扱う。
function containsCollabTerm(text, term) {
  const t = normalizeCollabText(term);
  if (!t) return false;
  const spaced = String(text ?? "").normalize("NFKC").toUpperCase().replace(COLLAB_SEPARATORS, " ");
  let compact = "";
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
  let from = 0;
  for (;;) {
    const i = compact.indexOf(t, from);
    if (i < 0) return false;
    const j = i + t.length;
    const okBefore = !/[A-Z0-9]/.test(t[0]) || gap[i] || !/[A-Z]/.test(compact[i - 1] ?? "");
    const okAfter = !/[A-Z0-9]/.test(t[t.length - 1]) || gap[j] || !/[A-Z]/.test(compact[j] ?? "");
    if (okBefore && okAfter) return true;
    from = i + 1;
  }
}

// その商品(名前とライン名)に当てはまるコラボの発売日(新しい順)。
function collabNewsForProduct(brand, name, lineLabels) {
  const lines = new Set((lineLabels ?? []).map(normalizeCollabText));
  return collabNews.filter(
    (n) =>
      n.brand === brand &&
      ((n.match_lines ?? []).some((l) => lines.has(normalizeCollabText(l))) ||
        (n.match_names ?? []).some((m) => containsCollabTerm(name, m)))
  );
}

function collabNewsLink(n) {
  const a = (n.articles ?? [])[0];
  return a?.url && /^https:\/\//.test(a.url) ? a.url : null;
}

const RELEASE_GENDER_KEYS = {
  WOMEN: ["women"],
  MEN: ["men"],
  KIDS: ["kids"],
  GIRLS: ["kids"],
  BOYS: ["kids"],
  BABY: ["baby"],
  男女兼用: ["men", "women"],
  ユニセックス: ["men", "women"],
  UNISEX: ["men", "women"],
};

function releasesFor(brand, gender) {
  return productReleases.filter(
    (r) => r.brand === brand && (gender === "all" || (RELEASE_GENDER_KEYS[r.gender] ?? []).includes(gender))
  );
}

// 色ごとの行を、商品ごと(同じ日・同じ予定の色はまとめる)に寄せる。
function groupReleaseRows(rows, keyOf) {
  const groups = new Map();
  for (const r of rows) {
    const key = `${keyOf(r)}|${r.product_id}`;
    const g = groups.get(key) ?? { key: keyOf(r), product_id: r.product_id, rows: [] };
    g.rows.push(r);
    groups.set(key, g);
  }
  return [...groups.values()];
}

const RELEASE_KIND_LABELS = { new: "新作", new_color: "新色・新柄", resale: "再販", pre_sales: "先行販売", coming_soon: "近日販売予定" };
const LIMITED_TYPES = new Set(["limited", "first_limited", "member"]);
const MARKDOWN_TYPES = new Set(["markdown", "first_markdown"]);

function daysBetweenJst(fromDay, toDay) {
  return Math.round((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86400000);
}

function releaseDayLabel(day) {
  return `${formatJstDayLabel(day)}(${weekdayJaOf(day)})`;
}

// 発売日が分かっている商品について、発売日以降に初めて期間限定・値下げで記録された日。
function releaseToDiscount(products) {
  const out = [];
  for (const p of products) {
    const history = (rowsByProduct.get(baseProductId(p.product_id)) ?? []).slice().sort((a, b) => (a.scraped_at < b.scraped_at ? -1 : 1));
    // GU のアプリ会員まとめ買い(1点は定価のまま会員価格の一覧に載る)は期間限定に数えない。
    // まとめ買いのまま前より安くなったものは値下げとして数える(一覧の表と同じ扱い、Issue #124)。
    // 値下げ・期間限定が一部の色だけのとき(scope_kind が color)は、発売した色が
    // 含まれる行だけを数える。新色の発売日に、前からある色の値下げを数えないため。
    const coversReleased = (h) => {
      if (h.scope_kind !== "color" && h.scope_kind !== "color_size") return true;
      if (!p.colorCodes) return true;
      const colors = h.scope_detail?.colors;
      if (!Array.isArray(colors) || colors.length === 0) return true;
      return colors.some((c) => p.colorCodes.has(String(c.code)));
    };
    let maxSoFar = -Infinity;
    const classified = [];
    for (const h of history) {
      let type = h.event_type;
      if (isBulkListingRow(h)) type = h.price < maxSoFar ? "markdown" : null;
      maxSoFar = Math.max(maxSoFar, h.price);
      if (type && coversReleased(h)) classified.push({ ...h, event_type: type });
    }
    const firstOf = (types) => {
      const row = classified.find((h) => types.has(h.event_type) && jstDayOf(h.scraped_at) >= p.releaseDate);
      return row ? { day: jstDayOf(row.scraped_at), price: row.price, days: daysBetweenJst(p.releaseDate, jstDayOf(row.scraped_at)) } : null;
    };
    out.push({ ...p, limited: firstOf(LIMITED_TYPES), markdown: firstOf(MARKDOWN_TYPES) });
  }
  return out;
}

function median(values) {
  if (values.length === 0) return null;
  const v = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : Math.round((v[mid - 1] + v[mid]) / 2);
}

function productUrlOfRelease(r) {
  const origin = r.brand === "gu" ? "https://www.gu-global.com" : "https://www.uniqlo.com";
  const pg = String(r.product_id).match(/-(\d{2})$/)?.[1];
  return `${origin}/jp/ja/products/${r.product_code}${pg ? `/${pg}` : ""}`;
}

// まだ発売日が出ていない商品に当てはまる、ニュースの発売日(今日の7日前以降)。
// 公式の「○月中旬」などがあるときは、その月の日付だけを使う。
function newsDateForUpcoming(r) {
  const today = jstDayOf(new Date());
  const from = new Date(Date.parse(`${today}T00:00:00Z`) - 7 * 86400000).toISOString().slice(0, 10);
  const lines = [...String(r.lines ?? "").split("、").filter(Boolean), ...(productLines.get(r.product_id) ?? [])];
  const candidates = collabNewsForProduct(r.brand, r.name, lines)
    .filter((n) => n.release_date >= from)
    .filter((n) => !r.release_month || n.release_date.slice(0, 7) === String(r.release_month).slice(0, 7))
    .sort((a, b) => (a.release_date < b.release_date ? -1 : 1));
  return candidates[0] ?? null;
}

function releaseLine(group, { showSoonDate = false } = {}) {
  const first = group.rows[0];
  const li = document.createElement("li");
  li.className = "release-item";
  if (first.image_url) {
    const img = document.createElement("img");
    img.src = first.image_url;
    img.alt = "";
    img.loading = "lazy";
    img.className = "release-thumb";
    li.appendChild(img);
  }
  const body = document.createElement("div");
  body.className = "release-body";
  const a = document.createElement("a");
  a.href = productUrlOfRelease(first);
  a.target = "_blank";
  a.rel = "noopener";
  a.className = "release-name";
  a.textContent = first.name;
  body.appendChild(a);

  const meta = document.createElement("div");
  meta.className = "release-meta";
  const parts = [];
  const prices = [...new Set(group.rows.map((r) => r.first_price).filter((v) => v != null))];
  parts.push(prices.length ? prices.map((v) => yen(v)).join("・") : "価格不明");
  const colors = group.rows.map((r) => r.color_name ?? r.color_code).join("・");
  parts.push(`${group.rows.length}色(${colors})`);
  meta.textContent = parts.join(" / ");
  body.appendChild(meta);

  const badges = document.createElement("div");
  badges.className = "release-badges";
  const addBadge = (text, cls = "") => {
    const b = document.createElement("span");
    b.className = `release-badge ${cls}`.trim();
    b.textContent = text;
    badges.appendChild(b);
  };
  const kinds = [...new Set(group.rows.map((r) => r.release_kind))];
  for (const k of kinds) if (k !== "new" && k !== "coming_soon") addBadge(RELEASE_KIND_LABELS[k] ?? k);
  if (group.rows.some((r) => r.limited_store)) addBadge("一部店舗");
  if (group.rows.some((r) => r.online_only)) addBadge("オンライン");
  if (first.lines) addBadge(first.lines, "line");
  if (showSoonDate) {
    const news = newsDateForUpcoming(first);
    if (news) addBadge(`ニュースでは ${releaseDayLabel(news.release_date)} 発売`, "news");
    const at = group.rows.map((r) => r.coming_soon_at).filter(Boolean).sort()[0];
    if (at) addBadge(`公式データの予定 ${releaseDayLabel(jstDayOf(at))}・未確定`, "soon");
  }
  if (badges.childElementCount) body.appendChild(badges);
  li.appendChild(body);
  return li;
}

function yen(v) {
  return `¥${countFormatter.format(v)}`;
}

function appendReleaseHeading(section, text) {
  const h = document.createElement("h3");
  h.className = "preview-category";
  h.textContent = text;
  section.appendChild(h);
}

// 公式の発売日がない(2026-12-14 より前に出た)コラボ商品に、ニュースの発売日を当てて
// 「発売から何日で期間限定・値下げになったか」を出す。記録の最初の日より前で、
// 120日以内の一番新しい発売日を使う。値下げも期間限定もなかった商品は記録にないため数えない。
function appendOlderCollabStats(section, officialByProduct) {
  if (!collabNews.length) return;
  const products = [];
  for (const [key, history] of rowsByProduct) {
    if (officialByProduct.has(key)) continue;
    // 商品名・ブランドは一番新しい記録から取る(窓より前の変化点にもある)。
    // (rowsByProduct の並びは記録の新旧の順ではないので、日時で選ぶ)
    const r0 = history
      .filter((h) => h.brand && h.product_name)
      .reduce((best, h) => (!best || h.scraped_at > best.scraped_at ? h : best), null);
    if (!r0 || r0.brand !== state.brand) continue;
    // 一覧(buildIndex)と同じく、男女兼用は男性・女性の両方に入れ、カテゴリが空なら既定値。
    const gender = r0.gender || "unknown";
    const genderKeys = gender === "unisex" ? ["men", "women"] : [gender];
    if (state.gender !== "all" && !genderKeys.includes(state.gender)) continue;
    const category = r0.category || (r0.brand === "gu" ? "グッズ・その他" : "その他");
    if (state.category && category !== state.category) continue;
    const firstDay = history.reduce((m, h) => (jstDayOf(h.scraped_at) < m ? jstDayOf(h.scraped_at) : m), jstDayOf(history[0].scraped_at));
    const labels = [...(productLines.get(r0.product_id) ?? [])];
    const hits = collabNewsForProduct(r0.brand, r0.product_name, labels)
      .filter((n) => n.release_date <= firstDay && daysBetweenJst(n.release_date, firstDay) <= 120)
      .sort((a, b) => (a.release_date < b.release_date ? 1 : -1));
    if (!hits.length) continue;
    products.push({ product_id: r0.product_id, name: r0.product_name, kind: "new", releaseDate: hits[0].release_date, colorCodes: null, collab: hits[0].collab_label });
  }
  if (!products.length) return;
  const tracked = releaseToDiscount(products).filter((t) => t.limited || t.markdown);
  if (!tracked.length) return;
  const limitedDays = tracked.filter((t) => t.limited).map((t) => t.limited.days);
  const markdownDays = tracked.filter((t) => t.markdown).map((t) => t.markdown.days);
  appendReleaseHeading(section, "それより前のコラボ(発売日はニュースの見出しより)");
  const summary = document.createElement("p");
  summary.className = "release-summary";
  summary.textContent =
    `期間限定になったもの ${limitedDays.length}件` +
    (limitedDays.length ? `(中央値 ${median(limitedDays)}日後)` : "") +
    `、値下げになったもの ${markdownDays.length}件` +
    (markdownDays.length ? `(中央値 ${median(markdownDays)}日後)` : "") +
    "。このトラッカーは値下げ・期間限定になった商品だけを記録しているため、定価のままの商品は入っていません。";
  section.appendChild(summary);
  const details = document.createElement("details");
  const sum = document.createElement("summary");
  sum.textContent = `商品ごとに見る(${tracked.length}件)`;
  details.appendChild(sum);
  const ul = document.createElement("ul");
  ul.className = "release-list compact";
  for (const t of tracked.sort((a, b) => (a.releaseDate < b.releaseDate ? 1 : -1)).slice(0, 80)) {
    const li = document.createElement("li");
    const steps = [];
    if (t.limited) steps.push(`期間限定 ${releaseDayLabel(t.limited.day)}(${t.limited.days}日後)`);
    if (t.markdown) steps.push(`値下げ ${releaseDayLabel(t.markdown.day)}(${t.markdown.days}日後)`);
    li.textContent = `${t.name}(${t.collab})：発売 ${releaseDayLabel(t.releaseDate)} → ${steps.join("、")}`;
    ul.appendChild(li);
  }
  details.appendChild(ul);
  section.appendChild(details);
}

// ニュースの見出しに出たコラボの発売日。これからのもの(と7日前まで)を出し、前のものは畳む。
function appendCollabNewsList(section) {
  const list = collabNews.filter((n) => n.brand === state.brand);
  if (!list.length) return;
  const today = jstDayOf(new Date());
  const from = new Date(Date.parse(`${today}T00:00:00Z`) - 7 * 86400000).toISOString().slice(0, 10);
  const upcoming = list.filter((n) => n.release_date >= from).sort((a, b) => (a.release_date < b.release_date ? -1 : 1));
  const past = list.filter((n) => n.release_date < from).sort((a, b) => (a.release_date < b.release_date ? 1 : -1));
  appendReleaseHeading(section, "コラボの発売日(ニュースの見出しより)");
  const note = document.createElement("p");
  note.className = "count-note";
  note.textContent = "公式の新作欄に出る前のコラボも、ニュースの見出しに発売日があれば載せます。見出しに日付がないものは載りません。";
  section.appendChild(note);
  const item = (n) => {
    const li = document.createElement("li");
    const url = collabNewsLink(n);
    const text = `${releaseDayLabel(n.release_date)} ${n.collab_label}(記事 ${n.article_count}件)`;
    if (url) {
      const a = document.createElement("a");
      a.href = url;
      a.target = "_blank";
      a.rel = "noopener";
      a.textContent = text;
      li.appendChild(a);
    } else li.textContent = text;
    return li;
  };
  if (upcoming.length) {
    const ul = document.createElement("ul");
    ul.className = "release-list compact";
    for (const n of upcoming) ul.appendChild(item(n));
    section.appendChild(ul);
  }
  if (past.length) {
    const details = document.createElement("details");
    const sum = document.createElement("summary");
    sum.textContent = `これまでのコラボ(${past.length}件)`;
    details.appendChild(sum);
    const ul = document.createElement("ul");
    ul.className = "release-list compact";
    for (const n of past.slice(0, 150)) ul.appendChild(item(n));
    details.appendChild(ul);
    section.appendChild(details);
  }
}

function appendNewArrivalsSection(container) {
  const rows = releasesFor(state.brand, state.gender).filter((r) => !state.category || r.category === state.category);
  const section = document.createElement("section");
  section.className = "section releases";
  section.style.setProperty("--status-color", "var(--status-first_markdown, #1f6fb4)");
  const header = document.createElement("div");
  header.className = "section-header";
  const label = document.createElement("span");
  label.className = "label";
  label.textContent = "新作・近日販売予定";
  header.appendChild(label);
  section.appendChild(header);

  const note = document.createElement("p");
  note.className = "count-note";
  note.textContent =
    "発売日は公式データの「新作」「新色・新柄」が付いた日です。近日販売予定は公式の「1月中旬」などの表示のまま載せ、日付は推定しません。発売日の記録は2026年12月14日から始めました。それより前のコラボは、ニュースの見出しに出た発売日で補っています(見出しに日付があるものだけ)。";
  section.appendChild(note);

  // 1. 発売から期間限定・値下げまで
  const released = rows.filter((r) => r.release_date);
  const byProduct = new Map();
  for (const r of released) {
    const cur = byProduct.get(baseProductId(r.product_id));
    // 商品の発売日は「新作」の色を優先(新色だけの商品は新色の日)。
    const better = !cur || (r.release_kind === "new" && cur.kind !== "new") || (r.release_kind === cur.kind && r.release_date < cur.releaseDate);
    if (better) byProduct.set(baseProductId(r.product_id), { product_id: r.product_id, name: r.name, kind: r.release_kind, releaseDate: r.release_date, price: r.first_price, colorCodes: new Set() });
  }
  // 商品の発売日と同じ日・同じ区分で出た色(新色なら新しく出た色だけ)。
  for (const r of released) {
    const p = byProduct.get(baseProductId(r.product_id));
    if (p && r.release_kind === p.kind && r.release_date === p.releaseDate) p.colorCodes.add(String(r.color_code));
  }
  const tracked = releaseToDiscount([...byProduct.values()]);
  const limitedDays = tracked.filter((t) => t.limited).map((t) => t.limited.days);
  const markdownDays = tracked.filter((t) => t.markdown).map((t) => t.markdown.days);
  appendReleaseHeading(section, "発売から期間限定・値下げまで");
  const summary = document.createElement("p");
  summary.className = "release-summary";
  summary.textContent =
    tracked.length === 0
      ? "発売日が分かる商品はまだありません。"
      : `発売日が分かる商品 ${tracked.length}件のうち、期間限定になったもの ${limitedDays.length}件` +
        (limitedDays.length ? `(中央値 ${median(limitedDays)}日後)` : "") +
        `、値下げになったもの ${markdownDays.length}件` +
        (markdownDays.length ? `(中央値 ${median(markdownDays)}日後)` : "") +
        "。日数はこのトラッカーが期間限定・値下げを初めて確認した日までです。";
  section.appendChild(summary);
  const changed = tracked.filter((t) => t.limited || t.markdown).sort((a, b) => (a.releaseDate < b.releaseDate ? 1 : -1));
  if (changed.length) {
    const ul = document.createElement("ul");
    ul.className = "release-list compact";
    for (const t of changed.slice(0, 60)) {
      const li = document.createElement("li");
      const steps = [];
      if (t.limited) steps.push(`期間限定 ${releaseDayLabel(t.limited.day)}(${t.limited.days}日後)`);
      if (t.markdown) steps.push(`値下げ ${releaseDayLabel(t.markdown.day)}(${t.markdown.days}日後)`);
      li.textContent = `${t.name}：${t.kind === "new_color" ? "新色" : "発売"} ${releaseDayLabel(t.releaseDate)} → ${steps.join("、")}`;
      ul.appendChild(li);
    }
    section.appendChild(ul);
  }

  // 1b. それより前に出たコラボ(ニュースの見出しの発売日で補う)
  appendOlderCollabStats(section, byProduct);

  // 2. 発売済み(日付の新しい順)
  const byDay = new Map();
  for (const g of groupReleaseRows(released, (r) => r.release_date)) {
    if (!byDay.has(g.key)) byDay.set(g.key, []);
    byDay.get(g.key).push(g);
  }
  for (const day of [...byDay.keys()].sort((a, b) => (a < b ? 1 : -1))) {
    const groups = byDay.get(day);
    appendReleaseHeading(section, `${releaseDayLabel(day)} 発売 ${groups.length}件`);
    const ul = document.createElement("ul");
    ul.className = "release-list";
    for (const g of groups) ul.appendChild(releaseLine(g));
    section.appendChild(ul);
  }

  // 2b. 先行販売など、販売中だが新作の開始日がまだ出ていないもの(日付は埋めない)
  const undated = rows.filter((r) => !r.release_date && r.release_kind !== "coming_soon");
  if (undated.length) {
    const groups = groupReleaseRows(undated, () => "undated");
    appendReleaseHeading(section, `先行販売など(発売日はまだ出ていません) ${groups.length}件`);
    const ul = document.createElement("ul");
    ul.className = "release-list";
    for (const g of groups) ul.appendChild(releaseLine(g, { showSoonDate: true }));
    section.appendChild(ul);
  }

  appendCollabNewsList(section);

  // 3. 近日販売予定(公式の「○月上旬・中旬・下旬」ごと)
  const soon = rows.filter((r) => !r.release_date && r.release_kind === "coming_soon");
  const periodOrder = { 上旬: 1, 中旬: 2, 下旬: 3 };
  const soonKey = (r) => (r.release_month ? `${r.release_month}|${periodOrder[r.release_period] ?? 9}` : "9999");
  const byPeriod = new Map();
  for (const g of groupReleaseRows(soon, soonKey)) {
    if (!byPeriod.has(g.key)) byPeriod.set(g.key, []);
    byPeriod.get(g.key).push(g);
  }
  if (byPeriod.size) {
    const tip = document.createElement("p");
    tip.className = "count-note";
    tip.textContent = "参考：新作はふだん月曜、コラボは金曜が多く、元日に出ることもあります。下の予定日は公式データにある時刻で、サイトには出ていないため未確定です。";
    section.appendChild(tip);
  }
  for (const key of [...byPeriod.keys()].sort()) {
    const groups = byPeriod.get(key);
    const r0 = groups[0].rows[0];
    const year = r0.release_month ? Number(r0.release_month.slice(0, 4)) : null;
    const thisYear = Number(jstDayOf(new Date()).slice(0, 4));
    const label = r0.release_period_label ? `${year && year !== thisYear ? `${year}年` : ""}${r0.release_period_label}` : "時期の表示なし";
    appendReleaseHeading(section, `${label} 販売予定 ${groups.length}件`);
    const ul = document.createElement("ul");
    ul.className = "release-list";
    for (const g of groups) ul.appendChild(releaseLine(g, { showSoonDate: true }));
    section.appendChild(ul);
  }

  if (rows.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "この区分の新作・近日販売予定はまだ記録がありません。";
    section.appendChild(empty);
  }
  container.appendChild(section);
}

// ?perf のときだけ、読み込みの所要時間を画面の上に出す(ふだんは何も出さない)。
function showPerf(rowCount) {
  const sec = (name) => (perfMarks[name] != null ? `${(perfMarks[name] / 1000).toFixed(1)}秒` : "—");
  const el = document.createElement("div");
  el.className = "count-note";
  el.textContent = `[perf・${LEGACY_FETCH ? "以前の読み方" : dataSource}] 一覧が出るまで ${sec("render")}(価格の記録 ${sec("events")}・${rowCount}行 / それより前の変化点 ${sec("older")} / 全データ ${sec("data")})`;
  statusEl.after(el);
}

async function main() {
  const flagsPromise = fetchProductFlags();
  const regularPromise = fetchRegularPrices();
  const linesPromise = fetchProductLines();
  const previewPromise = fetchPreview();
  const releasesPromise = fetchProductReleases();
  const collabNewsPromise = fetchCollabNews();
  // 軽いデータが使えればそれを、使えなければ今までどおり表から読む(中身は同じ)。
  const snap = USE_SNAPSHOT ? await fetchSnapshot() : null;
  if (snap) dataSource = "軽いデータ";
  const olderPromise = snap ? Promise.resolve(groupOlderChangePoints(snapshotOlder(snap, HISTORY_SINCE))) : fetchOlderChangePoints();
  if (PERF) olderPromise.then(() => perfMark("older"));
  const { rows: data, error } = snap ? { rows: snapshotEvents(snap, HISTORY_SINCE), error: null } : await fetchPriceEvents();
  perfMark("events");

  if (error) {
    statusEl.textContent = `データの読み込みに失敗しました: ${error.message}`;
    statusEl.classList.add("error");
    return;
  }

  if (!data || data.length === 0) {
    statusEl.textContent = "まだ価格データがありません。スクレイパーの初回実行をお待ちください。";
    updateTabs();
    return;
  }

  regularPrices = await regularPromise;
  olderChangePoints = await olderPromise;
  historicalRegular = buildHistoricalRegular([data, ...olderChangePoints.values()]);
  regularByBase = groupByBase(regularPrices);
  maxPriceByBase = maxRecordedByBase([data, ...olderChangePoints.values()]);
  productLines = await linesPromise;
  productFlags = await flagsPromise;
  previewData = await previewPromise;
  productReleases = await releasesPromise;
  collabNews = await collabNewsPromise;
  perfMark("data");
  rowsByProduct = new Map();
  for (const list of olderChangePoints.values()) for (const raw of list) {
    const r = normalizeListingRow(raw);
    const key = baseProductId(r.product_id);
    if (!rowsByProduct.has(key)) rowsByProduct.set(key, []);
    rowsByProduct.get(key).push(r);
  }
  for (const raw of data) {
    const r = normalizeListingRow(raw);
    const key = baseProductId(r.product_id);
    if (!rowsByProduct.has(key)) rowsByProduct.set(key, []);
    rowsByProduct.get(key).push(r);
  }
  statusEl.textContent = "";
  renderUpdated(data);
  index = buildIndex(data);
  trackerNormalByName = buildTrackerNormalLookup(data);
  continuingCandidates = continuingCandidatesOf(data.map(normalizeListingRow), { lastCrawlDay: lastCrawlDayOf(data), linesOf: (id) => productLines.get(id) });
  latestLimitedDayByBrand = latestLimitedDaysOf(data);
  lastCrawlDayAll = lastCrawlDayOf(data);
  lastCrawlAtAll = data.reduce((m, r) => { const t = Date.parse(r.scraped_at); return Number.isFinite(t) && (m === null || t > Date.parse(m)) ? new Date(t).toISOString() : m; }, null);
  updateTabs();
  renderContent();
  perfMark("render");
  if (PERF) showPerf(data.length);
  if (PAGE_PARAMS.has("check")) exposePageCheck();

  // 属性は後から読む。一覧は描き直さない(開いているグループが閉じてしまうため)。
  // 出ているカードの品番・対象カラーの行だけを書き換え、検索中のときだけ絞り込み直す。
  productAttributes = await fetchProductAttributes();
  if (productAttributes.size === 0) return;
  if (state.query) {
    renderContent();
    return;
  }
  for (const line of document.querySelectorAll(".ident")) {
    const row = identRows.get(line);
    if (row) line.textContent = identLineOf(row);
  }
}

// 検索は打つたびに絞り込む(少し待ってから)。
let searchTimer = null;
searchEl.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state = { ...state, query: searchEl.value };
    renderContent();
  }, 200);
});

for (const [value, text] of SORT_OPTIONS) {
  const opt = document.createElement("option");
  opt.value = value;
  opt.textContent = text;
  sortOrderEl.appendChild(opt);
}
sortOrderEl.value = state.sort;
sortOrderEl.addEventListener("change", () => {
  state = { ...state, sort: sortOrderEl.value in SORT_LABELS ? sortOrderEl.value : "default" };
  saveSort(state.sort);
  renderContent();
});

categoryFilterEl.addEventListener("change", () => {
  state = { ...state, category: categoryFilterEl.value || null };
  renderContent();
});

sectionTabsEl.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-section]");
  if (!btn) return;
  // 検索中にタブを押したら、検索を解いてそのセクションへ。
  searchEl.value = "";
  state = { ...state, section: btn.dataset.section, query: "" };
  renderContent();
  toolbarEl.scrollIntoView({ block: "start" });
});

main();
