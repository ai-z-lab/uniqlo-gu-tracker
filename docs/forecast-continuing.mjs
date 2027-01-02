// チラシの期間限定予想から、いますでに期間限定中で、そのまま続く商品(継続品)を見分ける(Issue #155)。
// 継続品は一覧の「期間限定」にもう出ているので、予想にも入れると「明日から始まる」ように二重に見える。
// 巡回の最新の記録で、同じ商品・同じ価格・同じ終了日の期間限定が確認できたら継続品とみなす。
// app.js と scripts/forecast-continuing.test.mjs の両方から読む。

const LIMITED = new Set(["first_limited", "limited"]);

function jstDay(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Date(date.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// ライン名・コラボ名の比べ用: 空白と「.」などの区切り記号を除いて小文字に。「UNIQLO and 〇〇」の「UNIQLO and」は落とす。
// チラシは「PRINCESSE tam.tam」、公式のライン名は「PRINCESSE tam tam」と書くので、記号の違いで別物にしない(Issue #173)。
function labelKey(text) {
  return String(text ?? "").normalize("NFKC").replace(/[\s.'’_\-・·]+/g, "").toLowerCase().replace(/^uniqloand/, "");
}

// 巡回の商品名: 頭の KIDS/BABY/GIRLS/BOYS を落とし、空白を除いて小文字に。
function trackerStem(name) {
  return String(name ?? "").normalize("NFKC").replace(/^\s*(kids|baby|girls|boys)\s+/i, "").replace(/\s+/g, "").toLowerCase();
}

// チラシの商品名を、対象(kids/baby)・コラボ名・比べる部分に分ける。
// 「ヒートテックT・レギンス/タイツ」のように「・」「/」で並べた名前は、それぞれを比べる部分にする。
// 括弧のうち英字を含むもの(「(UNIQLO:C)」「(UNIQLO and JW ANDERSON)」)はコラボ名、それ以外(「(長袖)」)は落とす。
export function forecastNameParts(name) {
  let text = String(name ?? "").normalize("NFKC");
  const audienceMatch = text.match(/^\s*(kids|baby)\b/i);
  const audience = audienceMatch ? audienceMatch[1].toLowerCase() : "";
  if (audienceMatch) text = text.slice(audienceMatch[0].length);
  const labels = [];
  text = text.replace(/[(（]([^)）]*)[)）]/g, (_, inner) => {
    if (/[A-Za-z]/.test(inner)) labels.push(labelKey(inner));
    return "";
  });
  const parts = text
    .replace(/\s+/g, "")
    .toLowerCase()
    .split(/[・/]/)
    .filter((p) => p.length >= 2);
  return { audience, labels, parts };
}

function isSubsequence(part, whole) {
  let i = 0;
  for (const ch of whole) if (ch === part[i]) i++;
  return i === part.length;
}

// 名前の部分が巡回の商品名に当たるか。頭の数文字が同じで、部分の文字が順に入っていること
// (「ヒートテックT」→「ヒートテッククルーネックT」、「ヒートテックコットンT」→「ヒートテックコットンクルーネックT」)。
// チラシがロゴで見せて商品名から省く素材名。巡回の商品名の頭にあれば、外した名前でも比べる
// (チラシ「KIDS ウルトラストレッチセット」＝公式「エアリズムウルトラストレッチセット」。Issue #173)。
// チラシ「コンパクトベスト」＝公式「パフテックコンパクトベスト」(Issue #175)。
const FLYER_DROPPED_PREFIXES = ["エアリズム", "パフテック"];

function partMatchesStem(part, stem) {
  if (stem.startsWith(part.slice(0, Math.min(4, part.length))) && isSubsequence(part, stem)) return true;
  // 英字の頭(EZY など)と商品の種類(ジーンズ)が同じなら、間の型名をチラシが省いたとみなす
  // (チラシ ウィメンズ「EZYジーンズ」＝公式「EZYワイドストレートジーンズ」。Issue #175)。
  const m = part.match(/^([a-z0-9]{2,})([^a-z0-9].+)$/);
  return Boolean(m && m[2].length >= 3 && stem.startsWith(m[1]) && stem.endsWith(m[2]));
}

function partMatches(part, stem) {
  if (partMatchesStem(part, stem)) return true;
  return FLYER_DROPPED_PREFIXES.some((pre) => !part.startsWith(pre) && stem.startsWith(pre) && partMatchesStem(part, stem.slice(pre.length)));
}

// 巡回の記録から、継続品の候補(最新の巡回で期間限定中・終了日が分かる商品)を作る。
// rows: 巡回の行(price_events)。opts.lastCrawlDay: データ全体の最新の巡回日。opts.linesOf: 品番→ライン名の配列。
export function continuingCandidatesOf(rows, { lastCrawlDay, linesOf } = {}) {
  const latestById = new Map();
  for (const row of rows ?? []) {
    const cur = latestById.get(row.product_id);
    if (!cur || new Date(row.scraped_at) > new Date(cur.scraped_at)) latestById.set(row.product_id, row);
  }
  const out = [];
  for (const r of latestById.values()) {
    if (!LIMITED.has(r.event_type) || !r.limited_price_end_date) continue;
    if (lastCrawlDay && jstDay(r.scraped_at) !== lastCrawlDay) continue;
    out.push({
      brand: r.brand,
      stem: trackerStem(r.product_name),
      gender: r.gender || "unknown",
      price: Number(r.price),
      until: r.limited_price_end_date,
      lines: (linesOf?.(r.product_id) ?? []).map(labelKey).filter(Boolean),
    });
  }
  return out;
}

// チラシの商品(it)が継続品か。setUntil は商品に until が無いときの期間の終わり。
// 同じブランド・同じ対象(性別/キッズ/ベビー)・同じ価格・同じ終了日・名前が当たる・コラボ名が合う商品が1つでもあれば継続品。
export function continuingMatchOf(brand, it, setUntil, candidates) {
  const until = it?.until || setUntil;
  if (!until || !Number.isFinite(Number(it?.price))) return null;
  const { audience, labels, parts } = forecastNameParts(it.name);
  if (parts.length === 0) return null;
  return (
    (candidates ?? []).find((c) => {
      if (c.brand !== brand || c.price !== Number(it.price) || c.until !== until) return false;
      if (audience ? c.gender !== audience : c.gender === "kids" || c.gender === "baby") return false;
      if (!audience && it.gender && c.gender !== it.gender && c.gender !== "unisex" && c.gender !== "unknown") return false;
      // コラボ名つきの商品は、同じライン名の商品とだけ。コラボ名が無い商品は、ライン名の無い商品とだけ。
      if (labels.length > 0) {
        if (!labels.some((lab) => c.lines.some((ln) => ln.includes(lab) || lab.includes(ln)))) return false;
      } else if (c.lines.length > 0) {
        return false;
      }
      return parts.some((p) => partMatches(p, c.stem));
    }) ?? null
  );
}
