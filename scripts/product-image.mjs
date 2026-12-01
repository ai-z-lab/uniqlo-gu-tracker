// 商品写真のURLを一覧APIの項目から選ぶ。DBにもネットワークにも触れない。
//
// 一覧APIの images.main は色コード(displayCode)ごとの写真:
//   { "57": { image: "https://image.uniqlo.com/UQ/ST3/AsianCommon/imagesgoods/479755/item/goods_57_479755_3x4.jpg" }, ... }
// 一覧で代表として出ている色(representative.color.displayCode)の写真を使う。
// 無ければ最初の色。公式の画像ホスト以外のURLは使わない。

const ALLOWED_HOST = /(^|\.)(uniqlo\.com|gu-global\.com)$/i;

export function isOfficialImageUrl(url) {
  if (typeof url !== 'string') return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && ALLOWED_HOST.test(u.hostname);
  } catch {
    return false;
  }
}

export function imageUrlOfItem(item) {
  const main = item?.images?.main;
  if (!main || typeof main !== 'object') return null;
  const rep = item?.representative?.color?.displayCode;
  const candidates = [];
  if (rep && main[rep]) candidates.push(main[rep]);
  candidates.push(...Object.values(main));
  for (const c of candidates) {
    const url = typeof c === 'string' ? c : c?.image;
    if (isOfficialImageUrl(url)) return url;
  }
  return null;
}
