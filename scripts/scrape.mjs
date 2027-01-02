// Crawls each configured listing/category page (config/sources.json — e.g. a
// "sale" or "limited-time price" page), discovers every product linked from
// it, then renders each product page with a headless browser and extracts
// the price. Both UNIQLO and GU load price/stock client-side after the
// initial page load (confirmed for GU: it is not present in the static
// HTML), so plain HTML fetching cannot see it — Playwright actually runs
// the page's JavaScript first.
//
// Only inserts a new price_events row when the price differs from the most
// recently recorded one for that product. Run by .github/workflows/scrape.yml
// on a schedule (needs full internet access and a headless browser, so it
// must run in GitHub Actions rather than locally in a sandboxed shell).
//
// Debugging: set DEBUG_URL and run this script. Instead of the normal
// sources.json loop it renders just those pages and writes, per product,
// debug-output/page.html, screenshot.png, responses.json (captured JSON
// network responses) and extraction-trace.txt, so the actual DOM/API shape
// and every extraction decision can be inspected without guessing.
// DEBUG_URL takes one or more comma/whitespace-separated URLs, and each may
// be either a product page or a listing page (値下げ/期間限定価格一覧) — a
// listing is expanded into the first N products linked from it (N from a
// "sample=N" token anywhere in DEBUG_URL, or the DEBUG_SAMPLE env var,
// default 3), which is how "found on the 期間限定 listing but extracted the
// regular price" bugs get caught.

import { spawn } from 'node:child_process';
import { createClient } from '@supabase/supabase-js';
import { chromium } from 'playwright';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { catalogSourcesFrom, regularPriceRows, lastPriceByProduct } from './regular-prices.mjs';
import { lineTagsFrom, productLineRows, linesFromDetail, groupProductIdsByCode } from './product-lines.mjs';
import { imageUrlOfItem } from './product-image.mjs';
import { attributesFromDetail, detailRefOf } from './product-attributes.mjs';
import { productFlagRows, STORE_FLAGS } from './product-flags.mjs';
import { buildMuseExport, EXPORT_BUCKET } from './muse-export.mjs';
import { notifyMuse } from './muse-notify.mjs';
import { hasPromoPrice, isUndiscountedOnPage } from './listing-staleness.mjs';
import { computeScope, hasPartialScopeFlag } from './product-scope.mjs';
import { categorizeProduct } from './categorize.mjs';
import { baseProductId, familyOfEventType, isFirstSeenForProduct } from '../docs/price-groups.mjs';
import {
  categoryFromTags,
  categoryFromBreadcrumbs,
  describeBreadcrumbs,
  productCodeOf,
  tagValuesToFetch,
} from './official-category.mjs';

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const DEBUG_URL = process.env.DEBUG_URL || null;

if (!DEBUG_URL && (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY)) {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set as environment variables.');
  process.exit(1);
}

const supabase = SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY) : null;

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const DEFAULT_MAX_PRODUCTS_PER_SOURCE = 600;
const REQUEST_DELAY_MS = 150;

// Hard time budgets. Every single Playwright call that touches the network
// or the browser process (goto, content, screenshot, context.close, even
// browser.launch) is wrapped in withTimeout below — not just goto — because
// any of them can hang indefinitely if the browser process or a page
// becomes unresponsive, and a page that never reaches "networkidle" (common
// with sites that keep analytics/polling connections open) must not be
// allowed to stall the whole run.
// Outer cap for one product. Kept at or above the sum of the individually
// bounded steps below (goto 7s +2s slack, price API 4s, settle 1s, content
// read 5s) — set any lower and it fires first on a merely slow page, which
// would make each of those inner budgets unreachable and turn "the price API
// was still in flight" into a failed product.
const PRODUCT_TIMEOUT_MS = 20_000;
const NAV_TIMEOUT_MS = 7_000;
const RENDER_SETTLE_MS = 1_000;
// How long to keep waiting, after navigation resolves, for the brand's own
// price API response to arrive — the member/期間限定 price exists nowhere else
// (see extractPriceFromPriceApiBody). The wait ends the moment that response
// lands, so a product whose price API is quick costs nothing extra; only
// products where it never arrives pay the full budget.
const PRICE_API_WAIT_MS = 4_000;
const CONTENT_TIMEOUT_MS = 5_000;
const SCREENSHOT_TIMEOUT_MS = 8_000;
const CONTEXT_CLOSE_TIMEOUT_MS = 5_000;
const BROWSER_LAUNCH_TIMEOUT_MS = 30_000;

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));


// event_type priority: a product this tracker has never seen before, or one
// whose price just went up, is more notable than the default "why is this on
// the dashboard at all" bucket implied by which listing page it came from.
//
// This tracker only crawls the 値下げ一覧/期間限定価格一覧 listing pages, never
// an official new-arrivals page, so "never seen before" does NOT mean
// "genuinely just released" — it only means "first time this tracker
// happened to detect it". 'first_markdown'/'first_limited' name that
// honestly, split by which listing page it was first found on.
//
// 期間限定の一覧で見つけた商品は、前回の価格より高くても期間限定のまま。期間限定は
// 毎週入れ替わるので、前の周期の価格(例: 会員価格¥1,990)より今週(¥2,490)が高い
// のは値上げではない。以前は「値上げ」と記録し、期間限定にも今日の変動にも出て
// いなかった(Issue #124)。
//
// 価格グループ(/00・/01)は product_id が別なので、新しく現れたグループは
// isNewProduct になる。同じ商品の別グループが前日までに同じ種類で記録されて
// いれば(siblingFamilies)、商品としては初めてではないので first_* にしない
// (Issue #132: ¥7,990 の /00 の後に現れた ¥6,990 の /01 が「初値下げ」になっていた)。
function classifyEventType({ isNewProduct, previousPrice, currentPrice, listingType, siblingFamilies = null }) {
  if (isFirstSeenForProduct({ isNewGroup: isNewProduct, listingType, siblingFamilies })) {
    return listingType === 'limited' ? 'first_limited' : 'first_markdown';
  }
  if (isNewProduct) return listingType === 'limited' ? 'limited' : 'markdown';
  if (listingType === 'limited') return 'limited';
  if (previousPrice != null && currentPrice > previousPrice) return 'price_up';
  return listingType === 'limited' ? 'limited' : 'markdown';
}

// Races `promise` against a timer. Crucially, if `promise` loses the race
// and only rejects *later* (e.g. Playwright's own timeout fires after ours
// already did), that late rejection is swallowed here instead of becoming
// an unhandled promise rejection — which in Node can crash or wedge the
// process, and looks exactly like a silent hang in CI logs.
function withTimeout(promise, ms, label) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms (${label})`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timer);
    promise.catch(() => {});
  });
}

// --- Discovery: find product page links on a listing/category page ---
// (Listing pages have been confirmed to include product links in the
// server-rendered HTML, unlike price/stock, so a plain fetch is enough
// and much faster than rendering every listing page too.)

// Returns the body *and* the few response facts needed to explain a listing
// that parses fine but contains nothing — see describeEmptyListing.
async function fetchHtml(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'ja-JP,ja;q=0.9' },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return { text: await res.text(), status: res.status, finalUrl: res.url };
}

// A listing that 200s but yields no product links is the worst kind of
// breakage here: discovery "succeeds", the source records 0 products, the run
// reports 0 failed, and an entire brand/gender silently stops being tracked.
// Observed on 2026-08-20 for GU's women's sale listing, which returned 0 links
// on two consecutive runs while every other listing kept working.
//
// So say enough, at the moment it happens, to tell the likely causes apart:
// a moved page (redirect / different <title>), a page that stopped
// server-rendering its grid (no "/products/" anywhere in the HTML), or a bot
// check (short body, unexpected title).
function describeEmptyListing(url, { status, finalUrl, text }) {
  const title = (text.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1]?.trim() || '(no <title>)';
  const lines = [
    `!! listing returned NO product links: ${url}`,
    `     HTTP ${status}, ${text.length} bytes`,
    finalUrl && finalUrl !== url ? `     redirected to: ${finalUrl}` : '     no redirect',
    `     <title>: ${title}`,
    `     HTML mentions "/products/": ${text.includes('/products/')}`,
    '     この一覧が0件のままだと、このソースの商品は一切追跡できません。',
  ];
  return lines.join('\n');
}

function extractProductLinks(html, baseUrl) {
  const links = new Set();
  const hrefRegex = /href=["']([^"']*\/products\/[^"']*)["']/gi;
  let match;
  while ((match = hrefRegex.exec(html))) {
    try {
      const absolute = new URL(match[1], baseUrl).toString().split('#')[0];
      links.add(absolute);
    } catch {
      // ignore malformed hrefs
    }
  }
  return [...links];
}

async function discoverProductUrls(source) {
  const listingUrls = source.urls ?? (source.url ? [source.url] : []);
  const discovered = new Set();

  for (const listingUrl of listingUrls) {
    try {
      const response = await fetchHtml(listingUrl);
      const links = extractProductLinks(response.text, listingUrl);
      if (links.length === 0) {
        console.error(`[${source.id}] ${describeEmptyListing(listingUrl, response)}`);
      }
      for (const link of links) discovered.add(link);
    } catch (err) {
      console.error(`[${source.id}] failed to load listing page ${listingUrl}: ${err.message}`);
    }
    await sleep(REQUEST_DELAY_MS);
  }

  return [...discovered];
}

// --- Extraction helpers shared between rendered-DOM HTML and sniffed JSON ---

function findPriceInObject(obj, depth = 0) {
  if (depth > 8 || obj == null || typeof obj !== 'object') return null;
  for (const key of Object.keys(obj)) {
    const value = obj[key];
    if (/^(price|currentPrice|salePrice|sellingPrice|listPrice|base|amount)$/i.test(key)) {
      // UNIQLO/GU's own JSON-LD encodes price as a numeric *string*
      // (e.g. "1990"), so plain typeof-number checks miss it — accept
      // any value that cleanly parses to a plausible JPY amount.
      const numeric = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
      if (!Number.isNaN(numeric) && numeric > 0 && numeric < 1_000_000) {
        return numeric;
      }
    }
    if (value && typeof value === 'object') {
      const found = findPriceInObject(value, depth + 1);
      if (found != null) return found;
    }
  }
  return null;
}

// Matches schema.org Product *and* ProductGroup — the canonical schema.org
// pattern for a page with size/color variants is actually a root
// ProductGroup whose hasVariant array holds the individual Product entries,
// not a Product with hasVariant. Also tolerates @type being an array
// (some sites emit e.g. @type: ["Product"]).
function isProductLikeType(type) {
  const types = Array.isArray(type) ? type : [type];
  return types.includes('Product') || types.includes('ProductGroup');
}

function parseJsonLdProducts(html, log = () => {}) {
  const products = [];
  const scriptMatches = [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  log(`found ${scriptMatches.length} <script type="application/ld+json"> block(s)`);

  scriptMatches.forEach((match, i) => {
    let data;
    try {
      data = JSON.parse(match[1].trim());
    } catch (err) {
      log(`  [ld+json #${i}] JSON.parse failed: ${err.message}`);
      return;
    }
    const roots = Array.isArray(data) ? data : [data];
    for (const root of roots) {
      const candidates = root['@graph'] ? root['@graph'] : [root];
      for (const item of candidates) {
        const type = item && item['@type'];
        if (isProductLikeType(type)) {
          products.push(item);
          log(
            `  [ld+json #${i}] found @type=${JSON.stringify(type)}, ` +
              `has offers=${Boolean(item.offers)}, hasVariant=${Array.isArray(item.hasVariant) ? item.hasVariant.length : false}`
          );
        } else if (type) {
          log(`  [ld+json #${i}] skipping @type=${JSON.stringify(type)} (not Product/ProductGroup)`);
        }
      }
    }
  });

  return products;
}

// schema.org's Offer.priceValidUntil is exactly "the date after which the
// price is no longer available" — precisely what a UNIQLO/GU "期間限定価格"
// end date is. Returned as a plain YYYY-MM-DD string (postgres `date`
// column), or null if absent/unparseable.
function parsePriceValidUntil(value) {
  if (!value || typeof value !== 'string') return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

// A single Offer, or an ARRAY of them — UNIQLO/GU product pages can list
// more than one Offer for the same item (observed: a regular price and a
// lower "アプリ会員特別価格"/period-limited member price as separate Offer
// entries). Scans *every* offer and keeps the lowest valid price rather than
// stopping at the first one found — taking "whichever offer happens to be
// first in the array" previously meant the reported price depended on array
// order, not on which price a shopper would actually pay, and could surface
// the higher regular price instead of the actual current lowest one. This
// matches the rest of the tracker's philosophy of always recording the
// lowest currently-available price (see the cross-source dedup in
// processProductUrl).
function extractPriceFromOffers(offersLike, log = () => {}, source = 'offers') {
  if (!offersLike) {
    log(`    ${source}: absent`);
    return null;
  }
  const offers = Array.isArray(offersLike) ? offersLike : [offersLike];
  let best = null;
  for (const [i, offer] of offers.entries()) {
    if (!offer) continue;
    const price = offer.price ?? offer.lowPrice;
    const numeric = price != null ? Number(price) : NaN;
    // Reject non-positive/absurd values the same way findPriceInObject does,
    // so a $0 "問い合わせ" placeholder offer can't win by virtue of being
    // numerically the lowest.
    if (Number.isNaN(numeric) || numeric <= 0 || numeric >= 1_000_000) {
      log(`    ${source}[${i}]: no usable price field (keys: ${Object.keys(offer).join(', ')})`);
      continue;
    }
    const priceValidUntil = parsePriceValidUntil(offer.priceValidUntil);
    log(
      `    ${source}[${i}]: price=${JSON.stringify(price)} (type ${typeof price}), ` +
        `priceValidUntil=${JSON.stringify(offer.priceValidUntil ?? null)}` +
        (priceValidUntil ? ` (end date ${priceValidUntil})` : '')
    );
    if (!best || numeric < best.price) {
      best = { price: numeric, currency: offer.priceCurrency || 'JPY', limitedPriceEndDate: priceValidUntil };
    }
  }
  if (best) {
    log(`    ${source}: using lowest of ${offers.length} offer(s): ${best.price} ${best.currency}`);
  } else {
    log(`    ${source}: no usable price found among ${offers.length} offer(s)`);
  }
  return best;
}

// Fallback when JSON-LD has no priceValidUntil at all: look for a Japanese
// "◯月◯日まで" phrase anywhere in the rendered page. Approximate on purpose
// (no year is usually given on-page) — assumes the *next* upcoming
// occurrence of that month/day from today, which is the only sane reading
// of a listing that says e.g. "5月20日まで" without a year.
function extractLimitedPriceEndDateFromText(html, log = () => {}) {
  const match = html.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日[^\d<]{0,6}まで/);
  if (!match) {
    log('  no "◯月◯日まで" text pattern found either');
    return null;
  }
  const month = Number(match[1]);
  const day = Number(match[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const now = new Date();
  let year = now.getUTCFullYear();
  const candidate = new Date(Date.UTC(year, month - 1, day));
  // If that month/day already passed (with a day of slack), it must mean
  // next year's occurrence.
  if (candidate.getTime() < now.getTime() - 24 * 60 * 60 * 1000) year += 1;

  const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  log(`  fallback text pattern matched "${match[0].trim()}" -> ${iso}`);
  return iso;
}

// Applies the "◯月◯日まで" text fallback whenever JSON-LD didn't already
// give us an end date, regardless of which strategy found the price itself.
function withLimitedPriceEndDateFallback(result, html, log) {
  if (!result) return result;
  if (result.limitedPriceEndDate) return result;
  return { ...result, limitedPriceEndDate: extractLimitedPriceEndDateFromText(html, log) };
}

// Extracts plausible variant-identifying tokens from a product URL: every
// query-string value (colorDisplayCode, sizeDisplayCode, etc. — the exact
// param names vary by site/brand and aren't worth hardcoding) plus any path
// segment after "/products/<code>" (some product pages encode the variant
// there instead of, or in addition to, query params). Short tokens are
// dropped since they're too likely to false-positive match unrelated JSON
// fields elsewhere in a variant object.
function variantTokensFromUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return [];
  }
  const tokens = new Set();
  for (const value of parsed.searchParams.values()) {
    if (value.length >= 2) tokens.add(value);
  }
  const pathMatch = parsed.pathname.match(/\/products\/[A-Za-z0-9-]+(\/.*)?$/);
  if (pathMatch?.[1]) {
    for (const segment of pathMatch[1].split('/').filter(Boolean)) {
      if (segment.length >= 2) tokens.add(segment);
    }
  }
  return [...tokens];
}

// Best-effort: among a ProductGroup's hasVariant entries, find the one that
// actually corresponds to the requested URL, by looking for its identifying
// tokens (see variantTokensFromUrl) inside that variant's own serialized
// JSON-LD — schema.org doesn't fix which field (sku, url, gtin13, color, ...)
// carries the color/size code, so this searches the whole object rather than
// a hardcoded field name. Requires *every* token to be present (not just
// any one): a size code alone is typically shared across every color, so
// matching on that in isolation would happily "match" the wrong color's
// variant as long as it has the right size — only a variant carrying the
// full combination (e.g. both color AND size code) is treated as identified.
// Returns null (never a guess) when no variant satisfies all tokens, so the
// caller can fall back to its own explicit default instead of silently
// trusting a coincidental partial match.
function findMatchingVariant(hasVariant, url) {
  const tokens = variantTokensFromUrl(url);
  if (tokens.length === 0) return null;
  return (
    hasVariant.find((variant) => {
      if (!variant) return false;
      const haystack = JSON.stringify(variant);
      return tokens.every((token) => haystack.includes(token));
    }) ?? null
  );
}

function extractPriceFromRenderedHtml(html, url, log = () => {}) {
  const products = parseJsonLdProducts(html, log);
  log(`extractPriceFromRenderedHtml: ${products.length} Product/ProductGroup candidate(s) from JSON-LD`);

  for (const [i, product] of products.entries()) {
    log(`  candidate #${i} (@type=${JSON.stringify(product['@type'])}):`);
    // name is taken from this SAME candidate the price is about to come from
    // (falling back to the containing product's own name for a variant that
    // doesn't carry its own) — a page can legitimately have more than one
    // Product/ProductGroup JSON-LD block (e.g. a "related products" widget
    // also emits one for SEO), and independently re-scanning parseJsonLdProducts()
    // for "the first entry with a .name" would risk returning a name from a
    // *different* block than the one the price was actually taken from.
    const direct = extractPriceFromOffers(product.offers, log, `candidate #${i} .offers`);
    if (direct) return withLimitedPriceEndDateFallback({ ...direct, name: product.name ?? null }, html, log);

    if (Array.isArray(product.hasVariant)) {
      log(`  candidate #${i}: checking ${product.hasVariant.length} hasVariant entries`);

      // A ProductGroup's root .offers (checked above) is often absent, in
      // which case the color/size actually requested by `url` only exists
      // inside one specific hasVariant entry. Try to find *that* entry
      // first — otherwise the loop below just takes whichever variant
      // happens to be array index 0, which silently returns a real price
      // for the WRONG color/size whenever that isn't the one being viewed
      // (e.g. a wide-leg cargo pants page where one colorway has its own
      // clearance markdown and others don't).
      const matched = findMatchingVariant(product.hasVariant, url);
      if (matched) {
        log(`  candidate #${i}: matched a hasVariant entry to the requested URL (shared identifying token)`);
        const matchedPrice = extractPriceFromOffers(matched.offers, log, `candidate #${i} .hasVariant[matched].offers`);
        if (matchedPrice) {
          return withLimitedPriceEndDateFallback({ ...matchedPrice, name: matched.name ?? product.name ?? null }, html, log);
        }
        log(`  candidate #${i}: matched variant had no usable price, falling back to first-available`);
      } else {
        log(
          `  candidate #${i}: could not match any hasVariant entry to the requested URL — falling back to the ` +
            `first variant with a usable price, which may not be the color/size this URL actually shows`
        );
      }

      for (const [v, variant] of product.hasVariant.entries()) {
        const variantPrice = extractPriceFromOffers(variant?.offers, log, `candidate #${i} .hasVariant[${v}].offers`);
        if (variantPrice) {
          return withLimitedPriceEndDateFallback({ ...variantPrice, name: variant?.name ?? product.name ?? null }, html, log);
        }
      }
    } else {
      log(`  candidate #${i}: no hasVariant array`);
    }
  }

  const metaPrice =
    html.match(/<meta[^>]+property=["']product:price:amount["'][^>]+content=["']([\d.]+)["']/i) ||
    html.match(/<meta[^>]+content=["']([\d.]+)["'][^>]+property=["']product:price:amount["']/i);
  if (metaPrice) {
    log(`falling back to product:price:amount meta tag: ${metaPrice[1]}`);
    const currencyMatch = html.match(/<meta[^>]+property=["']product:price:currency["'][^>]+content=["']([A-Z]{3})["']/i);
    return withLimitedPriceEndDateFallback(
      { price: Number(metaPrice[1]), currency: currencyMatch ? currencyMatch[1] : 'JPY' },
      html,
      log
    );
  }
  log('no product:price:amount meta tag found');

  const nextDataMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
  if (nextDataMatch) {
    log('found __NEXT_DATA__ script, searching it for a price field');
    try {
      const data = JSON.parse(nextDataMatch[1]);
      const price = findPriceInObject(data);
      if (price != null) {
        log(`__NEXT_DATA__: found price=${price}`);
        return withLimitedPriceEndDateFallback({ price, currency: 'JPY' }, html, log);
      }
      log('__NEXT_DATA__: parsed OK but no plausible price field found');
    } catch (err) {
      log(`__NEXT_DATA__: JSON.parse failed: ${err.message}`);
    }
  } else {
    log('no __NEXT_DATA__ script found');
  }

  return null;
}

function extractNameFromRenderedHtml(html) {
  for (const product of parseJsonLdProducts(html)) {
    if (product.name) return product.name;
  }
  const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
  if (ogTitle) return ogTitle[1];
  const titleTag = html.match(/<title>([^<]+)<\/title>/i);
  if (titleTag) return titleTag[1].trim();
  return null;
}

// A product URL is /products/<code>/<priceGroup>, e.g.
// /products/E484457-000/01?colorDisplayCode=72 — and BOTH parts matter.
//
// The same garment is sold as more than one price group at once: one carrying
// the current full price, another carrying a clearance price for the leftover
// colours and sizes. Confirmed on リブミニT E484457-000, where /00 is ¥1,500
// with 28 sizes in stock and no 値下げ flag, while /01 is ¥990 flagged
// 「値下げ, 一部色サイズ対象」 with 6 sizes left; same split on グラフィックT
// E483268-000 (¥990 / ¥790) and GU ソフトシアークルーネックT E359527-000
// (¥790 / ¥390).
//
// Dropping the price group collapsed those into one product whose recorded
// price then swung between the two, depending only on which URL that day's
// listing happened to link — surfacing as a 'price_up' that reappeared every
// single day (a real price rise happens once). Keeping it in the id tracks the
// full-price line and the clearance line as the separate things they are.
//
// Colour and size stay *out* of the id on purpose: they live in the query
// string, they share a price within a price group, and collapsing them is what
// the run-wide dedup in processProductUrl is built around.
function productIdFromUrl(url, brand) {
  const match = url.match(/\/products\/([A-Za-z0-9-]+)(?:\/(\d{1,3}))?/);
  if (!match) return `${brand}-${Buffer.from(url).toString('base64url').slice(0, 24)}`;
  const [, code, priceGroup] = match;
  // A URL without the segment keeps the bare code rather than assuming '00' —
  // guessing a price group we did not observe would merge two lines again,
  // which is the exact failure being fixed.
  return priceGroup ? `${brand}-${code}-${priceGroup}` : `${brand}-${code}`;
}

// --- The brand's own price API (the only place a member/限定 price exists) ---
//
// Both uniqlo.com and gu-global.com render the price client-side from
//   /api/commerce/v5/ja/products/<code>/price-groups/00/l2s?withPrices=true&withMemberPricing=true
// whose payload is:
//   result.l2s:    [{ l2Id, color: { code, displayCode }, size: { code, displayCode }, … }]
//   result.prices: { <l2Id>: { guest:  { base: { currency, value }, promo: { … } },
//                              member: { base: { currency, value }, promo: { … } } } }
//
// The JSON-LD embedded in the page only ever carries the *guest* price. When a
// product is on 期間限定価格/アプリ会員特別価格, the discounted amount the site
// actually advertises exists solely in `member` here — confirmed on GU
// サテンキャミソール E361445-000, where the page shows「¥1,490 アプリ会員特別価格
// ¥990」, JSON-LD says 1490, and this API says guest.base=1490, member.base=990.
// Reading only the JSON-LD is what made the dashboard show regular prices for
// products found on the 期間限定価格一覧.
function isPriceApiBody(body) {
  const result = body?.result;
  return Boolean(result && Array.isArray(result.l2s) && result.prices && typeof result.prices === 'object');
}

// Unlike JSON-LD's `priceCurrency`, which is the plain string "JPY", the
// price API nests currency as its own object next to `value`. Stringifying
// that object straight into the row would put "[object Object]" in
// price_events.currency (and into every price the dashboard formats), so
// only a real string is ever accepted and anything else falls back to JPY —
// both storefronts this tracker crawls are the Japanese ones.
function currencyCodeFromPriceNode(node) {
  const currency = node?.currency;
  if (typeof currency === 'string' && currency) return currency;
  if (currency && typeof currency === 'object') {
    for (const key of ['code', 'currencyCode', 'isoCode', 'symbol']) {
      if (typeof currency[key] === 'string' && currency[key]) return currency[key];
    }
  }
  return 'JPY';
}

// Every price a single l2Id (one purchasable colour+size) carries. `member`
// is absent for products with no app-member price, which is why an ordinary
// full-price product is unaffected by any of this.
function priceValuesFromPriceEntry(entry) {
  const values = [];
  for (const audience of ['guest', 'member']) {
    const group = entry?.[audience];
    if (!group || typeof group !== 'object') continue;
    for (const kind of ['base', 'promo']) {
      const node = group[kind];
      if (!node || typeof node !== 'object') continue;
      const numeric = typeof node.value === 'number' ? node.value : Number(node.value);
      // Same sanity bounds the JSON-LD path applies, so a 0-yen placeholder
      // can't win by being numerically the lowest.
      if (Number.isNaN(numeric) || numeric <= 0 || numeric >= 1_000_000) continue;
      values.push({ price: numeric, currency: currencyCodeFromPriceNode(node), label: `${audience}.${kind}` });
    }
  }
  return values;
}

// Narrows result.l2s down to the SKUs the requested URL is actually showing,
// then returns the lowest price any of them can be bought at today.
//
// Narrowing matters because result.prices covers *every* colour and size of
// the product, and colours routinely sit at different prices (one colourway
// on clearance while the rest are full price). Two filters, in order:
//  1. the colour/size display codes in the URL's query string, which is the
//     precise answer whenever the URL carries them;
//  2. failing that (or in addition), SKUs whose guest price equals the price
//     already read from this URL's JSON-LD variant — i.e. the same price tier
//     as the variant the page is displaying. This is what keeps a URL with no
//     colour code from picking up some other colour's deeper discount.
// If a filter would leave nothing, it is skipped rather than applied, so a
// site-side change to the code format degrades to a broader match instead of
// dropping the price entirely.
function extractPriceFromPriceApiBody(body, url, jsonLdPrice, log = () => {}, source = 'price API') {
  const { l2s, prices } = body.result;

  let colorCode = null;
  let sizeCode = null;
  try {
    const params = new URL(url).searchParams;
    colorCode = params.get('colorDisplayCode');
    sizeCode = params.get('sizeDisplayCode');
  } catch {
    // malformed URL — fall through with no variant filter
  }

  let selected = l2s.filter(
    (l2) =>
      (!colorCode || l2?.color?.displayCode === colorCode) && (!sizeCode || l2?.size?.displayCode === sizeCode)
  );
  if (selected.length === 0) {
    log(
      `    ${source}: no l2s entry matches colorDisplayCode=${JSON.stringify(colorCode)} ` +
        `sizeDisplayCode=${JSON.stringify(sizeCode)} — considering all ${l2s.length} of them`
    );
    selected = l2s;
  } else {
    log(
      `    ${source}: ${selected.length}/${l2s.length} l2s entries match colorDisplayCode=${JSON.stringify(colorCode)} ` +
        `sizeDisplayCode=${JSON.stringify(sizeCode)}`
    );
  }

  if (jsonLdPrice != null) {
    const sameTier = selected.filter((l2) =>
      priceValuesFromPriceEntry(prices[l2?.l2Id]).some(
        (value) => value.label.startsWith('guest.') && value.price === jsonLdPrice
      )
    );
    if (sameTier.length > 0) {
      log(`    ${source}: ${sameTier.length} of those have guest price ${jsonLdPrice} (the JSON-LD variant's tier)`);
      selected = sameTier;
    } else {
      log(`    ${source}: none of those have guest price ${jsonLdPrice}, keeping the wider set`);
    }
  }

  let best = null;
  // The regular price to show a discount against. `guest.base` is what a
  // non-member pays before any app-member price applies, so it is the only
  // node that means "list price"; the highest one across the selected SKUs
  // is taken so a partially-discounted colour still reports the undiscounted
  // amount. Note both brands' payloads are requested with
  // includePreviousPrice=false, so this is NOT the pre-markdown price — for a
  // product that is simply marked down (UNIQLO 期間限定価格 included) base and
  // promo are equal and there is no discount to show. It is the GU
  // アプリ会員特別価格 case where the two genuinely differ.
  let listPrice = null;
  for (const l2 of selected) {
    for (const value of priceValuesFromPriceEntry(prices[l2?.l2Id])) {
      if (!best || value.price < best.price) best = { ...value, l2Id: l2?.l2Id };
      if (value.label === 'guest.base' && (listPrice == null || value.price > listPrice)) listPrice = value.price;
    }
  }

  if (!best) {
    log(`    ${source}: no usable price among ${selected.length} l2s entry/entries`);
    return null;
  }

  const stock = stockAcrossEntries(body.result.stocks, selected);
  log(
    `    ${source}: lowest purchasable price is ${best.price} ${best.currency} (${best.label} of l2Id ${best.l2Id}), ` +
      `list price ${listPrice ?? 'unknown'}, stock ${stock.status} (${stock.inStockCount}/${selected.length} SKU in stock)`
  );
  return {
    price: best.price,
    currency: best.currency,
    listPrice,
    priceLabel: best.label,
    stockStatus: stock.status,
    inStockSizeCount: stock.inStockCount,
  };
}

// Stock for the SKUs we selected, from the `result.stocks` map that rides
// along in the same price API response (keyed by l2Id, like result.prices).
// Two things are recorded: whether the product is buyable at all in the
// colour the URL is showing — so the dashboard can stop advertising a price
// nobody can act on — and how many sizes are left, which is the signal worth
// having later, since a 通常値下げ runs "until it sells out" and a thinning
// size run is what precedes the next markdown.
function stockAcrossEntries(stocks, selected) {
  if (!stocks || typeof stocks !== 'object') return { status: null, inStockCount: null };
  let known = 0;
  let inStockCount = 0;
  for (const l2 of selected) {
    const statusCode = stocks[l2?.l2Id]?.statusCode;
    if (typeof statusCode !== 'string' || statusCode === '') continue;
    known++;
    if (statusCode !== 'STOCK_OUT') inStockCount++;
  }
  if (known === 0) return { status: null, inStockCount: null };
  return { status: inStockCount > 0 ? 'in_stock' : 'stock_out', inStockCount };
}

// Scans the JSON responses the page fetched for the price API above. Only
// responses whose own URL carries this product's code are considered, so a
// recommendation widget's payload for other products can never be mistaken
// for this one's price.
function extractPriceFromPriceApiResponses(responses, url, jsonLdPrice, log = () => {}) {
  const productCode = (url.match(/\/products\/([A-Za-z0-9-]+)/) || [])[1];
  let best = null;
  for (const { url: responseUrl, body } of responses) {
    if (productCode && !responseUrl.includes(productCode)) continue;
    if (!isPriceApiBody(body)) continue;
    log(`  price API response ${responseUrl}`);
    const found = extractPriceFromPriceApiBody(body, url, jsonLdPrice, log);
    if (found && (!best || found.price < best.price)) best = found;
  }
  if (!best) log('  no l2s price API response found among the sniffed JSON responses');
  return best;
}

// The single entry point both the real scraper and the debug dump use, so a
// debug trace can never disagree with what a scheduled run would record.
//
// The JSON-LD is still what identifies the product (its name, its
// priceValidUntil end date, and the per-variant regular price); the price API
// can only *lower* the price from there, which is exactly the member/期間限定
// case. Falling back to a blind search of the sniffed JSON stays last: it can
// pick up any number that merely looks like a price, so it must not get the
// chance to override a price that one of the structured paths understood.
function extractPriceAndName(html, url, candidateJsonResponses, log = () => {}) {
  log('--- price extraction from rendered HTML (JSON-LD / meta / __NEXT_DATA__) ---');
  let result = extractPriceFromRenderedHtml(html, url, log);
  // Kept separately because `result.price` is overwritten below when the API
  // undercuts it, and the pre-API figure is the list price we want to report.
  const jsonLdPrice = result?.price ?? null;

  log(`--- brand price API, across ${candidateJsonResponses.length} sniffed JSON response(s) ---`);
  const apiPrice = extractPriceFromPriceApiResponses(candidateJsonResponses, url, jsonLdPrice, log);
  if (apiPrice && (!result || apiPrice.price < result.price)) {
    log(
      `  price API price ${apiPrice.price} is lower than ` +
        `${result ? `the JSON-LD price ${result.price}` : 'anything the rendered HTML gave'} — using it`
    );
    // Only the price moves: the JSON-LD's own priceCurrency is the more
    // trustworthy currency of the two (a plain ISO string, straight off the
    // page being recorded), so it is kept whenever the page had one.
    result = withLimitedPriceEndDateFallback(
      { ...(result ?? {}), price: apiPrice.price, currency: result?.currency ?? apiPrice.currency },
      html,
      log
    );
  } else if (apiPrice) {
    log(`  price API price ${apiPrice.price} is not lower than the JSON-LD price ${result.price} — keeping the latter`);
  }

  if (!result) {
    log(`--- nothing structured matched, blind-searching ${candidateJsonResponses.length} sniffed JSON response(s) ---`);
    for (const { url: responseUrl, body } of candidateJsonResponses) {
      const price = findPriceInObject(body);
      log(`  response ${responseUrl}: ${price != null ? `found price=${price}` : 'no plausible price field'}`);
      if (price != null) {
        result = withLimitedPriceEndDateFallback({ price, currency: 'JPY' }, html, log);
        break;
      }
    }
  }

  if (!result) return null;

  // Prefer the name captured from the exact same JSON-LD candidate as the
  // price (see extractPriceFromRenderedHtml); only fall back to an
  // independent og:title/<title> scan when the price came from a path that
  // has no associated name of its own.
  const name = result.name ?? extractNameFromRenderedHtml(html);

  // The regular price this one is discounted from, so a row can say "¥3,990
  // → ¥2,990" rather than only the amount paid. Two independent readings of
  // it exist — the JSON-LD variant's own price and the price API's
  // guest.base — and the higher wins, since a discount is only understated,
  // never overstated, by taking the larger reference. Left null when neither
  // is above the price actually recorded: there is then no discount to show,
  // which is the honest answer rather than a 0% one.
  const listPriceCandidates = [jsonLdPrice, apiPrice?.listPrice].filter((value) => value != null);
  const listPrice = listPriceCandidates.length > 0 ? Math.max(...listPriceCandidates) : null;

  // What kind of price this is, read off the page's own data instead of
  // inferred from which listing page the product turned up on (which is all
  // event_type has ever known). 'member' is claimed only when the API price
  // actually won *and* came from a member node — if the member price merely
  // ties the guest one there is no member discount to speak of.
  const usedApiPrice = apiPrice != null && result.price === apiPrice.price && apiPrice.price < (jsonLdPrice ?? Infinity);
  let priceType;
  if (usedApiPrice && apiPrice.priceLabel?.startsWith('member.')) priceType = 'member';
  else if (result.limitedPriceEndDate) priceType = 'limited';
  else priceType = 'markdown';

  log(
    `resolved: price=${result.price}, listPrice=${listPrice ?? 'null'}, priceType=${priceType}, ` +
      `stock=${apiPrice?.stockStatus ?? 'unknown'} (${apiPrice?.inStockSizeCount ?? '?'} size(s) in stock)`
  );

  return {
    price: result.price,
    currency: result.currency,
    name,
    limitedPriceEndDate: result.limitedPriceEndDate ?? null,
    // Recorded whenever it is known, even when it equals the price paid.
    // "There is no member discount today" is itself a fact worth keeping —
    // nulling it would make a full-price observation indistinguishable from
    // one where the guest price could not be read at all. Deciding whether a
    // discount exists is then the reader's job: it does, exactly when
    // list_price > price.
    listPrice,
    priceType,
    // Stock is independent of which price won, so it is taken from the API
    // response whenever there was one — including when its price lost.
    stockStatus: apiPrice?.stockStatus ?? null,
    inStockSizeCount: apiPrice?.inStockSizeCount ?? null,
  };
}

// --- Rendering a product page and extracting price/name from it ---

async function collectRenderedPage(
  page,
  url,
  productCode,
  candidateJsonResponses,
  {
    navTimeoutMs = NAV_TIMEOUT_MS,
    settleMs = RENDER_SETTLE_MS,
    priceApiWaitMs = PRICE_API_WAIT_MS,
    onlyMatchingProductCode = true,
    log = () => {},
  } = {}
) {
  // Resolved as soon as a captured response turns out to be the price API,
  // so the settle below can stop early instead of always burning its full
  // budget. Waiting for it is not optional: the price API is fetched by the
  // page's own JavaScript *after* domcontentloaded, so a fixed short settle
  // would sometimes read the DOM before the member/期間限定 price exists and
  // silently record the regular price instead.
  let resolvePriceApiSeen;
  const priceApiSeen = new Promise((resolve) => {
    resolvePriceApiSeen = resolve;
  });

  page.on('response', async (response) => {
    try {
      const contentType = response.headers()['content-type'] || '';
      if (!contentType.includes('application/json')) return;
      if (onlyMatchingProductCode && productCode && !response.url().includes(productCode)) return;
      const json = await response.json();
      candidateJsonResponses.push({ url: response.url(), body: json });
      if ((!productCode || response.url().includes(productCode)) && isPriceApiBody(json)) {
        log(`price API response captured: ${response.url()}`);
        resolvePriceApiSeen();
      }
    } catch {
      // response body not readable as JSON, or already consumed — ignore
    }
  });

  log(`goto start (timeout ${navTimeoutMs}ms)`);
  await withTimeout(page.goto(url, { waitUntil: 'domcontentloaded', timeout: navTimeoutMs }), navTimeoutMs + 2_000, 'goto');
  log('goto done, waiting for the price API');
  await withTimeout(priceApiSeen, priceApiWaitMs, 'price API response').catch(() => {
    log(`no price API response within ${priceApiWaitMs}ms — continuing with whatever the page rendered`);
  });
  log('settling');
  await page.waitForTimeout(settleMs);
  log('reading rendered content');
  const html = await withTimeout(page.content(), CONTENT_TIMEOUT_MS, 'page.content');
  log('content read');
  return html;
}

async function closeContextSafely(context, log = () => {}) {
  try {
    await withTimeout(context.close(), CONTEXT_CLOSE_TIMEOUT_MS, 'context.close');
  } catch (err) {
    log(`context.close did not finish cleanly: ${err.message}`);
  }
}

async function renderAndExtract(browser, url, { log = () => {}, renderOptions = {}, outerTimeoutMs = PRODUCT_TIMEOUT_MS } = {}) {
  const productCode = (url.match(/\/products\/([A-Za-z0-9-]+)/) || [])[1];
  const context = await browser.newContext({ userAgent: USER_AGENT, locale: 'ja-JP' });
  const page = await context.newPage();

  // The JSON responses the page fetches are captured because the member/
  // 期間限定 price lives only in one of them (the l2s price API). Capture is
  // restricted to responses whose own URL mentions this product's code —
  // otherwise a recommendation/cross-sell widget's API call for a *different*
  // product could be mistaken for this one's price.
  const candidateJsonResponses = [];

  try {
    const renderedHtml = await withTimeout(
      collectRenderedPage(page, url, productCode, candidateJsonResponses, { log, ...renderOptions }),
      outerTimeoutMs,
      url
    );

    const result = extractPriceAndName(renderedHtml, url, candidateJsonResponses, log);
    if (!result) {
      log('extraction FAILED: no price found via any strategy');
      return null;
    }

    log(
      `extraction SUCCEEDED: price=${result.price} ${result.currency}, name=${JSON.stringify(result.name)}, ` +
        `limitedPriceEndDate=${JSON.stringify(result.limitedPriceEndDate)}`
    );
    return result;
  } finally {
    await closeContextSafely(context, log);
  }
}

// --- Discovery and price reading via the brand's own commerce API ---
//
// 一覧ページのHTMLから商品リンクを拾う方式をやめて、一覧ページ自身が使って
// いるAPIを直接叩く。HTML方式には2つの穴があった(いずれも2026-08-21に実測):
//
//   1. 一覧は無限スクロールで、HTMLには1ページ目の36件しか入らない。
//      UNIQLO値下げ(レディース)は実際には295件、GU値下げ(レディース)は227件。
//      8割以上を取りこぼしていた。
//   2. そのHTMLへの埋め込み自体が不安定で、同じURLが数分違いで37件→1件に
//      なることがある(GUだけでなくUNIQLOでも観測)。0件の日もあった。
//
// APIは pagination.total を返すので、何件あるかを知った上で最後まで辿れる。
// 商品ページを描画する必要も無くなる(価格・在庫・期間限定の終了日はすべて
// l2s APIに入っている)ので、ブラウザは通常の巡回では使わない。

const SEARCH_PAGE_SIZE = 36;
const SEARCH_MAX_PAGES = 60;
// l2s は1件あたり0.5秒ほど。直列だと商品数ぶんそのまま伸びるので、まとめて
// 取ってから記録する。記録側は直列のまま(同じ商品の重複判定と前回行の比較が
// 順序に依存するため)。
const L2S_CONCURRENCY = 6;

// 同じ商品が複数の一覧に出る(値下げと期間限定、GUのアプリ会員価格と値下げなど)。
// 1回の実行の中では l2s の中身は変わらないので、取り直さない。
const l2sCache = new Map();

const brandOrigin = (brand) => (brand === 'gu' ? 'https://www.gu-global.com' : 'https://www.uniqlo.com');

const listingPageUrl = (brand) => `${brandOrigin(brand)}/jp/ja/feature/sale/women`;

function productPageUrl(brand, productId, priceGroup) {
  const base = `${brandOrigin(brand)}/jp/ja/products/${productId}`;
  return priceGroup ? `${base}/${priceGroup}` : base;
}

// 一時的な通信失敗(fetch failed / タイムアウト / 429 / 5xx)は数回やり直す。
// 以前は1回失敗するとその商品はその日の記録から丸ごと落ち、サイトには出ているのに
// トラッカーの初検出が翌日以降にずれていた(京都限定フリースの取りこぼし)。
const FETCH_ATTEMPTS = 4;
const FETCH_RETRY_DELAYS_MS = [2_000, 5_000, 15_000];
const FETCH_TIMEOUT_MS = 30_000;

async function fetchWithRetry(url, options) {
  let lastError;
  for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt += 1) {
    try {
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      // 最後の試行は応答をそのまま返し、呼び出し側が URL 付きで `HTTP <status>` を投げる。
      if ((res.status !== 429 && res.status < 500) || attempt === FETCH_ATTEMPTS - 1) return res;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    if (attempt < FETCH_ATTEMPTS - 1) await sleep(FETCH_RETRY_DELAYS_MS[attempt]);
  }
  throw lastError;
}

async function postJson(url, body, referer) {
  const res = await fetchWithRetry(url, {
    method: 'POST',
    headers: {
      'User-Agent': USER_AGENT,
      'Accept-Language': 'ja-JP,ja;q=0.9',
      'Content-Type': 'application/json',
      Origin: new URL(url).origin,
      Referer: referer,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} POST ${url}`);
  return res.json();
}

async function getJson(url, referer) {
  const res = await fetchWithRetry(url, {
    headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'ja-JP,ja;q=0.9', Referer: referer },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} GET ${url}`);
  return res.json();
}

// 一覧APIを最後のページまで辿る。pagination.total が分かるので、何件取れる
// はずなのかを実測と突き合わせられる。
async function discoverProductsViaApi(source) {
  const origin = brandOrigin(source.brand);
  const referer = listingPageUrl(source.brand);
  const cap = source.maxProducts ?? DEFAULT_MAX_PRODUCTS_PER_SOURCE;
  // 全商品の一覧(通常価格の記録用)だけは1ページ100件で引く。値下げ・期間限定の
  // 一覧は従来どおり36件のまま。
  const pageSize = source.pageSize ?? SEARCH_PAGE_SIZE;
  const items = [];
  let total = null;

  for (let page = 0; page < SEARCH_MAX_PAGES; page += 1) {
    const offset = page * pageSize;
    if (offset >= cap) break;
    const body = await postJson(
      `${origin}/jp/api/commerce/v5/ja/products/search?httpFailure=true`,
      { ...source.api, offset, limit: pageSize },
      referer
    );
    const pageItems = body?.result?.items ?? [];
    total = body?.result?.pagination?.total ?? total;
    items.push(...pageItems);
    if (pageItems.length === 0 || items.length >= (total ?? 0)) break;
    await sleep(REQUEST_DELAY_MS);
  }

  logLineFieldProbe(source, items);
  await logDetailLineProbe(source, items);
  return { items: items.slice(0, cap), total };
}

// コラボ・ライン(UNIQLO:C / UNIQLO U / +J など)が一覧APIのどの項目に入って
// いるかを調べる診断。バッジ表示の前に、実データで項目名を確かめるためのもの。
// 1ソースにつき1回だけ、項目名の一覧と、ライン名らしき値を持つ項目を出す。
const lineProbeDone = new Set();
const detailProbeDone = new Set();

// 一覧APIにライン名が無かったので、商品詳細APIにあるかを調べる。UNIQLO:C の
// イージーワイドパンツ(487258)と UNIQLO U(487270)があれば優先して見る。
// 項目の全パスと、productFlags の名前の一覧も出す(一部店舗商品以外の印も分かる)。
async function logDetailLineProbe(source, items) {
  if (detailProbeDone.has(source.brand) || items.length === 0) return;
  detailProbeDone.add(source.brand);
  const flagNames = new Map();
  for (const item of items) {
    for (const f of item?.representative?.flags?.productFlags ?? []) {
      flagNames.set(f?.name ?? f?.code, (flagNames.get(f?.name ?? f?.code) ?? 0) + 1);
    }
  }
  console.log(`::group::detail-probe ${source.brand}`);
  console.log(`productFlags: ${[...flagNames].map(([k, v]) => `${k}×${v}`).join(', ') || '(なし)'}`);
  const preferred = items.filter((i) => /48725[0-9]|48727[0-9]/.test(i.productId ?? ''));
  const targets = [...preferred, ...items].slice(0, 3);
  for (const item of targets) {
    const url = `${brandOrigin(source.brand)}/jp/api/commerce/v5/ja/products/${item.productId}/price-groups/${item.priceGroup ?? '00'}/details.json`;
    try {
      const body = await getJson(url, listingPageUrl(source.brand));
      const paths = new Map();
      const walk = (v, path) => {
        if (typeof v === 'string') {
          if (LINE_PATTERN.test(v) || /sub.?brand|line|label/i.test(path)) paths.set(path, v.slice(0, 60));
        } else if (Array.isArray(v)) v.slice(0, 10).forEach((x) => walk(x, `${path}[]`));
        else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
      };
      walk(body, '');
      console.log(`  ${item.productId} ${item.name}: ${[...paths].map(([k, v]) => `${k}=${v}`).join(' ; ') || 'ヒットなし'}`);
    } catch (err) {
      console.log(`  ${item.productId}: ${err.message}`);
    }
  }
  console.log('::endgroup::');
}
const LINE_PATTERN = /uniqlo\s*:?\s*[cu]\b|\+j|marni|jw\s*anderson|collab|コラボ|一部店舗|店舗限定|店舗のみ/i;
function logLineFieldProbe(source, items) {
  if (lineProbeDone.has(source.brand) || items.length === 0) return;
  lineProbeDone.add(source.brand);
  console.log(`::group::line-probe ${source.brand} (項目名)`);
  console.log(`item keys: ${Object.keys(items[0]).join(', ')}`);
  const hits = new Map();
  const walk = (value, path, productId) => {
    if (typeof value === 'string') {
      if (LINE_PATTERN.test(value)) {
        const entry = hits.get(path) ?? { values: new Set(), examples: [] };
        entry.values.add(value);
        if (entry.examples.length < 3) entry.examples.push(productId);
        hits.set(path, entry);
      }
    } else if (Array.isArray(value)) {
      value.slice(0, 20).forEach((v) => walk(v, `${path}[]`, productId));
    } else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) walk(v, path ? `${path}.${k}` : k, productId);
    }
  };
  for (const item of items) walk(item, '', item.productId);
  if (hits.size === 0) console.log('ライン名らしき値を持つ項目は見つからなかった');
  for (const [path, { values, examples }] of hits) {
    console.log(`  ${path}: ${[...values].slice(0, 8).join(' | ')} (例: ${examples.join(', ')})`);
  }
  console.log('::endgroup::');
}

// 期間限定・アプリ会員価格といった値引きの種類は、l2s の flags.priceFlags に
// サイト自身のラベルとして入っている(code は機械可読、name は「8/27まで
// 期間限定価格」のような表示文字列そのもの)。前回行との比較に頼らず、
// その日のページが言っていることをそのまま記録できる。
const PRICE_FLAG_TO_PRICE_TYPE = {
  limitedOffer: 'limited',
  appmemberLimited: 'member',
  discount: 'markdown',
};

const jstParts = (epochSeconds) => {
  const shifted = new Date((epochSeconds + 9 * 60 * 60) * 1000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
  };
};

const isoDate = (year, month, day) =>
  `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

// effectiveTime.end は「切り替わる瞬間」で、実測では金曜2:00(JST)。サイトの
// 表示は「8/27まで」なので、終了日は end の前日にあたる。朝方に切り替わる
// 限りこの判定でよく、仮に0:00や6:00に変わっても同じ結果になる。
function endDateFromEffectiveTime(end) {
  if (typeof end !== 'number' || end <= 0) return null;
  const parts = jstParts(end);
  if (parts.hour < 12) {
    const previous = jstParts(end - 24 * 60 * 60);
    return isoDate(previous.year, previous.month, previous.day);
  }
  return isoDate(parts.year, parts.month, parts.day);
}

// サイトが出している "8/27" に、effectiveTime から取った年を付ける。年をまたぐ
// 期間限定(12/28〜1/1 など)で年がずれないよう、end から最も近い年を選ぶ。
function endDateFromWording(dateText, end) {
  const match = typeof dateText === 'string' ? dateText.match(/^(\d{1,2})\/(\d{1,2})$/) : null;
  if (!match || typeof end !== 'number' || end <= 0) return null;
  const [, month, day] = match.map(Number);
  const { year } = jstParts(end);
  const endMs = end * 1000;
  let best = null;
  for (const candidateYear of [year - 1, year, year + 1]) {
    const candidate = isoDate(candidateYear, month, day);
    const distance = Math.abs(Date.parse(`${candidate}T00:00:00Z`) - endMs);
    if (!best || distance < best.distance) best = { candidate, distance };
  }
  // 60日以上離れているなら "8/27" の読みそのものが疑わしいので採用しない。
  return best && best.distance < 60 * 24 * 60 * 60 * 1000 ? best.candidate : null;
}

// 1つの商品が複数の値引きフラグを持つことがある(値下げ棚にも期間限定棚にも
// 出ている商品など)。どれを記録するかは、その商品を見つけた一覧が何で
// 絞っていたかで決める。並び順まかせにすると、同じ商品でも実行のたびに
// ラベルが変わりかねない。
function priceFlagFromL2s(body, preferredCodes = [], log = () => {}) {
  return (
    pickPriceFlag(body, (code) => preferredCodes.includes(code), log) ??
    pickPriceFlag(body, () => true, log)
  );
}

function pickPriceFlag(body, accept, log) {
  const entries = body?.result?.l2s ?? [];
  for (const l2 of entries) {
    for (const flag of l2?.flags?.priceFlags ?? []) {
      const priceType = PRICE_FLAG_TO_PRICE_TYPE[flag?.code];
      if (!priceType || !accept(flag.code)) continue;
      const end = flag?.effectiveTime?.end;
      const fromWording = endDateFromWording(flag?.nameWording?.substitutions?.date, end);
      const fromTime = endDateFromEffectiveTime(end);
      if (fromWording && fromTime && fromWording !== fromTime) {
        log(`    price flag ${flag.code}: サイト表示は ${fromWording}、effectiveTime からは ${fromTime} — 表示側を採用`);
      }
      return {
        code: flag.code,
        name: flag?.name ?? null,
        priceType,
        // 終わりがあるのは期間限定だけではない。GUのアプリ会員特別価格も
        // 「8/27までアプリ会員特別価格」と期限付きで出る。終わりの有無は
        // 値引きの種類ではなく effectiveTime が持っているので、そちらで決める
        // (通常値下げは start/end とも0で、自然と日付なしになる)。
        limitedPriceEndDate: fromWording ?? fromTime,
      };
    }
  }
  return null;
}

// l2s API を1回の実行の中で使い回して引く。失敗したものはキャッシュに残さない。
function fetchL2sBody(brand, productId, priceGroup) {
  const cacheKey = `${brand}:${productId}:${priceGroup}`;
  if (!l2sCache.has(cacheKey)) {
    l2sCache.set(
      cacheKey,
      getJson(
        `${brandOrigin(brand)}/jp/api/commerce/v5/ja/products/${productId}/price-groups/${priceGroup}/l2s` +
          '?withPrices=true&withStocks=true&includePreviousPrice=false&withMemberPricing=true',
        listingPageUrl(brand)
      ).catch((err) => {
        // 失敗したものを残すと、後続のソースでも同じ失敗を繰り返すだけになる。
        l2sCache.delete(cacheKey);
        throw err;
      })
    );
  }
  return l2sCache.get(cacheKey);
}

// 値下げ・期間限定の対象範囲。公式が「一部色サイズ対象」と示している商品だけ、
// 他の価格グループ(通常価格側)のSKUも引いて、対象側と突き合わせる。
// フラグが無い商品は追加の通信をしない(全色全サイズ)。
const PRICE_GROUP_CANDIDATES = ['00', '01', '02'];
async function resolveScope(source, item, productId, priceGroup, body, log) {
  const groupL2s = body.result.l2s;
  if (!hasPartialScopeFlag(groupL2s, item)) return computeScope({ groupL2s, allL2s: null, item });
  const all = [...groupL2s];
  let fetchedOthers = 0;
  let failed = false;
  for (const group of PRICE_GROUP_CANDIDATES) {
    if (group === priceGroup) continue;
    try {
      const other = await fetchL2sBody(source.brand, productId, group);
      if (isPriceApiBody(other)) {
        all.push(...other.result.l2s);
        fetchedOthers += 1;
      }
    } catch (err) {
      // その価格グループが無い商品もある(404/400)。それ以外(タイムアウト・5xx・429)は
      // 「無かった」ではなく「取れなかった」なので、全体のSKUが分からない扱いにする。
      if (!/HTTP (400|404)\b/.test(String(err?.message ?? err))) failed = true;
    }
  }
  // 比べる相手が1つも取れていない、または一部が取れていないときは、全色全サイズと
  // 誤って記録しないよう範囲を未判定(null)にする。
  if (failed || fetchedOthers === 0) {
    log(`    scope: ${productId} は一部対象と示されているが、他の価格グループを取り切れず範囲は未判定`);
    return null;
  }
  const scope = computeScope({ groupL2s, allL2s: all, item });
  if (!scope) log(`    scope: ${productId} は一部対象と示されているが、全体のSKUを取れず範囲は未判定`);
  return scope;
}

// 商品1件ぶんを、一覧APIの項目と l2s API のレスポンスだけから組み立てる。
// 返す形は renderAndExtract と同じなので、記録側は変えずに済む。
async function extractViaApi(source, item, log = () => {}) {
  const productId = item?.productId;
  const priceGroup = item?.priceGroup ?? null;
  if (!productId) return null;

  const url = productPageUrl(source.brand, productId, priceGroup);
  const body = await fetchL2sBody(source.brand, productId, priceGroup);
  if (!isPriceApiBody(body)) {
    log(`    l2s response was not a price payload for ${productId}/${priceGroup}`);
    return null;
  }

  // 一覧APIが返している価格を、色違いの深い値引きに引っ張られないための
  // 目安として渡す(HTML方式で JSON-LD の価格が担っていた役割と同じ)。
  const tierHint = item?.prices?.promo?.value ?? item?.prices?.base?.value ?? null;
  const priced = extractPriceFromPriceApiBody(body, url, tierHint, log, 'l2s API');
  if (!priced) return null;

  const flag = priceFlagFromL2s(body, source.api?.flagCodes ?? [], log);
  const scope = await resolveScope(source, item, productId, priceGroup, body, log);
  // 記録した価格そのものが会員価格なら、フラグが何であれ 'member'。price_type は
  // 「この金額が何なのか」を表すもので、値下げ棚から見つけた商品でも、実際に
  // 記録した金額が会員価格なら値下げとは呼べない。棚の種類は event_type が持つ。
  // フラグも読めなければ通常値下げとして扱う。
  const priceType = priced.priceLabel?.startsWith('member.') ? 'member' : flag?.priceType ?? 'markdown';

  return {
    url,
    name: item?.name ?? productId,
    // 商品自身の区分表記(MEN / WOMEN / 男女兼用 / KIDS / BABY)。どの一覧で
    // 見つけたかより、商品ページに書いてある区分を正とする。
    // 男女兼用・ユニセックスはサイズ表記の区分(sizeGender: MEN/WOMEN)で振り分ける。
    // 例: GU ウィンドプルーフシェルパーカ = ユニセックス / サイズ表記 MEN → メンズ。
    // サイズ表記にも区分が無い(NO_GENDER)ものだけ男女兼用として両方に出す。
    gender: resolveItemGender(item?.genderName, item?.sizeGender),
    price: priced.price,
    currency: priced.currency,
    listPrice: priced.listPrice,
    priceType,
    priceFlagName: flag?.name ?? null,
    // 商品ページに値引きの印・promo 価格があるか(一覧が古いだけの商品を見分ける。listing-staleness.mjs)。
    priceFlagCode: flag?.code ?? null,
    hasPromo: hasPromoPrice(body),
    stockStatus: priced.stockStatus,
    inStockSizeCount: priced.inStockSizeCount,
    // 終了日は price_type とは独立に残す。会員価格が期間限定より安くて
    // price_type が 'member' になっても、その値引きに終わりがあることは
    // 変わらないため。
    limitedPriceEndDate: flag?.limitedPriceEndDate ?? null,
    // 対象範囲。null は「判定できなかった」(全色全サイズとは区別する)。
    scopeKind: scope?.kind ?? null,
    scopeDetail: scope?.detail ?? null,
    // 商品写真(一覧の代表色)。取れなければ null。
    imageUrl: imageUrlOfItem(item),
  };
}

// 決まった数だけ並行して走らせる。l2s は1件0.5秒ほどなので、直列だと商品数に
// 比例して伸びる。記録側は直列を保ちたいので、取得だけをまとめて行う。
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = { ok: true, value: await worker(items[index], index) };
      } catch (err) {
        results[index] = { ok: false, error: err };
      }
    }
  });
  await Promise.all(runners);
  return results;
}

// --- 一覧から外れた既知商品の値上げ確認 ---
//
// 巡回は値下げ・期間限定の一覧だけなので、期間限定が終わって一覧から外れた商品は
// 見に行かなくなる。そうした商品の値上げ(価格改定)も拾うため、直近に記録した
// 商品のうち今日の一覧に無かったものを、価格APIで1件ずつ確認する。
// 記録するのは「これまで記録したどの価格・定価よりも高く、かつ値引きされていない」
// ときだけ(price_up)。期間限定が終わって元の価格に戻っただけの商品は、定価以下
// なので記録しない。
//
// 以前は直近60日に記録した商品だけを見ていたが、去年のモデルのように長く一覧から
// 外れていた商品も対象にするため、期間で区切らず全履歴を見る。毎回の行をそのまま
// 読むと量が増え続けるので、価格・区分・定価欄・終了日が変わった行だけを持つ
// price_change_points ビュー(migration 0015/0016)から読む。最高値と定価の判定は
// 変わった行だけで同じ結果になる。
async function revisitKnownProducts(productRunState) {
  const known = new Map(); // product_id -> { latest, maxPrice }
  for (let from = 0; from < 200000; from += 1000) {
    const { data, error } = await supabase
      .from('price_change_points')
      .select('product_id, product_name, brand, gender, category, url, price, list_price, scraped_at')
      .order('product_id', { ascending: true })
      .order('scraped_at', { ascending: true })
      .range(from, from + 999);
    if (error) throw error;
    for (const r of data) {
      const k = known.get(r.product_id) ?? { latest: r, maxPrice: 0, trustedList: null };
      k.latest = r;
      k.maxPrice = Math.max(k.maxPrice, r.price ?? 0, r.list_price ?? 0);
      // 定価として信用できるのは、その時の価格より高い定価が付いていた行だけ
      // (期間限定・会員価格)。値下げ品はサイトの定価欄が値下げ後の価格に
      // 書き換わっていて、元の価格に戻っただけでも値上げに見えてしまう。
      if (r.list_price != null && r.price != null && r.list_price > r.price) {
        k.trustedList = Math.max(k.trustedList ?? 0, r.list_price);
      }
      known.set(r.product_id, k);
    }
    if (data.length < 1000) break;
  }

  const candidates = [...known.entries()].filter(([id, k]) => !productRunState.has(id) && k.trustedList != null);
  console.log(`[revisit] 一覧外の既知商品 ${candidates.length}件を確認`);
  let ups = 0;
  let failed = 0;
  const results = await mapWithConcurrency(candidates, L2S_CONCURRENCY, async ([productId, { latest, maxPrice, trustedList }]) => {
    const m = String(latest.url ?? '').match(/\/products\/([A-Za-z0-9-]+)(?:\/(\d{1,3}))?/);
    if (!m) return null;
    const source = { brand: latest.brand, api: { flagCodes: [] } };
    const extracted = await extractViaApi(source, { productId: m[1], priceGroup: m[2] ?? '00', name: latest.product_name });
    if (!extracted || extracted.price == null) return null;
    // 商品ページに値引きの印か promo 価格があるなら、まだ値引き中(期間限定が終わって値下げ価格に戻っただけ)。値上げではない。
    const discounted =
      (extracted.listPrice != null && extracted.price < extracted.listPrice) || !!extracted.priceFlagCode || extracted.hasPromo === true;
    // 本当の定価(trustedList)より高く、これまで記録したどの価格よりも高いときだけ値上げ。
    if (discounted || extracted.price <= trustedList || extracted.price <= maxPrice) return null;
    const row = {
      product_id: productId,
      product_name: latest.product_name,
      brand: latest.brand,
      gender: latest.gender,
      category: latest.category,
      event_type: 'price_up',
      url: latest.url,
      price: extracted.price,
      list_price: extracted.listPrice ?? null,
      currency: extracted.currency,
      price_type: null,
      stock_status: extracted.stockStatus ?? null,
      in_stock_size_count: extracted.inStockSizeCount ?? null,
      limited_price_end_date: null,
      scraped_at: new Date().toISOString(),
    };
    const { error } = await supabase.from('price_events').insert(row);
    if (error) throw error;
    console.log(`::notice title=revisit 値上げ::${latest.brand} ${latest.product_name} 定価¥${trustedList} → ¥${extracted.price}`);
    return true;
  });
  for (const r of results) {
    if (!r.ok) failed++;
    else if (r.value) ups++;
  }
  // 実行ログが読めない環境からでも結果を確認できるよう、注記でも出す。
  console.log(`::notice title=revisit::一覧外の既知商品 ${candidates.length}件を確認、値上げ ${ups}件、失敗 ${failed}件`);
}

// テスト実行(2026-10-20 04:16 JST)で誤って記録した price_up を消す。一度きりの掃除用。
// revisit が書いた行は price_type が null なので、それで本体の price_up と区別する。
const CLEANUP_REVISIT_TOKEN = 'cleanup-revisit-20261020';
async function cleanupRevisitTestRows() {
  const { data, error } = await supabase
    .from('price_events')
    .delete()
    .eq('event_type', 'price_up')
    .is('price_type', null)
    .gte('scraped_at', '2026-10-19T19:00:00Z')
    .lte('scraped_at', '2026-10-19T19:50:00Z')
    .select('id');
  if (error) throw error;
  console.log(`::notice title=cleanup-revisit::${data.length}行を削除`);
}

// --- Recording price events ---

async function fetchLatestRecordedPrice(productId) {
  const { data, error } = await supabase
    .from('price_events')
    .select('id, price, currency, price_type, limited_price_end_date, scraped_at, category')
    .eq('product_id', productId)
    .order('scraped_at', { ascending: false })
    .limit(1);
  if (error) throw error;
  return data?.[0] ?? null;
}

// 同じ商品の別の価格グループに、指定時刻の日(日本時間)より前の値下げ・期間限定の
// 記録があるか。あれば、その種類('markdown'/'limited')の集合を返す。
async function fetchSiblingFamiliesBefore(productId, iso) {
  const base = baseProductId(productId);
  const dayStartJst = new Date(`${jstDay(iso)}T00:00:00+09:00`).toISOString();
  const { data, error } = await supabase
    .from('price_events')
    .select('product_id, event_type')
    .or(`product_id.eq.${base},product_id.like.${base}-__`)
    .neq('product_id', productId)
    .in('event_type', ['first_markdown', 'markdown', 'first_limited', 'limited'])
    .lt('scraped_at', dayStartJst)
    .limit(1000);
  if (error) throw error;
  const families = new Set();
  for (const r of data ?? []) {
    if (baseProductId(r.product_id) !== base) continue;
    const f = familyOfEventType(r.event_type);
    if (f) families.add(f);
  }
  return families;
}

// 指定時刻の日(日本時間)より前の最新行。同じ日の2回目の巡回が比較に使う。
async function fetchLatestRecordedPriceBefore(productId, iso) {
  const dayStartJst = new Date(`${jstDay(iso)}T00:00:00+09:00`).toISOString();
  const { data, error } = await supabase
    .from('price_events')
    .select('id, price, currency, price_type, limited_price_end_date, scraped_at')
    .eq('product_id', productId)
    .lt('scraped_at', dayStartJst)
    .order('scraped_at', { ascending: false })
    .limit(1);
  if (error) throw error;
  return data?.[0] ?? null;
}

const jstDay = (iso) => new Date(new Date(iso).getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);

// Same JST calendar day, i.e. was the last row for this product recorded on
// today's date already? Used to collapse re-runs (manual re-triggers, the
// second scheduled run of the day, testing) onto a single row per product per
// day instead of piling up multiple same-day points that make the price
// history look jagged for no real reason.
//
// 暦日は日本時間で切る。値下げも期間限定価格も日本時間で入れ替わり、
// ダッシュボード側の日付集計(docs/app.js の jstDayOf)も日本時間なので、
// ここだけ UTC で切ると境界がずれる。UTC の日付境界は 09:00 JST に来るため、
// 09:00 をまたいだ2回の巡回が「別の日」と判定され、同じ日の同じ商品に
// 2行できてしまう。scrape.yml のスケジュールは1日2回あり、Actions の遅延で
// 片方が 09:00 JST を越えることは普通に起きる。
function isSameJstCalendarDay(isoA, isoB) {
  return jstDay(isoA) === jstDay(isoB);
}

// 再値下げ — a 期間限定価格 stacked on top of a product that was *already*
// permanently marked down — is the one price "型" the product page cannot
// tell you about. The page shows today's price and today's flags; that this
// same product sat at a plain 値下げ price last week exists only in our own
// history. So unlike member/limited/markdown, which are read straight off the
// page, this one is decided by comparing against the previous recorded row.
//
// It refines 'limited' only. A GU アプリ会員特別価格 is a different mechanism
// (a membership price, not a further markdown), and 再値下げ as the reference
// material defines it is specifically 通常値下げ→期間限定価格, so 'member' is
// left alone rather than being overwritten and losing that distinction.
//
// Rows written before price_type existed still carry limited_price_end_date,
// which is enough to tell whether that observation was a period-limited price
// — so the check works against history already in the table instead of
// needing two fresh scrapes to become useful.
function previousPriceTypeOf(latest) {
  if (!latest) return null;
  if (latest.price_type) return latest.price_type;
  return latest.limited_price_end_date ? 'limited' : 'markdown';
}

function applyRemarkdown(priceType, previousPriceType, log = () => {}) {
  if (priceType !== 'limited') return priceType;
  if (previousPriceType !== 'markdown' && previousPriceType !== 'remarkdown') return priceType;
  log(`price type refined to 'remarkdown' (previous observation was '${previousPriceType}')`);
  return 'remarkdown';
}

// Records one observation per product on *every* scrape (not only when the
// price changes): the dashboard reads only the latest row per product_id to
// decide which section/category it currently belongs to, so a product that
// is still discounted-but-unchanged must keep producing a fresh 'markdown'/
// 'limited' row, or it would silently vanish from the dashboard after its
// first price drop. Price history for the sparkline chart is a side benefit
// of the same rows. If a row for this product already exists from *today*,
// it is updated in place rather than inserted again (see
// isSameJstCalendarDay) so repeated runs on the same day don't create
// multiple points on the same day.
//
// `productRunState` is shared across the *entire* run (every source), not
// just this one. discoverProductUrls dedupes by exact URL, but listing pages
// commonly link the same base product once per color/size variant
// (?colorDisplayCode=... etc.), and productIdFromUrl collapses all of those
// down to one product_id. Different variants of the same product_id can
// genuinely carry different real prices — most commonly because the same
// product is cross-listed on both the "sale" and "limited-time-price"
// sources at once, each showing its own price for that context. Recording
// whichever occurrence happened to be discovered/processed first made the
// price history flip-flop between the two depending on iteration order,
// which looked like spurious 'price_up' swings on the dashboard. Instead,
// every occurrence is rendered, and only the lowest price seen this run is
// kept. An equal-priced occurrence still supersedes the stored one when it
// comes from a 'limited' source and the stored one did not, because at equal
// price the listing the product was found on is the only thing that differs
// and 期間限定価格一覧 is the more specific statement (see below). isNewProduct/previousPrice for a superseding (lower-
// price) occurrence reuse what the *first* occurrence this run already
// determined from the pre-run DB state, rather than re-querying (which would
// now see that first occurrence's own just-written row and wrongly treat the
// product as not-new / already-tracked).
// 一覧APIの items[].genderName → price_events.gender。読めない表記は null
// (呼び出し側で一覧の区分にフォールバックする)。
function genderFromLabel(label) {
  const t = String(label ?? '').trim().toUpperCase();
  if (!t) return null;
  if (t === 'MEN' || t === 'メンズ') return 'men';
  if (t === 'WOMEN' || t === 'ウィメンズ' || t === 'レディース') return 'women';
  if (t === 'KIDS' || t === 'キッズ' || t.startsWith('BOYS') || t.startsWith('GIRLS')) return 'kids';
  if (t === 'BABY' || t === 'ベビー') return 'baby';
  if (t.includes('男女') || t.includes('ユニセックス') || t === 'UNISEX') return 'unisex';
  return null;
}

function resolveItemGender(genderName, sizeGender) {
  const g = genderFromLabel(genderName);
  if (g !== 'unisex') return g;
  const bySize = genderFromLabel(sizeGender);
  return bySize === 'men' || bySize === 'women' ? bySize : 'unisex';
}

// 同じ商品がメンズとレディースの両方の一覧に載っていたら 'unisex'(男女兼用)。
// 以前は先に巡回したレディースだけが記録され、メンズ表記の商品がメンズの
// 一覧から消えていた。キッズ・ベビーより大人の区分を優先する。
const ADULT_GENDERS = new Set(['men', 'women', 'unisex']);
function mergeGender(current, incoming) {
  if (!current) return incoming ?? null;
  if (!incoming || current === incoming) return current;
  if (current === 'unisex' || incoming === 'unisex') return 'unisex';
  if ((current === 'men' && incoming === 'women') || (current === 'women' && incoming === 'men')) return 'unisex';
  if (ADULT_GENDERS.has(current)) return current;
  if (ADULT_GENDERS.has(incoming)) return incoming;
  return current;
}

// gender の check 制約に 'unisex' が無いDB(マイグレーション 0008 未適用)でも
// 巡回全体を止めないよう、制約違反のときだけ一覧側の区分で書き直す。
function isGenderCheckViolation(error) {
  return error && error.code === '23514' && String(error.message ?? '').includes('gender');
}

// --- カテゴリ(公式の分類から決める。official-category.mjs) ---
//
// 1. 一覧の絞り込みタグ: 巡回の最初に、ブランド・区分ごとに「カテゴリ」「ラインナップ」の
//    各値で一覧を引き、商品コード → タグの対応を作る(全部で百数十リクエスト)。
// 2. タグで決まらない商品(新生児のボディスーツなど)は、
//    - すでに記録がある商品なら、前回の記録の分類を使う(初回にパンくずで決めたもの)。
//    - 初めて記録する商品なら、商品詳細のパンくずで決める。
// 3. どちらも無いときだけ、商品名のキーワード(categorize.mjs)。
// 毎回すべての商品の詳細を引くと巡回が30分の上限に近づくので、パンくずは初回だけにしている。
// 既存の商品をまとめて付け直すときは DEBUG_URL=category-backfill を使う。
let officialCategoryIndex = new Map();
const breadcrumbCategoryCache = new Map();
const categorySourceCounts = { tags: 0, stored: 0, breadcrumb: 0, keyword: 0 };
const keywordCategoryProducts = [];

async function buildOfficialCategoryIndex(sources) {
  const index = new Map();
  const brands = [...new Set(sources.map((s) => s.brand))];
  let requests = 0;
  for (const brand of brands) {
    const url = `${brandOrigin(brand)}/jp/api/commerce/v5/ja/products/search?httpFailure=true`;
    const referer = listingPageUrl(brand);
    const genderIds = [...new Set(sources.filter((s) => s.brand === brand).flatMap((s) => s.api?.genderIds ?? []))];
    const wanted = tagValuesToFetch(brand);
    for (const genderId of genderIds) {
      // 区分ごとに集めて、全部のリクエストが通ったときだけ表に足す。途中で失敗した区分を
      // 混ぜると、トップスのタグだけ付いてシャツのラインナップが欠けた商品がトップスになる。
      const local = new Map();
      try {
        const head = await postJson(url, { genderIds: [genderId], offset: 0, limit: 1 }, referer);
        requests += 1;
        const groups = head?.result?.aggregations?.tags ?? [];
        const present = (groupName) =>
          new Set((groups.find((g) => g?.groupName === groupName)?.values ?? []).map((v) => v?.name));
        const targets = [
          ...wanted.category.filter((v) => present('category').has(v)).map((v) => ['category', v]),
          ...wanted.lineup.filter((v) => present('lineup').has(v)).map((v) => ['lineup', v]),
        ];
        for (const [group, value] of targets) {
          for (let offset = 0; offset < 5000; offset += 100) {
            const body = await postJson(url, { genderIds: [genderId], tags: { [group]: [value] }, offset, limit: 100 }, referer);
            requests += 1;
            const items = body?.result?.items ?? [];
            for (const item of items) {
              if (!item?.productId) continue;
              const key = `${brand}:${item.productId}`;
              const entry = local.get(key) ?? { categories: new Set(), lineups: new Set() };
              (group === 'category' ? entry.categories : entry.lineups).add(value);
              local.set(key, entry);
            }
            const total = body?.result?.pagination?.total ?? 0;
            await sleep(REQUEST_DELAY_MS);
            if (items.length === 0 || offset + 100 >= total) break;
          }
        }
        for (const [key, entry] of local) {
          const merged = index.get(key) ?? { categories: new Set(), lineups: new Set() };
          for (const c of entry.categories) merged.categories.add(c);
          for (const l of entry.lineups) merged.lineups.add(l);
          index.set(key, merged);
        }
      } catch (err) {
        console.log(`::warning title=official-category::${brand} 区分${genderId} の公式タグの取得に失敗(この区分はパンくず・前回の分類で決める): ${err?.message ?? err}`);
      }
    }
  }
  console.log(`::notice title=official-category::公式の絞り込みタグ ${index.size}商品ぶん(${requests}リクエスト)`);
  return index;
}

function categoryFromOfficialTags(brand, productId) {
  const ref = productCodeOf(productId);
  if (!ref) return null;
  return categoryFromTags(brand, officialCategoryIndex.get(`${brand}:${ref.code}`));
}

// 商品詳細のパンくずから。取れなかったときは null(呼び出し側が次の手段に進む)。
async function fetchBreadcrumbCategory(brand, productId, name) {
  const ref = productCodeOf(productId);
  if (!ref) return { category: null, crumbs: '' };
  const key = `${brand}:${ref.code}:${ref.priceGroup}`;
  if (breadcrumbCategoryCache.has(key)) return breadcrumbCategoryCache.get(key);
  let result = { category: null, crumbs: '' };
  try {
    const url = `${brandOrigin(brand)}/jp/api/commerce/v5/ja/products/${ref.code}/price-groups/${ref.priceGroup}/details?includeModelSize=false&httpFailure=true`;
    const body = await getJson(url, productPageUrl(brand, ref.code, ref.priceGroup));
    const crumbs = body?.result?.breadcrumbs ?? null;
    result = { category: categoryFromBreadcrumbs(brand, crumbs, name), crumbs: describeBreadcrumbs(crumbs) };
  } catch (err) {
    console.log(`[category] ${productId}: 商品詳細を取れなかった: ${err?.message ?? err}`);
  }
  breadcrumbCategoryCache.set(key, result);
  await sleep(REQUEST_DELAY_MS);
  return result;
}

// もう使わない分類。前回の記録にこれが残っていても採らず、決め直す(Issue #133)。
const RETIRED_CATEGORIES = new Set(['アウター・パンツ']);

async function resolveCategory({ brand, productId, name, storedCategory: rawStored, alreadyResolved }) {
  const storedCategory = RETIRED_CATEGORIES.has(rawStored) ? null : rawStored;
  if (alreadyResolved && storedCategory) return storedCategory;
  const fromTags = categoryFromOfficialTags(brand, productId);
  if (fromTags) {
    categorySourceCounts.tags += 1;
    return fromTags;
  }
  if (storedCategory) {
    categorySourceCounts.stored += 1;
    return storedCategory;
  }
  const { category: fromCrumbs } = await fetchBreadcrumbCategory(brand, productId, name);
  if (fromCrumbs) {
    categorySourceCounts.breadcrumb += 1;
    return fromCrumbs;
  }
  categorySourceCounts.keyword += 1;
  const fallback = categorizeProduct(brand, name);
  keywordCategoryProducts.push(`${productId} ${name} → ${fallback}`);
  return fallback;
}

function logCategorySources() {
  const c = categorySourceCounts;
  console.log(
    `::notice title=category-sources::カテゴリの決め方 — 公式タグ ${c.tags}件、前回の記録 ${c.stored}件、パンくず ${c.breadcrumb}件、商品名のキーワード ${c.keyword}件`
  );
  if (keywordCategoryProducts.length > 0) {
    console.log('::group::公式の分類が無く、商品名で決めた商品');
    for (const line of keywordCategoryProducts) console.log(`  ${line}`);
    console.log('::endgroup::');
  }
}

// 記録済みの全商品のカテゴリを、公式の分類で付け直す(DEBUG_URL=category-backfill)。
// 公式タグ → パンくずの順で決め、どちらも無い商品はいまの分類のまま触らない。
// ただし、もう使わない分類(GUの「アウター・パンツ」)の商品は商品名で決め直す。
// -dry を付けると数えるだけで書き込まない。
const CATEGORY_BACKFILL_TOKEN = 'category-backfill';

async function fetchLatestCategoryPerProduct() {
  const latest = new Map();
  for (let from = 0; from < 1_000_000; from += 1000) {
    const { data, error } = await supabase
      .from('price_events')
      .select('id, product_id, product_name, brand, category')
      .order('id', { ascending: true })
      .range(from, from + 999);
    if (error) throw error;
    for (const r of data) latest.set(r.product_id, r);
    if (data.length < 1000) break;
  }
  return latest;
}

async function backfillOfficialCategories(sources, { dryRun = false } = {}) {
  officialCategoryIndex = await buildOfficialCategoryIndex(sources);
  const latest = await fetchLatestCategoryPerProduct();
  const counts = { tags: 0, breadcrumb: 0, keyword: 0, none: 0, unchanged: 0, moved: 0, rowsUpdated: 0, failed: 0 };
  const transitions = new Map();
  const examples = [];
  const noOfficial = [];
  for (const row of latest.values()) {
    let next = categoryFromOfficialTags(row.brand, row.product_id);
    let how = 'tags';
    let crumbs = '';
    if (!next) {
      ({ category: next, crumbs } = await fetchBreadcrumbCategory(row.brand, row.product_id, row.product_name));
      how = 'breadcrumb';
    }
    if (!next && RETIRED_CATEGORIES.has(row.category)) {
      // 公式の分類が無くても、もう使わない分類のままにはしない。商品名で決める。
      next = categorizeProduct(row.brand, row.product_name);
      how = 'keyword';
    }
    if (!next) {
      counts.none += 1;
      noOfficial.push(`${row.product_id} ${row.product_name} (${row.category})`);
      continue;
    }
    counts[how] += 1;
    if (next === row.category) {
      counts.unchanged += 1;
      continue;
    }
    counts.moved += 1;
    const t = `${row.brand} ${row.category} → ${next}`;
    transitions.set(t, (transitions.get(t) ?? 0) + 1);
    if (examples.length < 200) examples.push(`${row.product_id} ${row.product_name}: ${row.category} → ${next}${crumbs ? ` [${crumbs}]` : ''}`);
    if (dryRun) continue;
    const { data, error } = await supabase
      .from('price_events')
      .update({ category: next })
      // 分類が空(null)の古い行も直すため、今の値では絞らずに商品の全行を書く。
      .eq('product_id', row.product_id)
      .select('id');
    if (error) {
      counts.failed += 1;
      console.log(`[category-backfill] ${row.product_id}: ${error.message}`);
    } else {
      counts.rowsUpdated += data?.length ?? 0;
    }
  }
  console.log('::group::分類が変わる組み合わせ');
  for (const [t, n] of [...transitions].sort((a, b) => b[1] - a[1])) console.log(`  ${t}: ${n}商品`);
  console.log('::endgroup::');
  console.log('::group::変わる商品(最大200件)');
  for (const line of examples) console.log(`  ${line}`);
  console.log('::endgroup::');
  console.log('::group::公式の分類が取れなかった商品(いまの分類のまま)');
  for (const line of noOfficial) console.log(`  ${line}`);
  console.log('::endgroup::');
  console.log(
    `::notice title=category-backfill::全${latest.size}商品 — 公式タグ ${counts.tags}、パンくず ${counts.breadcrumb}、商品名 ${counts.keyword}、取れず ${counts.none}。` +
      `分類が変わる ${counts.moved}商品(変わらない ${counts.unchanged})` +
      (dryRun ? '、書き込みなし' : `、更新した行 ${counts.rowsUpdated}、失敗 ${counts.failed}`)
  );
}

// migration 0012 が適用済みかどうか。未適用なら最初の書き込みで分かるので、そこで外す。
let scopeColumnsAvailable = true;
// migration 0013(image_url)が適用済みかどうか。考え方は scope と同じ。
let imageColumnAvailable = true;
function isMissingImageColumn(error) {
  if (!error) return false;
  const text = `${error.code ?? ''} ${error.message ?? ''}`;
  return /image_url/.test(text) && /(PGRST204|42703|column)/.test(text);
}
function isMissingScopeColumn(error) {
  if (!error) return false;
  const text = `${error.code ?? ''} ${error.message ?? ''}`;
  return /scope_(kind|detail)/.test(text) && /(PGRST204|42703|column)/.test(text);
}

async function recordExtractedProduct(extracted, source, productRunState) {
  const url = extracted.url;
  const productId = productIdFromUrl(url, source.brand);


  const existing = productRunState.get(productId);
  if (existing) {
    const isCheaper = extracted.price < existing.price;
    // A tie between a 'sale' occurrence and a 'limited' one is not arbitrary,
    // even though the price is identical. The same product is routinely
    // listed on both 値下げ一覧 and 期間限定価格一覧, and both listings link the
    // same product page, so both occurrences now extract the same price —
    // which means "keep the lowest, first one wins ties" was really "whichever
    // source happens to come first in sources.json wins", and sale sources are
    // listed first. The stored row's event_type is what the dashboard
    // sections on, so every such product landed under 値下げ and none of them
    // under 期間限定. Let a 'limited' occurrence supersede an equal-priced
    // non-limited one so the more specific listing decides the section. The
    // reverse never applies, so this cannot oscillate.
    const upgradesToLimited =
      extracted.price === existing.price && source.listingType === 'limited' && existing.listingType !== 'limited';
    if (!isCheaper && !upgradesToLimited) {
      // 価格では負けても、どの区分の一覧に載っていたかは記録に足す。
      const merged = existing.labeledGender ? existing.gender : mergeGender(existing.gender, source.gender ?? null);
      if (merged !== existing.gender && existing.rowId) {
        const { error } = await supabase.from('price_events').update({ gender: merged }).eq('id', existing.rowId);
        if (!error) existing.gender = merged;
        else if (!isGenderCheckViolation(error)) throw error;
      }
      return { productId, skipped: true };
    }
  }

  const nowIso = new Date().toISOString();

  let isNewProduct;
  let previousPrice;
  let previousCurrency;
  let previousPriceType;
  let existingRowId;
  let storedCategory = null;
  let siblingFamilies = null;
  if (existing) {
    ({ isNewProduct, previousPrice, previousCurrency, previousPriceType, siblingFamilies } = existing);
    existingRowId = existing.rowId;
    storedCategory = existing.category ?? null;
  } else {
    const latest = await fetchLatestRecordedPrice(productId);
    storedCategory = latest?.category ?? null;
    existingRowId = latest && isSameJstCalendarDay(latest.scraped_at, nowIso) ? latest.id : null;
    // 今日すでに記録がある(同じ日の2回目の巡回)なら、比較の相手はその行ではなく
    // 前日以前の最新行。今日の行と比べると「初値下げ」「値下げ」が「変動なし」に
    // 上書きされて消えていた。
    const baseline = existingRowId ? await fetchLatestRecordedPriceBefore(productId, latest.scraped_at) : latest;
    isNewProduct = !baseline;
    if (isNewProduct) {
      // 読めなかったときは従来どおり(グループ単位)で判定し、巡回は止めない。
      siblingFamilies = await fetchSiblingFamiliesBefore(productId, nowIso).catch((e) => {
        console.log(`[${source.id}] [${productId}] 別グループの記録を読めませんでした: ${e?.message ?? e}`);
        return null;
      });
    }
    previousPrice = baseline?.price ?? null;
    previousCurrency = baseline?.currency ?? null;
    previousPriceType = previousPriceTypeOf(baseline);
  }

  // Read off the page, then refined against this product's own history.
  const priceType = applyRemarkdown(extracted.priceType, previousPriceType, (msg) =>
    console.log(`[${source.id}] [${productId}] ${msg}`)
  );

  const category = await resolveCategory({
    brand: source.brand,
    productId,
    name: extracted.name,
    storedCategory,
    // 同じ回のうちに一度決めたものは、そのまま使う。
    alreadyResolved: Boolean(existing),
  });
  const eventType = classifyEventType({
    isNewProduct,
    previousPrice,
    currentPrice: extracted.price,
    listingType: source.listingType,
    siblingFamilies,
  });

  const row = {
    product_id: productId,
    product_name: extracted.name,
    brand: source.brand,
    // 商品自身の表記があればそれ。無ければ見つかった一覧の区分を合流させる。
    gender: extracted.gender ?? mergeGender(existing?.gender ?? null, source.gender ?? null),
    category,
    event_type: eventType,
    url,
    price: extracted.price,
    list_price: extracted.listPrice ?? null,
    currency: extracted.currency,
    price_type: priceType ?? null,
    stock_status: extracted.stockStatus ?? null,
    in_stock_size_count: extracted.inStockSizeCount ?? null,
    limited_price_end_date: extracted.limitedPriceEndDate ?? null,
    scraped_at: nowIso,
  };
  // 対象範囲の列(migration 0012)がまだDBに無い間も、価格の記録そのものは止めない。
  if (scopeColumnsAvailable) {
    row.scope_kind = extracted.scopeKind ?? null;
    row.scope_detail = extracted.scopeDetail ?? null;
  }
  // 写真が取れなかった日は列に触れない(前の行の写真を画面側で使い続けられるように、
  // 同じ日の2回目の巡回で取れた写真を null で消さない)。
  if (imageColumnAvailable && extracted.imageUrl) {
    row.image_url = extracted.imageUrl;
  }

  const writeRow = async (r) => {
    if (existingRowId) {
      const { error } = await supabase.from('price_events').update(r).eq('id', existingRowId);
      return { error, id: existingRowId };
    }
    const { data, error } = await supabase.from('price_events').insert(r).select('id').single();
    return { error, id: data?.id };
  };
  let written = await writeRow(row);
  if (isMissingImageColumn(written.error)) {
    imageColumnAvailable = false;
    console.log('::warning title=image-column::price_events に image_url 列がまだ無い(migration 0013 未適用)。写真なしで記録を続ける');
    delete row.image_url;
    written = await writeRow(row);
  }
  if (isMissingScopeColumn(written.error)) {
    scopeColumnsAvailable = false;
    console.log('::warning title=scope-columns::price_events に scope_kind / scope_detail 列がまだ無い(migration 0012 未適用)。範囲なしで記録を続ける');
    delete row.scope_kind;
    delete row.scope_detail;
    written = await writeRow(row);
  }
  if (isMissingImageColumn(written.error)) {
    imageColumnAvailable = false;
    delete row.image_url;
    written = await writeRow(row);
  }
  if (isGenderCheckViolation(written.error) && row.gender === 'unisex') {
    row.gender = source.gender ?? null;
    written = await writeRow(row);
  }
  if (written.error) throw written.error;
  const rowId = written.id;

  // Only recorded as done-this-run on success, so if this attempt failed a
  // later occurrence of the same product still gets a chance.
  productRunState.set(productId, {
    price: extracted.price,
    currency: extracted.currency,
    listingType: source.listingType,
    gender: row.gender,
    labeledGender: Boolean(extracted.gender),
    rowId,
    category,
    isNewProduct,
    siblingFamilies,
    previousPrice,
    previousCurrency,
    // The *pre-run* type, deliberately — not the one just written — so a
    // later occurrence of the same product this run compares against the same
    // baseline the first one did (see the note above processProductUrl).
    previousPriceType,
  });

  const priceChanged = isNewProduct || previousPrice !== extracted.price || previousCurrency !== extracted.currency;
  return { productId, eventType, priceChanged, price: extracted.price, currency: extracted.currency };
}

async function processSource(source, productRunState) {
  const { items, total } = await discoverProductsViaApi(source);
  console.log(
    `[${source.id}] discovered ${items.length} product(s)` + (total != null ? ` of ${total} the API reports` : '')
  );
  if (items.length === 0) {
    const msg = `[${source.id}] このソースからは1件も発見できませんでした (config/sources.json の api を確認)`;
    if (source.allowEmpty) console.log(`${msg} — allowEmpty のため正常扱い`);
    else console.error(`!! ${msg}`);
  } else if (total != null && items.length < total) {
    console.log(`[${source.id}] capped at ${items.length} of ${total} (maxProducts)`);
  }

  let recorded = 0;
  let priceChanged = 0;
  let failed = 0;
  let skipped = 0;
  let notDiscounted = 0;
  const byEventType = { first_markdown: 0, first_limited: 0, markdown: 0, limited: 0, price_up: 0 };

  // 取得は並行、記録は直列。同じ商品が複数ソースに出たときの重複判定と、
  // 前回行との比較が順序に依存するため。
  for (let start = 0; start < items.length; start += L2S_CONCURRENCY * 4) {
    const chunk = items.slice(start, start + L2S_CONCURRENCY * 4);
    const fetched = await mapWithConcurrency(chunk, L2S_CONCURRENCY, (item) => extractViaApi(source, item));

    for (const [i, outcome] of fetched.entries()) {
      const item = chunk[i];
      const label = `${item?.productId}/${item?.priceGroup}`;
      if (!outcome.ok) {
        failed++;
        console.error(`[${source.id}] failed for ${label}: ${outcome.error.message}`);
        continue;
      }
      if (!outcome.value) {
        failed++;
        console.error(`[${source.id}] failed for ${label}: no usable price in the l2s response`);
        continue;
      }
      // 一覧には値下げ・期間限定で出ているが、商品ページはもう定価(一覧の切り替えが遅れている)。記録しない。
      if (isUndiscountedOnPage(outcome.value)) {
        notDiscounted++;
        console.log(`[${source.id}] [${label}] 一覧には出ているが商品ページは定価 ¥${outcome.value.price}(値引きの印なし) — 記録しない`);
        continue;
      }
      try {
        const result = await recordExtractedProduct(outcome.value, source, productRunState);
        if (result.skipped) {
          skipped++;
        } else {
          recorded++;
          byEventType[result.eventType] = (byEventType[result.eventType] ?? 0) + 1;
          if (result.priceChanged) {
            priceChanged++;
            console.log(`[${source.id}] [${result.productId}] ${result.eventType}: ${result.price} ${result.currency}`);
          }
        }
      } catch (err) {
        failed++;
        console.error(`[${source.id}] failed to record ${label}: ${err.message}`);
      }
    }
    await sleep(REQUEST_DELAY_MS);
  }

  if (failed > 0) {
    // ログを開かなくても気づけるよう、実行の概要に注釈として残す。
    console.log(`::warning title=scrape-failed::[${source.id}] ${failed}件の商品を記録できませんでした(次回の巡回まで検出が遅れます)`);
  }

  console.log(
    `[${source.id}] recorded ${recorded}/${items.length} ` +
      `(first_markdown=${byEventType.first_markdown}, first_limited=${byEventType.first_limited}, ` +
      `markdown=${byEventType.markdown}, limited=${byEventType.limited}, price_up=${byEventType.price_up}), ` +
      `${priceChanged} price change(s), ${skipped} skipped (equal-or-higher price than an earlier occurrence this run), ${failed} failed` + (notDiscounted ? `, ${notDiscounted} not discounted on the product page (listing lag)` : "")
  );

  return { discovered: items.length, recorded, priceChanged, skipped, failed };
}

// --- 値下げ前の通常価格の記録 ---
//
// UNIQLO は値下げした日から、サイトの定価欄もAPIも値下げ後の価格に書き換えてしまい、
// 元の価格をどこにも出さない。「初値下げ」の商品の元の価格を知る方法は、値下げされる
// 前に価格を記録しておくことだけ。そこで毎朝、全商品の一覧(価格つき)を引き、今日の
// 値下げ・期間限定の一覧に載っていない商品の価格を regular_prices に残す。値下げ中の
// 商品は上書きしないので、値下げ前の最後の通常価格がそのまま残る。
// 一覧は価格を含むので、商品ごとの問い合わせは要らない(全体で数十回の通信)。
async function fetchKnownRegularPrices() {
  const known = new Map();
  for (let from = 0; from < 100000; from += 1000) {
    const { data, error } = await supabase
      .from('regular_prices')
      .select('product_id, regular_price')
      .order('product_id', { ascending: true })
      .range(from, from + 999);
    if (error) throw error;
    for (const r of data) known.set(r.product_id, r.regular_price);
    if (data.length < 1000) break;
  }
  return known;
}

// コラボ・特別ライン(UNIQLO : C / UNIQLO U / JW ANDERSON / UTのコラボ など)に属する
// 商品を product_lines に記録する。ライン名は商品の一覧APIの返答に入っておらず、
// 「特別コレクション」「UT」のタグで絞り込んだ一覧からだけ分かる。そこで、まず全商品の
// 一覧の aggregations.tags でラインの種類を取り、ラインごとに絞り込んで商品コードを集める。
// ラインの特集から商品が消えても行は消さない(終了後・復刻待ちでもバッジを残すため)。
async function recordProductLines(sources, { dryRun = false } = {}) {
  const brands = [...new Set(sources.map((s) => s.brand))];
  const nowIso = new Date().toISOString();
  let lines = 0;
  let written = 0;

  for (const brand of brands) {
    const brandSources = sources.filter((s) => s.brand === brand);
    const genderIds = [...new Set(brandSources.flatMap((s) => s.api?.genderIds ?? []))];
    const url = `${brandOrigin(brand)}/jp/api/commerce/v5/ja/products/search?httpFailure=true`;
    const referer = listingPageUrl(brand);
    try {
      // ライン(タグ)の一覧は、性別を指定した問い合わせでないと返ってこない。性別ごとに
      // 引いて、ラインの種類を集める。メンズ・ウィメンズ・キッズでラインが違うため。
      const genders = genderIds.length > 0 ? genderIds.map((g) => ({ genderIds: [g] })) : [{}];
      const tagMap = new Map();
      for (const gender of genders) {
        const body = await postJson(url, { ...gender, flagCodes: [], offset: 0, limit: 1 }, referer);
        const groups = (body?.result?.aggregations?.tags ?? []).map((g) => g.groupName).join(', ');
        console.log(`[lines] ${brand} ${JSON.stringify(gender)}: タグのグループ: ${groups}`);
        for (const tag of lineTagsFrom(body?.result?.aggregations?.tags)) tagMap.set(`${tag.group}:${tag.value}`, tag);
      }
      const tags = [...tagMap.values()];
      console.log(`[lines] ${brand}: ライン ${tags.length}種`);
      for (const tag of tags) {
        const seen = new Map();
        for (const gender of genders) {
          const { items } = await discoverProductsViaApi({
            brand,
            api: { ...gender, flagCodes: [], tags: { [tag.group]: [tag.value] } },
            maxProducts: 3000,
            pageSize: 100,
          });
          for (const row of productLineRows({ brand, items, tag, nowIso })) seen.set(row.product_id, row);
        }
        const rows = [...seen.values()];
        console.log(`[lines] ${brand} ${tag.group}:${tag.value} (${tag.label}): ${rows.length}件 例: ${rows.slice(0, 3).map((r) => r.product_id).join(', ')}`);
        for (let i = 0; !dryRun && i < rows.length; i += 500) {
          const { error } = await supabase.from('product_lines').upsert(rows.slice(i, i + 500), { onConflict: 'product_id,line_key', ignoreDuplicates: true });
          if (error) throw error;
        }
        lines += 1;
        written += rows.length;
        await sleep(REQUEST_DELAY_MS);
      }
    } catch (err) {
      console.log(`::warning title=product-lines::${brand} のライン記録に失敗: ${err?.message ?? err}`);
    }
  }
  console.log(`::notice title=product-lines::ライン ${lines}種、商品 ${written}件を確認`);
}

// 公式の「特別コレクション」タグに載っていないコラボ商品を、商品詳細から見分けて
// product_lines に足す(product-lines.mjs の linesFromDetail)。タグは特集に並んでいる
// 間しか付かないため、過去シーズンのコラボ(例: JW ANDERSON のジップアップブルゾン
// E484249)が漏れていた。
// 毎日の巡回では「今日初めて記録した商品」だけを見る(詳細の取得を増やしすぎない)。
// 既存の商品をまとめて見るときは DEBUG_URL=lines-backfill で全件を見る。
const LINES_BACKFILL_TOKEN = 'lines-backfill';

async function fetchProductLineIds() {
  const ids = new Set();
  for (let from = 0; from < 100000; from += 1000) {
    const { data, error } = await supabase
      .from('product_lines')
      .select('product_id')
      .order('product_id', { ascending: true })
      .range(from, from + 999);
    if (error) throw error;
    for (const r of data) ids.add(r.product_id);
    if (data.length < 1000) break;
  }
  return ids;
}

async function fetchAllEventProductIds() {
  const ids = new Set();
  for (let from = 0; from < 500000; from += 1000) {
    const { data, error } = await supabase
      .from('price_events')
      .select('product_id')
      .order('id', { ascending: true })
      .range(from, from + 999);
    if (error) throw error;
    for (const r of data) ids.add(r.product_id);
    if (data.length < 1000) break;
  }
  return ids;
}

async function recordLinesFromDetails(productIds, { dryRun = false } = {}) {
  const known = await fetchProductLineIds();
  const groups = groupProductIdsByCode([...productIds].filter((id) => !known.has(id)));
  const nowIso = new Date().toISOString();
  let checked = 0;
  let failed = 0;
  const found = [];
  for (const g of groups) {
    const url = `${brandOrigin(g.brand)}/jp/api/commerce/v5/ja/products/${g.code}/price-groups/${g.priceGroup}/details?includeModelSize=false&httpFailure=true`;
    try {
      const body = await getJson(url, productPageUrl(g.brand, g.code, g.priceGroup));
      checked += 1;
      const lines = linesFromDetail(body?.result);
      if (lines.length === 0) continue;
      const rows = g.productIds.flatMap((productId) =>
        lines.map((l) => ({ product_id: productId, brand: g.brand, line_key: l.key, line_label: l.label, recorded_at: nowIso }))
      );
      found.push(`${g.code} ${body?.result?.name ?? ''}: ${lines.map((l) => l.label).join(', ')}`);
      if (!dryRun) {
        const { error } = await supabase.from('product_lines').upsert(rows, { onConflict: 'product_id,line_key', ignoreDuplicates: true });
        if (error) throw error;
      }
    } catch (err) {
      failed += 1;
      console.log(`[lines-detail] ${g.code}: ${err?.message ?? err}`);
    }
    await sleep(REQUEST_DELAY_MS);
  }
  console.log(`::group::lines-detail 見つかった商品 ${found.length}件`);
  for (const line of found) console.log(`  ${line}`);
  console.log('::endgroup::');
  console.log(`::notice title=product-lines-detail::詳細を確認 ${checked}商品(失敗 ${failed})、タグに無いコラボ ${found.length}商品を${dryRun ? '検出(書き込みなし)' : '記録'}`);
}

// 商品の公式の属性(素材・形・特徴・色)を product_attributes に記録する(product-attributes.mjs)。
// 検索で、名前に入っていない素材・形・混率でも当たるようにするため(Issue #101)。
// 一度取れば変わりにくいので、まだ記録の無い商品だけ詳細を引く。1回の巡回で引く数と
// 時間には上限を置き、残りは翌日以降に回す(巡回の制限時間を食いつぶさないため)。
// 既存の商品をまとめて埋めるときは DEBUG_URL=attributes-backfill(複数回に分けて実行してよい)。
const ATTRIBUTES_BACKFILL_TOKEN = 'attributes-backfill';

// 属性の読み取り方(product-attributes.mjs)を変えたら、この日時を変更した時刻に進める。
// これより前に記録した行は「未取得」とみなし、巡回・attributes-backfill が引き直して上書きする
// (古い読み取り方の検索語が残り続けないようにするため)。
const ATTRIBUTES_VALID_SINCE = '2026-12-03T00:45:00Z';

async function fetchAttributeIds() {
  const ids = new Set();
  for (let from = 0; from < 100000; from += 1000) {
    const { data, error } = await supabase
      .from('product_attributes')
      .select('product_id')
      .gte('fetched_at', ATTRIBUTES_VALID_SINCE)
      .order('product_id', { ascending: true })
      .range(from, from + 999);
    if (error) throw error;
    for (const r of data) ids.add(r.product_id);
    if (data.length < 1000) break;
  }
  return ids;
}

async function recordProductAttributes(productIds, { maxProducts = 400, maxMs = 8 * 60_000, dryRun = false } = {}) {
  const known = await fetchAttributeIds();
  const todo = [...new Set(productIds)].filter((id) => !known.has(id) && detailRefOf(id));
  const started = Date.now();
  let written = 0;
  let failed = 0;
  const samples = [];
  for (const productId of todo.slice(0, maxProducts)) {
    if (Date.now() - started > maxMs) break;
    const ref = detailRefOf(productId);
    try {
      const url = `${brandOrigin(ref.brand)}/jp/api/commerce/v5/ja/products/${ref.code}/price-groups/${ref.priceGroup}/details?includeModelSize=false&httpFailure=true`;
      const body = await getJson(url, productPageUrl(ref.brand, ref.code, ref.priceGroup));
      const attrs = attributesFromDetail(body?.result);
      if (!attrs) throw new Error('詳細が空');
      const row = { product_id: productId, brand: ref.brand, ...attrs, fetched_at: new Date().toISOString() };
      if (samples.length < 5) samples.push(`${productId} ${body?.result?.name ?? ''}: ${row.composition ?? '-'} / ${(row.search_text ?? '').slice(0, 120)}`);
      if (!dryRun) {
        const { error } = await supabase.from('product_attributes').upsert(row, { onConflict: 'product_id' });
        if (error) throw error;
      }
      written += 1;
    } catch (err) {
      failed += 1;
      if (failed <= 10) console.log(`[attributes] ${productId}: ${err?.message ?? err}`);
    }
    await sleep(REQUEST_DELAY_MS);
  }
  console.log('::group::attributes 例');
  for (const line of samples) console.log(`  ${line}`);
  console.log('::endgroup::');
  const left = todo.length - written - failed;
  console.log(
    `::notice title=product-attributes::属性を${dryRun ? '取得(書き込みなし)' : '記録'} ${written}商品(失敗 ${failed})、未取得の残り ${Math.max(left, 0)}商品`
  );
}

// 販売場所に制限がある商品(一部店舗・オンライン限定)を product_flags に記録する。
// 公式の商品データのフラグで絞り込んだ一覧から取る。確認できた商品の checked_at を毎回更新し、
// 画面は古い行(フラグが外れた商品)を無視する。
async function recordProductFlags(sources) {
  const brands = [...new Set(sources.map((s) => s.brand))];
  const nowIso = new Date().toISOString();
  for (const brand of brands) {
    const brandSources = sources.filter((s) => s.brand === brand);
    const genderIds = [...new Set(brandSources.flatMap((s) => s.api?.genderIds ?? []))];
    const genders = genderIds.length > 0 ? genderIds.map((g) => ({ genderIds: [g] })) : [{}];
    for (const flagKey of STORE_FLAGS) {
      try {
        const seen = new Map();
        for (const gender of genders) {
          const { items } = await discoverProductsViaApi({
            brand,
            api: { ...gender, flagCodes: [flagKey] },
            maxProducts: 3000,
            pageSize: 100,
          });
          for (const row of productFlagRows({ brand, items, flagKey, nowIso })) seen.set(row.product_id, row);
        }
        const rows = [...seen.values()];
        for (let i = 0; i < rows.length; i += 500) {
          const { error } = await supabase.from('product_flags').upsert(rows.slice(i, i + 500), { onConflict: 'product_id,flag_key' });
          if (error) throw error;
        }
        console.log(`[flags] ${brand} ${flagKey}: ${rows.length}件 例: ${rows.slice(0, 3).map((r) => r.product_id).join(', ')}`);
        await sleep(REQUEST_DELAY_MS);
      } catch (err) {
        console.log(`::warning title=product-flags::${brand} ${flagKey} の記録に失敗: ${err?.message ?? err}`);
      }
    }
  }
}

async function recordRegularPrices(sources, productRunState, emptySourceIds) {
  const known = await fetchKnownRegularPrices();
  // 値下げ・期間限定として最後に記録した価格。読めなければ空のまま(従来どおりの判定)。
  let lastSalePrice = new Map();
  try {
    lastSalePrice = lastPriceByProduct(
      await fetchAllRows('price_change_points', 'product_id, price, scraped_at, event_type', ['product_id', 'scraped_at'])
    );
  } catch (err) {
    console.log(`::warning title=regular-prices::最後の記録価格を読めませんでした: ${err?.message ?? err}`);
  }
  const discountedIds = new Set(productRunState.keys());
  const nowIso = new Date().toISOString();
  let seen = 0;
  let written = 0;

  for (const catalog of catalogSourcesFrom(sources)) {
    // その区分の値下げ一覧が空だった日は、どの商品が値下げ中か分からない。値下げ後の
    // 価格を通常価格として書いてしまわないよう、その区分は飛ばす。
    if (emptySourceIds.includes(catalog.saleSourceId)) {
      console.log(`[regular] ${catalog.id}: 値下げ一覧が空だったため飛ばす`);
      continue;
    }
    // 1つの区分が失敗しても、ほかの区分の記録は続ける。
    try {
      const { items, total } = await discoverProductsViaApi(catalog);
      if (total != null && items.length < total) {
        console.log(`[regular] ${catalog.id}: ${items.length}/${total}件で打ち切り(maxProducts)`);
      }
      seen += items.length;
      const rows = regularPriceRows({ brand: catalog.brand, items, discountedIds, known, nowIso, lastSalePrice });
      for (let i = 0; i < rows.length; i += 500) {
        const { error } = await supabase.from('regular_prices').upsert(rows.slice(i, i + 500), { onConflict: 'product_id' });
        if (error) throw error;
      }
      for (const r of rows) known.set(r.product_id, r.regular_price);
      written += rows.length;
      console.log(`[regular] ${catalog.id}: 全商品 ${items.length}件、通常価格を書いたのは ${rows.length}件`);
    } catch (err) {
      console.log(`::warning title=regular-prices::${catalog.id} の記録に失敗: ${err?.message ?? err}`);
    }
    await sleep(REQUEST_DELAY_MS);
  }
  console.log(`::notice title=regular-prices::全商品 ${seen}件を確認、通常価格を ${written}件記録(値下げ中 ${discountedIds.size}件は除外)`);
}

// --- Debug mode: render one or more products and dump what we saw ---

// Every key that could plausibly hold a JPY amount somewhere in a sniffed
// API payload. Deliberately much wider than the extractor's own accepted
// key list: the point of the debug dump is to reveal fields the extractor
// does NOT yet know about (a promo/member price sitting next to the base
// price, say), so it must not be filtered by the extractor's assumptions.
const DEBUG_PRICE_KEY_RE = /(price|amount|value|base|promo|discount|sale|list|original|member|app|limited)/i;

function collectPriceCandidates(obj, { path = '$', depth = 0, out = [], limit = 300 } = {}) {
  if (out.length >= limit || obj == null || depth > 12) return out;
  if (Array.isArray(obj)) {
    obj.forEach((value, i) => collectPriceCandidates(value, { path: `${path}[${i}]`, depth: depth + 1, out, limit }));
    return out;
  }
  if (typeof obj !== 'object') return out;
  for (const [key, value] of Object.entries(obj)) {
    if (out.length >= limit) break;
    const childPath = `${path}.${key}`;
    const numeric =
      typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
    if (DEBUG_PRICE_KEY_RE.test(key) && !Number.isNaN(numeric) && numeric > 0 && numeric < 1_000_000) {
      out.push({ path: childPath, value: numeric });
    } else if (value && typeof value === 'object') {
      collectPriceCandidates(value, { path: childPath, depth: depth + 1, out, limit });
    }
  }
  return out;
}

// Compact structural view of a JSON payload: which keys exist at each level,
// with one sample child expanded for maps keyed by opaque ids (the price map
// is keyed by SKU-level l2Id, so every entry has the same shape and dumping
// all of them says nothing extra). Used to work out how a price API actually
// nests its member/promo prices before writing an extractor against it.
function describeJsonShape(value, { path = '$', depth = 0, maxDepth = 5, out = [], limit = 80 } = {}) {
  if (out.length >= limit) return out;
  if (Array.isArray(value)) {
    out.push(`${path}: array(${value.length})`);
    if (value.length > 0 && depth < maxDepth) {
      describeJsonShape(value[0], { path: `${path}[0]`, depth: depth + 1, maxDepth, out, limit });
    }
    return out;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    out.push(`${path}: object{${keys.slice(0, 25).join(', ')}${keys.length > 25 ? `, …+${keys.length - 25}` : ''}}`);
    if (depth < maxDepth) {
      const sampleKeys = keys.length > 6 ? keys.slice(0, 1) : keys;
      for (const key of sampleKeys) {
        describeJsonShape(value[key], { path: `${path}.${key}`, depth: depth + 1, maxDepth, out, limit });
      }
    }
    return out;
  }
  out.push(`${path}: ${JSON.stringify(value)}`);
  return out;
}

// Pulls the human-visible "¥1,234" strings out of the rendered DOM along
// with the words around them, so the trace shows what a shopper actually
// sees on the page ("期間限定価格 ¥2,990" / "通常価格 ¥3,990") right next to
// what the extractor picked. Without this, deciding whether an extracted
// number is the right one means trusting the artifact HTML by eye.
function extractPriceTextSnippets(html, limit = 15) {
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&yen;/gi, '¥')
    .replace(/\s+/g, ' ');
  const snippets = [];
  const seen = new Set();
  const re = /[¥￥]\s?[\d,]{3,9}/g;
  let match;
  while ((match = re.exec(text)) && snippets.length < limit) {
    const start = Math.max(0, match.index - 40);
    const snippet = text.slice(start, match.index + match[0].length + 20).trim();
    if (seen.has(snippet)) continue;
    seen.add(snippet);
    snippets.push(snippet);
  }
  return snippets;
}

// Condensed structural view of one JSON-LD Product/ProductGroup: enough to
// see how many offers/variants there are and every price they carry,
// without printing a hasVariant array with hundreds of entries into the
// CI log.
function summarizeJsonLdProduct(product, index, trace) {
  trace(`  jsonld[#${index}] @type=${JSON.stringify(product['@type'])} name=${JSON.stringify(product.name ?? null)}`);
  const offers = product.offers ? (Array.isArray(product.offers) ? product.offers : [product.offers]) : [];
  trace(`    .offers: ${offers.length} entry/entries`);
  offers.slice(0, 10).forEach((offer, i) => {
    trace(`      offers[${i}] = ${JSON.stringify(offer)}`);
  });
  if (offers.length > 10) trace(`      ... ${offers.length - 10} more offer(s) not printed`);

  const variants = Array.isArray(product.hasVariant) ? product.hasVariant : [];
  trace(`    .hasVariant: ${variants.length} entry/entries`);
  variants.slice(0, 5).forEach((variant, v) => {
    const variantOffers = variant?.offers
      ? Array.isArray(variant.offers)
        ? variant.offers
        : [variant.offers]
      : [];
    trace(
      `      hasVariant[${v}] name=${JSON.stringify(variant?.name ?? null)} sku=${JSON.stringify(variant?.sku ?? null)} ` +
        `offers=${JSON.stringify(variantOffers)}`
    );
  });
  if (variants.length > 5) trace(`      ... ${variants.length - 5} more variant(s) not printed`);
}

async function debugSingleProduct(browser, url, outDir, { via = 'direct' } = {}) {
  await mkdir(outDir, { recursive: true });

  const log = (msg) => console.log(`[debug] ${msg}`);

  const productCode = (url.match(/\/products\/([A-Za-z0-9-]+)/) || [])[1];
  const context = await browser.newContext({ userAgent: USER_AGENT, locale: 'ja-JP' });
  const page = await context.newPage();
  const candidateJsonResponses = [];

  log(`navigating to ${url} (discovered via ${via})`);

  // A per-step nav timeout of 15s, as requested, with a slightly larger
  // outer ceiling as a second line of defense — every step below (goto,
  // content, screenshot, context.close) is individually bounded too, so
  // nothing here can hang past its own explicit timeout even if this outer
  // one is somehow skipped.
  const DEBUG_NAV_TIMEOUT_MS = 15_000;
  let html = null;

  try {
    html = await withTimeout(
      collectRenderedPage(page, url, productCode, candidateJsonResponses, {
        navTimeoutMs: DEBUG_NAV_TIMEOUT_MS,
        settleMs: 3_500,
        onlyMatchingProductCode: false,
        log,
      }),
      DEBUG_NAV_TIMEOUT_MS + 8_000,
      url
    );
  } catch (err) {
    console.error(`[debug] navigation/render failed: ${err.message} — continuing to dump whatever state we have`);
  }

  if (html == null) {
    log('attempting a best-effort content read after the failure above');
    html = await withTimeout(page.content(), CONTENT_TIMEOUT_MS, 'page.content (fallback)').catch((err) => {
      console.error(`[debug] fallback content read also failed: ${err.message}`);
      return '<failed to read page content>';
    });
  }

  await writeFile(path.join(outDir, 'page.html'), html, 'utf-8');
  log('wrote page.html');

  await withTimeout(
    page.screenshot({ path: path.join(outDir, 'screenshot.png'), fullPage: true, timeout: SCREENSHOT_TIMEOUT_MS }),
    SCREENSHOT_TIMEOUT_MS + 2_000,
    'screenshot'
  )
    .then(() => log('wrote screenshot.png'))
    .catch((err) => console.error(`[debug] screenshot failed: ${err.message}`));

  await writeFile(path.join(outDir, 'responses.json'), JSON.stringify(candidateJsonResponses, null, 2), 'utf-8');
  log('wrote responses.json');

  const matchingCount = productCode
    ? candidateJsonResponses.filter((r) => r.url.includes(productCode)).length
    : 0;
  log(
    `captured ${candidateJsonResponses.length} JSON response(s), ${matchingCount} with the product code "${productCode}" in their URL`
  );

  // Run the *actual* extraction logic (same functions the real scraper
  // uses) against what we just rendered, logging every decision point, so
  // a mismatch between "the data is clearly in page.html" and "the script
  // still says it can't find it" is visible directly instead of guessed at.
  const traceLines = [];
  const trace = (msg) => {
    traceLines.push(msg);
    log(`[extract] ${msg}`);
  };

  trace(`=== ${url}`);
  trace(`discovered via: ${via}`);

  // Everything below the extraction trace proper is raw evidence, printed
  // *before* the extractor's own decisions so a wrong answer can be
  // compared against what was actually on the page.
  trace('--- prices visible in the rendered DOM text ---');
  const snippets = extractPriceTextSnippets(html);
  if (snippets.length === 0) trace('  (no "¥N,NNN" text found in the rendered DOM)');
  for (const snippet of snippets) trace(`  ${snippet}`);

  trace('--- JSON-LD Product/ProductGroup blocks ---');
  const jsonLdProducts = parseJsonLdProducts(html);
  if (jsonLdProducts.length === 0) trace('  (none)');
  jsonLdProducts.forEach((product, i) => summarizeJsonLdProduct(product, i, trace));

  // Only responses whose own URL carries this product's code can be about
  // this product — a recommendation/cross-sell widget's payload is full of
  // other products' prices and would only add noise here.
  const ownResponses = productCode ? candidateJsonResponses.filter((r) => r.url.includes(productCode)) : [];
  trace(
    `--- ${ownResponses.length} of the ${candidateJsonResponses.length} sniffed JSON response(s) mention ` +
      `the product code "${productCode}" ---`
  );
  for (const { url: responseUrl, body } of ownResponses) {
    trace(`  ${responseUrl}`);
    for (const line of describeJsonShape(body)) trace(`    shape ${line}`);
    const candidates = collectPriceCandidates(body);
    for (const { path: fieldPath, value } of candidates.slice(0, 24)) trace(`    ${fieldPath} = ${value}`);
    if (candidates.length > 24) trace(`    ... ${candidates.length - 24} more price-shaped field(s) not printed`);
  }

  // Exactly the function the scheduled scraper calls, so this trace always
  // reflects what a real run would record rather than a parallel reading of
  // the same page.
  const result = extractPriceAndName(html, url, candidateJsonResponses, trace);
  // The summary line carries every field that ends up in the price_events
  // row, so a debug run can be checked against the site at a glance without
  // digging back into each product's own trace.
  const summary = result
    ? `RESULT: price=${result.price} ${result.currency}` +
      ` (list ${result.listPrice ?? 'n/a'}, ${result.priceType}),` +
      ` stock=${result.stockStatus ?? 'unknown'} ${result.inStockSizeCount ?? '?'} size(s),` +
      ` name=${JSON.stringify(result.name)},` +
      ` limitedPriceEndDate=${JSON.stringify(result.limitedPriceEndDate)}`
    : 'RESULT: no price found via any strategy';
  trace(summary);

  await writeFile(path.join(outDir, 'extraction-trace.txt'), traceLines.join('\n'), 'utf-8');
  log('wrote extraction-trace.txt');

  await closeContextSafely(context, log);

  return { url, via, summary, domPrices: snippets };
}

// DEBUG_URL accepts more than one target, separated by commas/whitespace,
// and each target may be either a product page URL or a *listing* page
// (値下げ/期間限定価格一覧). Listing pages are expanded into their first N
// products: the interesting extraction bugs are exactly the "found on the
// 期間限定 listing but extracted the regular price" kind, which can only be
// caught by starting from the listing the real scraper starts from, rather
// than from a URL picked by hand.
//
// N comes from a bare "sample=N" token inside DEBUG_URL itself (or the
// DEBUG_SAMPLE env var). It rides along in DEBUG_URL rather than being its
// own workflow input because the scrape workflow only forwards debug_url,
// and adding an input there would mean editing .github/workflows/, which
// needs a token scope this project's automation does not have.
// --- Debug mode: render a listing page and dump what it fetches ---
//
// 一覧ページは「商品リンクがサーバー側のHTMLに載っている」前提で fetch だけで
// 済ませている。ところが 2026-08-20 に GU の値下げ一覧(レディース)が2回続けて
// 0件になり、HTTP 200・リダイレクト無し・1.1MB の HTML に "/products/" が
// 1つも含まれていなかった。さらに maxProducts が200でも、どの一覧も36件前後で
// 頭打ちになっている。
//
// どちらも「一覧が自分の JavaScript で商品を取りに行っている」なら説明がつく。
// その取得先を突き止めるために、一覧ページをレンダリングして、ページ自身が
// 叩いた JSON を全部拾い、商品番号を多く含むものから並べる。
// DEBUG_URL に listing-api を混ぜると、一覧URLを商品に展開する代わりにこちらが
// 動く。
const LISTING_DEBUG_TOKEN = 'listing-api';
const LISTING_NAV_TIMEOUT_MS = 25_000;
const LISTING_SETTLE_MS = 3_000;
const LISTING_SCROLL_PASSES = 8;
const LISTING_SCROLL_PAUSE_MS = 1_200;

// 商品番号は E + 6桁。JSON が一覧APIかどうかは「本文に商品番号が何種類
// 入っているか」でほぼ判別できる。
const PRODUCT_CODE_RE = /E\d{6}/g;

function productCodesIn(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return new Set(text.match(PRODUCT_CODE_RE) ?? []);
}

function listingSlug(url) {
  return (
    url
      .replace(/^https?:\/\//, '')
      .replace(/[^A-Za-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'listing'
  );
}

async function debugListingPage(browser, url, outDir) {
  await mkdir(outDir, { recursive: true });
  const trace = [];
  const log = (line) => {
    trace.push(line);
    console.log(`[debug]   ${line}`);
  };

  // 1) 今の巡回とまったく同じ fetch。何が返ってきているかを先に押さえる。
  let plainLinkCount = null;
  try {
    const response = await fetchHtml(url);
    const links = extractProductLinks(response.text, url);
    plainLinkCount = links.length;
    log(`plain fetch: HTTP ${response.status}, ${response.text.length} bytes, ${links.length} product link(s)`);
    if (links.length === 0) log(describeEmptyListing(url, response));
    await writeFile(path.join(outDir, 'listing-fetched.html'), response.text, 'utf-8');
  } catch (err) {
    log(`plain fetch FAILED: ${err.message}`);
  }

  // 2) 同じURLをブラウザで開き、ページ自身が叩いた JSON を全部拾う。商品ページと
  //    違って商品番号での絞り込みはしない(どの番号が来るかが知りたいことなので)。
  const context = await browser.newContext({ userAgent: USER_AGENT, locale: 'ja-JP' });
  const page = await context.newPage();
  const captured = [];
  page.on('response', async (response) => {
    try {
      if (!(response.headers()['content-type'] || '').includes('json')) return;
      // リクエスト本文も残す。一覧APIを自分から叩けるかどうかは、レスポンスの
      // 形ではなく「どんなパラメータで呼ばれているか」で決まる。
      captured.push({
        url: response.url(),
        status: response.status(),
        method: response.request().method(),
        postData: response.request().postData(),
        body: await response.json(),
      });
    } catch {
      // 本文が JSON として読めない／すでに読まれている
    }
  });

  let renderedLinkCount = null;
  try {
    await withTimeout(
      page.goto(url, { waitUntil: 'domcontentloaded', timeout: LISTING_NAV_TIMEOUT_MS }),
      LISTING_NAV_TIMEOUT_MS + 2_000,
      'listing goto'
    );
    await page.waitForTimeout(LISTING_SETTLE_MS);

    // 36件で頭打ちなのが「続きは下までスクロールすると読み込まれる」型なのかを
    // 見るため、末尾まで数回送りながら件数を測り直す。増えなければ別の原因。
    const counts = [];
    for (let pass = 0; pass < LISTING_SCROLL_PASSES; pass += 1) {
      counts.push(await page.evaluate(() => document.querySelectorAll('a[href*="/products/"]').length));
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForTimeout(LISTING_SCROLL_PAUSE_MS);
    }
    counts.push(await page.evaluate(() => document.querySelectorAll('a[href*="/products/"]').length));
    log(`product links in the rendered DOM after each scroll: ${counts.join(' → ')}`);

    const renderedHtml = await withTimeout(page.content(), CONTENT_TIMEOUT_MS, 'listing page.content');
    const renderedLinks = extractProductLinks(renderedHtml, url);
    renderedLinkCount = renderedLinks.length;
    log(`rendered: ${renderedLinks.length} distinct product link(s) (plain fetch had ${plainLinkCount ?? 'n/a'})`);
    await writeFile(path.join(outDir, 'listing-rendered.html'), renderedHtml, 'utf-8');
    await writeFile(path.join(outDir, 'listing-rendered-links.txt'), renderedLinks.join('\n'), 'utf-8');
  } catch (err) {
    log(`rendering FAILED: ${err.message}`);
  } finally {
    await closeContextSafely(context, log);
  }

  // 3) 拾った JSON を、含む商品番号の種類数で並べる。一覧APIなら上位に来る。
  const ranked = captured
    .map((entry, i) => ({ ...entry, index: i, codes: productCodesIn(entry.body) }))
    .sort((a, b) => b.codes.size - a.codes.size);
  log(`captured ${captured.length} JSON response(s)`);
  const ledger = ranked
    .slice(0, 20)
    .map((e) => `    ${e.codes.size} product code(s), HTTP ${e.status}, ${JSON.stringify(e.body).length} bytes — ${e.url}`);
  if (ledger.length > 0) log(`JSON responses, most product codes first:\n${ledger.join('\n')}`);

  // 商品番号を含むものだけ書き出す。一覧ページは JSON も重いので全部は残さない。
  const jsonDir = path.join(outDir, 'json');
  await mkdir(jsonDir, { recursive: true });
  for (const entry of ranked.filter((e) => e.codes.size > 0).slice(0, 10)) {
    await writeFile(
      path.join(jsonDir, `${String(entry.codes.size).padStart(4, '0')}-${entry.index}.json`),
      JSON.stringify({ url: entry.url, status: entry.status, body: entry.body }, null, 2),
      'utf-8'
    );
  }

  // 一番有力な候補だけ、呼び出し方と中身まで踏み込む。一覧APIを直接叩く案が
  // 成立するかは「パラメータが再現できるか」と「価格まで入っているか」で決まる。
  const best = ranked[0];
  if (best && best.codes.size > 0) {
    log(`候補の呼び出し方: ${best.method} ${best.url}`);
    log(`候補のリクエスト本文: ${best.postData ? best.postData.slice(0, 2_000) : '(なし)'}`);
    log(`候補の構造:\n${describeJsonShape(best.body, { limit: 60 }).map((line) => `    ${line}`).join('\n')}`);
    const prices = collectPriceCandidates(best.body, { limit: 30 });
    log(
      `候補に含まれる価格らしきフィールド(${prices.length}件):\n` +
        prices.map((entry) => `    ${entry.path} = ${entry.value}`).join('\n')
    );
  }

  const summary =
    best && best.codes.size > 0
      ? `一覧API候補: ${best.url} (商品番号 ${best.codes.size}種) / fetch ${plainLinkCount ?? 'n/a'}件 → rendered ${renderedLinkCount ?? 'n/a'}件`
      : `商品番号を含むJSONなし / fetch ${plainLinkCount ?? 'n/a'}件 → rendered ${renderedLinkCount ?? 'n/a'}件`;
  log(summary);
  await writeFile(path.join(outDir, 'listing-trace.txt'), trace.join('\n'), 'utf-8');
  return { url, via: 'listing', summary, domPrices: [] };
}

// --- Debug mode: can we call the brand APIs ourselves, without a browser? ---
//
// 一覧診断で、一覧の中身は POST /api/commerce/v5/ja/products/search から来て
// いることと、そのリクエスト本文が分かった。一覧APIを直接叩けるなら、
// 一覧の取りこぼし(8割超)も、商品ページを1件ずつ開いている実行時間も、
// まとめて解決できる。
//
// ただし両サイトとも Akamai Bot Manager が入っている(ページが
// /HY99HQL_.../ や /h5SsUw9.../ に 201 を返すセンサー送信をしている)ので、
// ブラウザ無しの素の fetch が通るとは限らない。通るかどうかで取れる手が
// 変わるため、先に確かめる。
//
// 3通りを同じ引数で試して突き合わせる:
//   1. 素の fetch (今の discoverProductUrls と同じ土俵)
//   2. ブラウザで一覧ページを開いた後の、そのページの fetch (Cookie あり)
//   3. 商品個別の l2s API (会員価格・在庫の取得元。ここも直接叩けるか)
const API_PROBE_TOKEN = 'api-probe';

const API_PROBE_TARGETS = [
  {
    brand: 'uniqlo',
    origin: 'https://www.uniqlo.com',
    listing: 'https://www.uniqlo.com/jp/ja/feature/sale/women',
    body: { genderIds: [1071], flagCodes: ['discount'], offset: 0, limit: 36 },
  },
  {
    brand: 'gu',
    origin: 'https://www.gu-global.com',
    listing: 'https://www.gu-global.com/jp/ja/feature/sale/women',
    body: { genderIds: [2256], flagCodes: ['discount'], offset: 0, limit: 36 },
  },
];

const searchApiUrl = (origin) => `${origin}/jp/api/commerce/v5/ja/products/search?httpFailure=true`;

const l2sApiUrl = (origin, productId, priceGroup) =>
  `${origin}/jp/api/commerce/v5/ja/products/${productId}/price-groups/${priceGroup}/l2s` +
  '?withPrices=true&withStocks=true&includePreviousPrice=false&withMemberPricing=true';

// 期間限定の終了日は、いまは商品ページのJSON-LD(priceValidUntil)からしか
// 取っていない。一覧API+l2s APIに切り替えるなら、終了日がそちらにも入って
// いなければ、ダッシュボードの「終了」判定と周期の区切りが成立しなくなる。
// 日付らしきものを総ざらいして確かめる。
const DATE_LIKE_KEY_RE = /(date|until|end|start|expir|valid|period|term)/i;
const DATE_LIKE_VALUE_RE = /\d{4}[-/]\d{1,2}[-/]\d{1,2}/;

function collectDateCandidates(obj, { path = '$', depth = 0, out = [], limit = 40 } = {}) {
  if (out.length >= limit || obj == null || depth > 12) return out;
  if (Array.isArray(obj)) {
    obj.forEach((value, i) => collectDateCandidates(value, { path: `${path}[${i}]`, depth: depth + 1, out, limit }));
    return out;
  }
  if (typeof obj !== 'object') return out;
  for (const [key, value] of Object.entries(obj)) {
    if (out.length >= limit) break;
    const childPath = `${path}.${key}`;
    if (typeof value === 'string' && value.trim() !== '' && (DATE_LIKE_VALUE_RE.test(value) || DATE_LIKE_KEY_RE.test(key))) {
      out.push({ path: childPath, value });
    } else if (typeof value === 'number' && DATE_LIKE_KEY_RE.test(key)) {
      out.push({ path: childPath, value });
    } else if (value && typeof value === 'object') {
      collectDateCandidates(value, { path: childPath, depth: depth + 1, out, limit });
    }
  }
  return out;
}

async function postSearch(origin, body, referer) {
  const res = await fetch(searchApiUrl(origin), {
    method: 'POST',
    headers: {
      'User-Agent': USER_AGENT,
      'Accept-Language': 'ja-JP,ja;q=0.9',
      'Content-Type': 'application/json',
      Origin: origin,
      Referer: referer,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: null, text };
  }
}

async function getL2s(origin, productId, priceGroup, referer) {
  const res = await fetch(l2sApiUrl(origin, productId, priceGroup), {
    headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'ja-JP,ja;q=0.9', Referer: referer },
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: null, text };
  }
}

function summarizeSearchBody(body) {
  const pagination = body?.result?.pagination;
  const items = body?.result?.items ?? [];
  return {
    total: pagination?.total ?? null,
    count: items.length,
    items: items.slice(0, 3).map((item) => ({
      productId: item?.productId,
      priceGroup: item?.priceGroup,
      name: item?.name,
      base: item?.prices?.base?.value ?? null,
      promo: item?.prices?.promo?.value ?? null,
      promotionText: item?.promotionText ?? null,
    })),
    // 期間限定の一覧を同じAPIから引くには flagCode が要る。集計に候補が
    // 並んでいるはずなので、そのまま出す。
    flags: body?.result?.aggregations?.flags ?? null,
  };
}

async function probeApis(browser) {
  const rootDir = path.join(SCRIPT_DIR, '..', 'debug-output');
  await mkdir(rootDir, { recursive: true });
  const lines = [];
  const log = (line) => {
    lines.push(line);
    console.log(`[probe] ${line}`);
  };

  for (const target of API_PROBE_TARGETS) {
    log(`=== ${target.brand} ===`);
    const searchUrl = searchApiUrl(target.origin);
    let firstItem = null;

    // 1. 素の fetch
    try {
      const res = await fetch(searchUrl, {
        method: 'POST',
        headers: {
          'User-Agent': USER_AGENT,
          'Accept-Language': 'ja-JP,ja;q=0.9',
          'Content-Type': 'application/json',
          Origin: target.origin,
          Referer: target.listing,
        },
        body: JSON.stringify(target.body),
      });
      const text = await res.text();
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        // JSON ではない = ボット判定ページを返された可能性が高い
      }
      if (parsed) {
        const summary = summarizeSearchBody(parsed);
        firstItem = summary.items[0] ?? null;
        log(`search via plain fetch: HTTP ${res.status}, total=${summary.total}, items=${summary.count}`);
        log(`  先頭3件: ${JSON.stringify(summary.items)}`);
        log(`  aggregations.flags: ${JSON.stringify(summary.flags)}`);
        await writeFile(path.join(rootDir, `probe-${target.brand}-search.json`), JSON.stringify(parsed, null, 2), 'utf-8');
      } else {
        log(`search via plain fetch: HTTP ${res.status}, JSONではない本文 ${text.length} bytes — 先頭200字: ${text.slice(0, 200)}`);
      }
    } catch (err) {
      log(`search via plain fetch: FAILED ${err.message}`);
    }

    // 2. 一覧ページを開いたブラウザの中から、同じ呼び出し
    const context = await browser.newContext({ userAgent: USER_AGENT, locale: 'ja-JP' });
    const page = await context.newPage();
    try {
      await withTimeout(
        page.goto(target.listing, { waitUntil: 'domcontentloaded', timeout: LISTING_NAV_TIMEOUT_MS }),
        LISTING_NAV_TIMEOUT_MS + 2_000,
        'probe goto'
      );
      await page.waitForTimeout(LISTING_SETTLE_MS);
      const viaPage = await page.evaluate(
        async ([url, body]) => {
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const parsed = await res.json().catch(() => null);
          return { status: res.status, total: parsed?.result?.pagination?.total ?? null, count: parsed?.result?.items?.length ?? null };
        },
        [searchUrl, target.body]
      );
      log(`search from inside the page: HTTP ${viaPage.status}, total=${viaPage.total}, items=${viaPage.count}`);
    } catch (err) {
      log(`search from inside the page: FAILED ${err.message}`);
    } finally {
      await closeContextSafely(context, log);
    }

    // 3. 商品個別の l2s API を素の fetch で
    if (firstItem?.productId) {
      const priceGroup = String(firstItem.priceGroup ?? 0).padStart(2, '0');
      const url = l2sApiUrl(target.origin, firstItem.productId, priceGroup);
      try {
        const res = await fetch(url, {
          headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'ja-JP,ja;q=0.9', Referer: target.listing },
        });
        const text = await res.text();
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          // 同上
        }
        const priceCount = parsed?.result?.prices ? Object.keys(parsed.result.prices).length : 0;
        log(
          `l2s via plain fetch (${firstItem.productId} / price-group ${priceGroup}): HTTP ${res.status}, ` +
            `isPriceApiBody=${parsed ? isPriceApiBody(parsed) : 'n/a'}, prices=${priceCount}`
        );
        if (!parsed) log(`  JSONではない本文 ${text.length} bytes — 先頭200字: ${text.slice(0, 200)}`);
        else await writeFile(path.join(rootDir, `probe-${target.brand}-l2s.json`), JSON.stringify(parsed, null, 2), 'utf-8');
      } catch (err) {
        log(`l2s via plain fetch: FAILED ${err.message}`);
      }
    } else {
      log('l2s は search が商品を返さなかったため試せませんでした');
    }
  }

  // 期間限定商品では終了日がどこに入っているのか。ここが取れないと、
  // ダッシュボードの「終了」判定と周期の区切りが成立しない。
  for (const target of API_PROBE_TARGETS) {
    log(`=== ${target.brand} / 期間限定(limitedOffer)の終了日 ===`);
    const search = await postSearch(
      target.origin,
      { ...target.body, flagCodes: ['limitedOffer'], limit: 5 },
      target.listing
    );
    const item = search.body?.result?.items?.[0];
    if (!item) {
      log(`limitedOffer search: HTTP ${search.status}, 商品を取得できませんでした`);
      continue;
    }
    log(`limitedOffer search: HTTP ${search.status}, total=${search.body?.result?.pagination?.total ?? null}`);
    log(`  対象: ${item.productId} / price-group ${item.priceGroup} / ${item.name}`);
    const itemDates = collectDateCandidates(item);
    log(`  一覧APIの商品側にある日付らしきもの(${itemDates.length}件): ${JSON.stringify(itemDates)}`);

    const l2s = await getL2s(target.origin, item.productId, item.priceGroup, target.listing);
    if (!l2s.body) {
      log(`  l2s: HTTP ${l2s.status}, JSONではない本文`);
      continue;
    }
    log(`  l2s: HTTP ${l2s.status}`);
    log(`  l2s の構造:\n${describeJsonShape(l2s.body, { limit: 45 }).map((line) => `      ${line}`).join('\n')}`);
    const l2sDates = collectDateCandidates(l2s.body).slice(0, 6);
    log(`  l2s にある日付らしきもの(先頭6件): ${JSON.stringify(l2sDates)}`);
    // priceFlags には値引きの種類の名前が入っているらしい。ここに「期間限定価格」
    // 「アプリ会員特別価格」等が入っているなら、price_type をサイト自身の表示から
    // 決められる(いまは remarkdown だけ前回行との比較に頼っている)。
    const priceFlags = l2s.body?.result?.l2s?.[0]?.flags?.priceFlags ?? null;
    log(`  l2s[0].flags.priceFlags: ${JSON.stringify(priceFlags)}`);
    const productFlags = l2s.body?.result?.l2s?.[0]?.flags?.productFlags ?? null;
    log(`  l2s[0].flags.productFlags: ${JSON.stringify(productFlags)}`);
    await writeFile(
      path.join(rootDir, `probe-${target.brand}-limited-l2s.json`),
      JSON.stringify({ item, l2s: l2s.body }, null, 2),
      'utf-8'
    );
  }

  // UNIQLO のメンズの genderIds が未確認。items[0].genderName が正解を教えて
  // くれるので、レディースの 1071 の周辺をなめて突き止める。
  log('=== uniqlo genderIds の特定 ===');
  // 1069〜1073 では WOMEN(1071)・男女兼用(1072)・KIDS(1073) しか出ず、MEN が
  // 見つからなかったので範囲を広げる。0件のIDは黙って飛ばす。
  const genderSweep = [];
  for (let id = 1060; id <= 1090; id += 1) genderSweep.push(id);
  for (const genderId of genderSweep) {
    const search = await postSearch(
      'https://www.uniqlo.com',
      { genderIds: [genderId], flagCodes: ['discount'], offset: 0, limit: 1 },
      'https://www.uniqlo.com/jp/ja/feature/sale/men'
    );
    const item = search.body?.result?.items?.[0];
    const total = search.body?.result?.pagination?.total ?? 0;
    if (total > 0) log(`genderIds=[${genderId}]: total=${total}, genderName=${JSON.stringify(item?.genderName ?? null)}`);
    await sleep(REQUEST_DELAY_MS);
  }

  await writeFile(path.join(rootDir, 'api-probe.txt'), lines.join('\n'), 'utf-8');
}

// --- Debug mode: what does the dashboard's own query actually return? ---
//
// スクレイプが成功して行も書けているのに、公開サイトに新しい日付が出てこない
// ことがあった。書き込み側ではなく読み出し側を疑うための調査。
//
// docs/app.js のクエリは limit も range も付けずに scraped_at の昇順で取って
// いる。PostgREST には返却行数の上限があるので、上限に達すると「いちばん古い
// N件」だけが返り、新しい日付は永久に見えなくなる。実際に同じキー・同じ
// クエリを投げて、総行数・返ってきた行数・日付の範囲を突き合わせる。
const DASHBOARD_PROBE_TOKEN = 'dashboard-probe';

async function probeDashboardQuery() {
  const { SUPABASE_URL: url, SUPABASE_PUBLISHABLE_KEY: key } = await import(
    new URL('../docs/config.js', import.meta.url)
  );
  const headers = { apikey: key, Authorization: `Bearer ${key}` };

  // 1) テーブルの実際の総行数。Content-Range の分母で返ってくる。
  const countRes = await fetch(`${url}/rest/v1/price_events?select=id&limit=1`, {
    headers: { ...headers, Prefer: 'count=exact' },
  });
  console.log(`[probe] 総行数 (Content-Range): ${countRes.headers.get('content-range')}`);

  // 2) docs/app.js とまったく同じクエリ。limit も range も付けない。
  const res = await fetch(`${url}/rest/v1/price_events?select=product_id,scraped_at&order=scraped_at.asc`, {
    headers,
  });
  const rows = await res.json();
  if (!Array.isArray(rows)) {
    console.log(`[probe] 想定外の応答: ${JSON.stringify(rows).slice(0, 300)}`);
    return;
  }
  const days = [...new Set(rows.map((r) => jstDay(r.scraped_at)))].sort();
  console.log(`[probe] ダッシュボードと同じクエリで返ってきた行数: ${rows.length}`);
  console.log(`[probe] その行が持つ日付(JST): ${days.join(', ')}`);
  console.log(`[probe] 最も古い行: ${rows[0]?.scraped_at} / 最も新しい行: ${rows[rows.length - 1]?.scraped_at}`);

  // 3) 逆順にすると何が見えるか。上限で切られているなら、こちらには新しい日付が出る。
  const desc = await fetch(
    `${url}/rest/v1/price_events?select=product_id,scraped_at&order=scraped_at.desc&limit=1`,
    { headers }
  );
  const newest = await desc.json();
  console.log(`[probe] テーブル上で実際に最も新しい行: ${newest?.[0]?.scraped_at}`);

  // 4) 修正後の読み方(35日窓・降順・1,000行ずつページング)で何が取れるか。
  //    docs/app.js の fetchPriceEvents と同じ手順を、同じキーで実データに当てる。
  const pageSize = 1000;
  const windowDays = 35;
  const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString();
  const paged = [];
  for (let from = 0; from < 30000; from += pageSize) {
    const pageRes = await fetch(
      `${url}/rest/v1/price_events?select=product_id,scraped_at` +
        `&scraped_at=gte.${encodeURIComponent(since)}&order=scraped_at.desc`,
      { headers: { ...headers, Range: `${from}-${from + pageSize - 1}`, 'Range-Unit': 'items' } }
    );
    const page = await pageRes.json();
    if (!Array.isArray(page)) {
      console.log(`[probe] ページング中に想定外の応答: ${JSON.stringify(page).slice(0, 200)}`);
      break;
    }
    paged.push(...page);
    if (page.length < pageSize) break;
  }
  const pagedDays = [...new Set(paged.map((r) => jstDay(r.scraped_at)))].sort();
  console.log(`[probe] --- 修正後の読み方 ---`);
  console.log(`[probe] ページングで返ってきた行数: ${paged.length}`);
  console.log(`[probe] その行が持つ日付(JST): ${pagedDays.join(', ')}`);
  console.log(`[probe] 最も新しい行: ${paged[0]?.scraped_at}`);
}

async function resolveDebugTargets(raw) {
  const tokens = raw.split(/[\s,]+/).map((entry) => entry.trim()).filter(Boolean);
  const sampleToken = tokens.find((token) => /^sample=\d+$/.test(token));
  // listing-api を混ぜると、一覧URLを商品に展開せず、一覧そのものを診断する。
  const listingApi = tokens.includes(LISTING_DEBUG_TOKEN);
  const entries = tokens.filter((token) => token !== sampleToken && token !== LISTING_DEBUG_TOKEN);
  const sampleRaw = sampleToken ? sampleToken.slice('sample='.length) : process.env.DEBUG_SAMPLE;
  const sample = Number(sampleRaw) > 0 ? Number(sampleRaw) : 3;
  const targets = [];

  for (const entry of entries) {
    if (/\/products\//.test(entry)) {
      targets.push({ url: entry, kind: 'product', via: 'direct' });
      continue;
    }
    if (listingApi) {
      targets.push({ url: entry, kind: 'listing', via: 'direct' });
      continue;
    }
    try {
      const response = await fetchHtml(entry);
      const links = extractProductLinks(response.text, entry);
      console.log(`[debug] listing ${entry}: discovered ${links.length} product link(s), sampling first ${sample}`);
      if (links.length === 0) console.error(`[debug] ${describeEmptyListing(entry, response)}`);
      for (const link of links.slice(0, sample)) targets.push({ url: link, kind: 'product', via: entry });
    } catch (err) {
      console.error(`[debug] failed to expand listing ${entry}: ${err.message}`);
    }
    await sleep(REQUEST_DELAY_MS);
  }

  // The same product can be linked from more than one listing; debugging it
  // twice would just double the run time.
  const seen = new Set();
  return targets.filter((target) => (seen.has(target.url) ? false : (seen.add(target.url), true)));
}

async function debugProducts(browser, raw) {
  const rootDir = path.join(SCRIPT_DIR, '..', 'debug-output');
  await mkdir(rootDir, { recursive: true });

  const targets = await resolveDebugTargets(raw);
  if (targets.length === 0) {
    console.error('[debug] no debug targets could be resolved from DEBUG_URL');
    return;
  }
  console.log(`[debug] debugging ${targets.length} page(s)`);

  const summaries = [];
  for (const [i, target] of targets.entries()) {
    const isListing = target.kind === 'listing';
    const label = isListing
      ? listingSlug(target.url)
      : (target.url.match(/\/products\/([A-Za-z0-9-]+)/) || [])[1] || 'unknown';
    // A single target keeps writing straight into debug-output/ so the
    // existing "look at debug-output/page.html" workflow is unchanged.
    const outDir = targets.length === 1 ? rootDir : path.join(rootDir, `${String(i + 1).padStart(2, '0')}-${label}`);
    console.log(`[debug] === (${i + 1}/${targets.length}) ${isListing ? 'listing ' : ''}${target.url}`);
    try {
      summaries.push(
        isListing
          ? await debugListingPage(browser, target.url, outDir)
          : await debugSingleProduct(browser, target.url, outDir, { via: target.via })
      );
    } catch (err) {
      console.error(`[debug] ${target.url} failed: ${err.message}`);
      summaries.push({ url: target.url, via: target.via, summary: `FAILED: ${err.message}`, domPrices: [] });
    }
  }

  const summaryText = summaries
    .map(
      (entry) =>
        `${entry.url}\n  via: ${entry.via}\n  ${entry.summary}\n` +
        `  DOM prices: ${entry.domPrices.slice(0, 6).join(' | ') || '(none)'}`
    )
    .join('\n\n');
  await writeFile(path.join(rootDir, 'summary.txt'), summaryText, 'utf-8');
  console.log(`[debug] ===== summary =====\n${summaryText}`);
}
// 通常の巡回ではブラウザを使わない。価格・在庫・期間限定の終了日はすべて
// ブランドのAPIから素の fetch で取れる(2026-08-21に実測)。ブラウザが要るのは
// 調査モードだけなので、そのときだけ起動する。
// --- Debug mode: どの genderIds がキッズ・ベビー・グッズなのか ---
//
// 巡回はいまメンズ・レディースだけ。キッズ等を足すために区分IDを洗い出す。
// 結果はログではなく ::notice:: 注記として出す(注記は Checks API から読めるため)。
const GENDER_PROBE_TOKEN = 'gender-probe';

async function probeGenderIds() {
  const targets = [
    { brand: 'uniqlo', origin: 'https://www.uniqlo.com', from: 1060, to: 1095 },
    { brand: 'gu', origin: 'https://www.gu-global.com', from: 2240, to: 2275 },
  ];
  const hits = [];
  for (const t of targets) {
    for (let id = t.from; id <= t.to; id += 1) {
      const counts = {};
      let sample = null;
      for (const flag of ['discount', 'limitedOffer']) {
        const r = await postSearch(t.origin, { genderIds: [id], flagCodes: [flag], offset: 0, limit: 1 }, `${t.origin}/jp/ja/`);
        counts[flag] = r.body?.result?.pagination?.total ?? 0;
        const item = r.body?.result?.items?.[0];
        if (item && !sample) sample = { genderName: item.genderName ?? null, name: item.name ?? null };
        await sleep(REQUEST_DELAY_MS);
      }
      if (counts.discount > 0 || counts.limitedOffer > 0) {
        hits.push(`${t.brand} ${id} ${sample?.genderName} 値下げ${counts.discount} 期間限定${counts.limitedOffer} 例:${sample?.name}`);
      }
    }
  }
  // 注記は1ステップあたり件数に上限があるので、まとめて数本に分ける。
  for (let i = 0; i < hits.length; i += 6) console.log(`::notice title=gender-probe ${i / 6 + 1}::${hits.slice(i, i + 6).join(' | ')}`);
  if (hits.length === 0) console.log('::notice title=gender-probe::no hits');
}

// 一覧ごとに、商品自身の区分表記(genderName)が何件ずつあるかを注記で出す。
const GENDER_LABEL_PROBE_TOKEN = 'gender-label-probe';

async function probeGenderLabels() {
  const sources = await loadSources();
  for (const source of sources) {
    const { items } = await discoverProductsViaApi(source);
    const counts = {};
    const samples = [];
    for (const item of items) {
      const label = item?.genderName ?? '(なし)';
      counts[label] = (counts[label] ?? 0) + 1;
      if (/ウィンドプルーフ|シェルパーカ/.test(item?.name ?? '')) samples.push(`${item.name}=${label}`);
    }
    console.log(`::notice title=${source.id}::${JSON.stringify(counts)} ${samples.slice(0, 3).join(' / ')}`);
  }
}

const DRY_RUN_TOKEN = 'dry-run';

async function withBrowser(run) {
  console.log('launching browser');
  const browser = await withTimeout(
    chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH, args: ['--no-sandbox', '--disable-dev-shm-usage'] }),
    BROWSER_LAUNCH_TIMEOUT_MS,
    'chromium.launch'
  );
  console.log('browser launched');
  try {
    await run(browser);
  } finally {
    await withTimeout(browser.close(), 10_000, 'browser.close').catch((err) => {
      console.error(`browser.close did not finish cleanly: ${err.message}`);
    });
  }
}

// 取得だけ行い、記録すると何が書かれるかを出す。商品数が254件から1,200件超に
// 増える変更なので、本番のテーブルに書く前に確かめられるようにしておく。
async function dryRunSources(sources) {
  let discovered = 0;
  let priced = 0;
  let failed = 0;
  const byPriceType = {};

  for (const source of sources) {
    const { items, total } = await discoverProductsViaApi(source);
    discovered += items.length;
    console.log(`[${source.id}] discovered ${items.length} product(s) of ${total ?? '?'} the API reports`);

    const fetched = await mapWithConcurrency(items, L2S_CONCURRENCY, (item) => extractViaApi(source, item));
    const samples = [];
    for (const [i, outcome] of fetched.entries()) {
      if (!outcome.ok || !outcome.value) {
        failed++;
        if (failed <= 10) console.error(`[${source.id}] failed for ${items[i]?.productId}/${items[i]?.priceGroup}: ${outcome.ok ? 'no usable price' : outcome.error.message}`);
        continue;
      }
      priced++;
      const value = outcome.value;
      byPriceType[value.priceType] = (byPriceType[value.priceType] ?? 0) + 1;
      if (samples.length < 3) {
        samples.push(
          `${productIdFromUrl(value.url, source.brand)} ${value.price} ${value.currency} ` +
            `(list ${value.listPrice ?? '-'}, ${value.priceType}` +
            `${value.limitedPriceEndDate ? `, 〜${value.limitedPriceEndDate}` : ''}` +
            `${value.priceFlagName ? `, "${value.priceFlagName}"` : ''}) ${value.name}`
        );
      }
    }
    for (const sample of samples) console.log(`[${source.id}]   ${sample}`);
  }

  console.log(
    `Dry run. ${discovered} discovered, ${priced} priced, ${failed} failed. ` +
      `price_type: ${JSON.stringify(byPriceType)}`
  );
  if (failed > 0 && failed === discovered) process.exitCode = 1;
}

async function loadSources() {
  const raw = await readFile(new URL('../config/sources.json', import.meta.url), 'utf-8');
  return JSON.parse(raw);
}

// コラボ・ライン診断。特集ページ(UNIQLO:C / UNIQLO U / GU×rokh など)をブラウザで
// 開き、(1) ページ内のライン別リンク(名前とURL)、(2) 各ラインのページに載っている
// 商品コードを出す。結果を見て config にラインのURL一覧を登録する。
// 実行: workflow_dispatch の debug_url に collab-probe と入れる。
const COLLAB_PROBE_TOKEN = 'collab-probe';
const COLLAB_SEEDS = [
  { brand: 'uniqlo', origin: 'https://www.uniqlo.com', paths: ['/jp/ja/women/special-collaboration', '/jp/ja/men/special-collaboration', '/jp/ja/kids/special-collaboration', '/jp/ja/baby/special-collaboration'] },
  { brand: 'gu', origin: 'https://www.gu-global.com', paths: ['/jp/ja/women/special-collection', '/jp/ja/men/special-collection', '/jp/ja/kids/special-collection', '/jp/ja/feature/contents'] },
];
const COLLAB_LINK_PATTERN = /special-collab|special-collection|\/collaboration\/|feature\/contents/;

async function collabOpen(page, url) {
  await withTimeout(page.goto(url, { waitUntil: 'domcontentloaded', timeout: LISTING_NAV_TIMEOUT_MS }), LISTING_NAV_TIMEOUT_MS + 2_000, 'collab goto');
  await page.waitForTimeout(LISTING_SETTLE_MS);
  for (let i = 0; i < 6; i += 1) {
    await page.mouse.wheel(0, 3000);
    await page.waitForTimeout(700);
  }
}

async function probeCollabPages(browser) {
  const context = await browser.newContext({ userAgent: USER_AGENT, locale: 'ja-JP' });
  const page = await context.newPage();
  for (const seed of COLLAB_SEEDS) {
    const seen = new Set();
    for (const path of seed.paths) {
      const url = seed.origin + path;
      console.log(`::group::collab-probe ${url}`);
      try {
        await collabOpen(page, url);
        const links = await page.evaluate(() =>
          [...document.querySelectorAll('a[href]')].map((a) => ({ text: (a.textContent || a.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 60), href: a.href }))
        );
        const lineLinks = [...new Map(links.filter((l) => COLLAB_LINK_PATTERN.test(l.href)).map((l) => [l.href, l])).values()];
        const html = await page.content();
        const codes = [...new Set([...html.matchAll(/products\/(E\d{6}-\d{3})/g)].map((m) => m[1]))];
        console.log(`title: ${await page.title()} / 商品コード ${codes.length}件 例: ${codes.slice(0, 4).join(', ')}`);
        console.log(`ライン候補リンク ${lineLinks.length}件`);
        for (const l of lineLinks.slice(0, 40)) console.log(`  ${l.text || '(テキストなし)'} -> ${l.href}`);
        // ライン別ページの中身(商品コード)も数件ぶん見る。
        for (const l of lineLinks.filter((x) => !seen.has(x.href) && x.href !== url).slice(0, 8)) {
          seen.add(l.href);
          try {
            await collabOpen(page, l.href);
            const h = await page.content();
            const c = [...new Set([...h.matchAll(/products\/(E\d{6}-\d{3})/g)].map((m) => m[1]))];
            console.log(`  [line] ${l.text} ${l.href}: 商品コード ${c.length}件 例: ${c.slice(0, 4).join(', ')}`);
          } catch (err) {
            console.log(`  [line] ${l.href}: ${err.message}`);
          }
        }
      } catch (err) {
        console.log(`取得失敗: ${err.message}`);
      }
      console.log('::endgroup::');
    }
  }
  await context.close();
}

// 一覧APIの返答の形を調べる診断。ラインで絞り込む条件(facets/conditions など)が
// 返答に含まれていないか、また絞り込みの候補になりそうな項目を総当たりで試す。
// 実行: debug_url に search-shape-probe
const SEARCH_SHAPE_PROBE_TOKEN = 'search-shape-probe';
async function probeSearchShape() {
  for (const brand of ['uniqlo', 'gu']) {
    const origin = brandOrigin(brand);
    const referer = listingPageUrl(brand);
    const url = `${origin}/jp/api/commerce/v5/ja/products/search?httpFailure=true`;
    const base = { genderIds: [brand === 'uniqlo' ? 1071 : 2256], flagCodes: ['discount'], offset: 0, limit: 1 };
    console.log(`::group::search-shape ${brand}`);
    try {
      const body = await postJson(url, base, referer);
      console.log(`top keys: ${Object.keys(body).join(', ')}`);
      console.log(`result keys: ${Object.keys(body.result ?? {}).join(', ')}`);
      for (const [k, v] of Object.entries(body.result ?? {})) {
        if (k === 'items') continue;
        console.log(`  result.${k}: ${JSON.stringify(v).slice(0, 1500)}`);
      }
      console.log(`item[0].representative: ${JSON.stringify(body.result?.items?.[0]?.representative).slice(0, 1200)}`);
      console.log(`item[0].plds: ${JSON.stringify(body.result?.items?.[0]?.plds).slice(0, 400)} / l1Id=${body.result?.items?.[0]?.l1Id}`);
    } catch (err) {
      console.log(`失敗: ${err.message}`);
    }
    // 絞り込み用の一覧(aggregations)の中身と、商品ごとの pld(区分)の種類を調べる。
    try {
      const body = await postJson(url, { ...base, limit: 100 }, referer);
      const agg = body?.result?.aggregations ?? {};
      for (const [k, v] of Object.entries(agg)) {
        const arr = Array.isArray(v) ? v : [];
        console.log(`  aggregations.${k}: ${arr.length}件 ${JSON.stringify(arr.slice(0, 40).map((x) => x?.name ?? x?.code ?? x)).slice(0, 900)}`);
      }
      for (const g of agg.tags ?? []) {
        console.log(`  tags group ${g.groupName}(${g.groupLocalizationName}) docCount=${g.docCount}: ${JSON.stringify((g.values ?? []).map((v) => `${v.name}=${v.localizationName}(${v.docCount})`)).slice(0, 700)}`);
      }
      const plds = new Map();
      let offset = 0;
      for (let page = 0; page < 8; page += 1) {
        const b = await postJson(url, { ...base, offset, limit: 100 }, referer);
        const its = b?.result?.items ?? [];
        for (const it of its) for (const pl of it.plds ?? []) {
          const key = `${pl.code}:${pl.name}`;
          const e = plds.get(key) ?? { n: 0, ex: [] };
          e.n += 1;
          if (e.ex.length < 3) e.ex.push(`${it.productId} ${it.name}`);
          plds.set(key, e);
        }
        offset += 100;
        if (its.length < 100) break;
      }
      for (const [k, e] of plds) console.log(`  pld ${k} ×${e.n} 例: ${e.ex.join(' | ')}`);
    } catch (err) {
      console.log(`  aggregations/pld 調査失敗: ${err.message}`);
    }
    // aggregations.tags の special-collection / ut グループで絞り込む指定のしかたを探す。
    // pagination.total が基準から変われば、その指定が効いている。
    const tagGroup = brand === 'uniqlo' ? 'special-collection' : 'special-collection';
    const tagValue = brand === 'uniqlo' ? 'uniqlo-c' : 'gu-rokh';
    const noFlag = { genderIds: base.genderIds, offset: 0, limit: 1 };
    const noFlagTotal = (await postJson(url, noFlag, referer).catch(() => null))?.result?.pagination?.total;
    console.log(`  タグ絞り込み候補(フラグなし基準 total=${noFlagTotal})`);
    const forms = {
      'tags:[v]': { tags: [tagValue] },
      'tags:[g:v]': { tags: [`${tagGroup}:${tagValue}`] },
      'tags:[g/v]': { tags: [`${tagGroup}/${tagValue}`] },
      'tags:{g:[v]}': { tags: { [tagGroup]: [tagValue] } },
      'tags:[{groupName,values}]': { tags: [{ groupName: tagGroup, values: [tagValue] }] },
      'tagNames:[v]': { tagNames: [tagValue] },
      'tagIds:[v]': { tagIds: [tagValue] },
      'specialCollection:[v]': { specialCollection: [tagValue] },
      'specialCollections:[v]': { specialCollections: [tagValue] },
      'specialCollectionNames:[v]': { specialCollectionNames: [tagValue] },
      '[g]:[v]': { [tagGroup]: [tagValue] },
      'filters:{g:[v]}': { filters: { [tagGroup]: [tagValue] } },
      'tagFilters:[{name,values}]': { tagFilters: [{ name: tagGroup, values: [tagValue] }] },
      'aggregations:{tags:[v]}': { aggregations: { tags: [tagValue] } },
    };
    for (const [label, extra] of Object.entries(forms)) {
      try {
        const body = await postJson(url, { ...noFlag, ...extra }, referer);
        const total = body?.result?.pagination?.total;
        const ex = (body?.result?.items ?? []).slice(0, 2).map((i) => `${i.productId} ${i.name}`).join(' | ');
        console.log(`    ${label} -> total=${total}${total !== noFlagTotal ? '  <-- 変化 ' + ex : ''}`);
      } catch (err) {
        console.log(`    ${label}: ${err.message}`);
      }
    }
    // 候補の項目名を足して、件数(pagination.total)が変わるかを見る。変われば絞り込めている。
    const baseTotal = (await postJson(url, base, referer).catch(() => null))?.result?.pagination?.total;
    console.log(`基準 total=${baseTotal}`);
    const candidates = ['specialCollectionIds', 'collaborationIds', 'collectionIds', 'subBrandIds', 'brandIds', 'conceptIds', 'lineIds', 'categoryIds', 'l1Ids', 'l2Ids', 'themeIds', 'specialIds', 'campaignIds', 'productFlagCodes', 'productFlags', 'flagCodes2'];
    for (const key of candidates) {
      try {
        const body = await postJson(url, { ...base, [key]: [1] }, referer);
        const total = body?.result?.pagination?.total;
        console.log(`  ${key}=[1] -> total=${total}${total !== baseTotal ? '  <-- 変化' : ''}`);
      } catch (err) {
        console.log(`  ${key}: ${err.message}`);
      }
    }
    console.log('::endgroup::');
  }
}


// 新作・近日販売予定・予約の一覧を、どの指定で引けるか／発売日がどこにあるかを調べる診断。
// 実行: debug_url に new-arrivals-probe
const NEW_ARRIVALS_PROBE_TOKEN = 'new-arrivals-probe';
async function probeNewArrivals() {
  const flags = ['salesStart', 'newSKU', 'comingSoon', 'preSales', 'reSale'];
  const ts = (n) => (n ? new Date(n * 1000).toISOString() : n);
  const flagDump = (list) => (list ?? []).filter((f) => f.code !== 'unisex' && f.code !== 'extraLargeStoreOnly').map((f) => `${f.code}:${f.name}[${ts(f.effectiveTime?.start)}〜${ts(f.effectiveTime?.end)}]${f.nameWording ? JSON.stringify(f.nameWording) : ''}`).join(', ');
  for (const brand of ['uniqlo', 'gu']) {
    const origin = brandOrigin(brand);
    const referer = listingPageUrl(brand);
    const url = `${origin}/jp/api/commerce/v5/ja/products/search?httpFailure=true`;
    console.log(`::group::new-arrivals ${brand}`);
    for (const flag of flags) {
      for (const gender of [null]) {
        try {
          const body = await postJson(url, { ...(gender ? { genderIds: [gender] } : {}), flagCodes: [flag], offset: 0, limit: 1 }, referer);
          console.log(`  ${flag} gender=${gender ?? 'なし'} total=${body?.result?.pagination?.total}`);
        } catch (err) {
          console.log(`  ${flag} gender=${gender}: ${err.message}`);
        }
        await sleep(REQUEST_DELAY_MS);
      }
    }
    for (const [code, pg] of (brand === 'uniqlo' ? [['E450536-000', '00'], ['E487939-000', '00'], ['E484249-000', '00']] : [['E351181-000', '00']])) {
      try {
        const d = await getJson(`${origin}/jp/api/commerce/v5/ja/products/${code}/price-groups/${pg}/details?includeModelSize=false&httpFailure=true`, productPageUrl(brand, code, pg));
        console.log(`  旧商品 ${code} ${d?.result?.name} productLifeCycleData: ${JSON.stringify(d?.result?.productLifeCycleData ?? null).slice(0, 600)}`);
      } catch (err) {
        console.log(`  旧商品 ${code} 失敗: ${err.message}`);
      }
    }
    for (const flag of flags) {
      let items = [];
      try {
        const body = await postJson(url, { flagCodes: [flag], offset: 0, limit: 100 }, referer);
        items = body?.result?.items ?? [];
      } catch (err) {
        console.log(`${flag} 一覧失敗: ${err.message}`);
        continue;
      }
      // 代表フラグの名前(近日販売予定の「12月中旬」など)の内訳
      const names = new Map();
      for (const it of items) for (const f of it?.representative?.flags?.productFlags ?? []) names.set(`${f.code}:${f.name}`, (names.get(`${f.code}:${f.name}`) ?? 0) + 1);
      console.log(`--- ${flag} 先頭100件の代表フラグ: ${[...names].map(([k, v]) => `${k}×${v}`).join(', ')}`);
      for (const item of items.slice(0, 3)) {
        const pg = item.priceGroup ?? '00';
        console.log(`  ${item.productId}/${pg} ${item.name} gender=${item.genderName} 価格=${JSON.stringify(item.prices).slice(0, 200)}`);
        console.log(`    代表: ${flagDump(item?.representative?.flags?.productFlags)} / price: ${JSON.stringify(item?.representative?.flags?.priceFlags ?? []).slice(0, 200)}`);
        try {
          const d = await getJson(`${origin}/jp/api/commerce/v5/ja/products/${item.productId}/price-groups/${pg}/details?includeModelSize=false&httpFailure=true`, productPageUrl(brand, item.productId, pg));
          const r = d?.result ?? {};
          console.log(`    details keys: ${Object.keys(r).join(', ')}`);
          console.log(`    details.representative: ${JSON.stringify(r.representative ?? null).slice(0, 700)}`);
          console.log(`    details.breadcrumbs: ${JSON.stringify(r.breadcrumbs ?? null).slice(0, 300)}`);
          console.log(`    details.productLifeCycleData: ${JSON.stringify(r.productLifeCycleData ?? null).slice(0, 600)}`);
        } catch (err) {
          console.log(`    details 失敗: ${err.message}`);
        }
        await sleep(REQUEST_DELAY_MS);
        try {
          const b = await getJson(`${origin}/jp/api/commerce/v5/ja/products/${item.productId}/price-groups/${pg}/l2s?withPrices=true&withMemberPricing=true&httpFailure=true`, productPageUrl(brand, item.productId, pg));
          const l2s = b?.result?.l2s ?? [];
          const byCode = new Map();
          for (const l2 of l2s) {
            const key = `${l2.communicationCode?.split('-')[0]} color=${l2.color?.displayCode} sales=${l2.sales}/${l2.salesType} ${flagDump(l2.flags?.productFlags)} ${JSON.stringify(l2.flags?.priceFlags ?? []).slice(0, 120)}`;
            byCode.set(key, (byCode.get(key) ?? 0) + 1);
          }
          console.log(`    l2s ${l2s.length}件:`);
          for (const [k, v] of byCode) console.log(`      ${k} ×${v}`);
          const firstId = l2s[0]?.l2Id;
          console.log(`    prices[${firstId}]: ${JSON.stringify(b?.result?.prices?.[firstId] ?? null).slice(0, 300)}`);
          console.log(`    l2s result keys: ${Object.keys(b?.result ?? {}).join(', ')}`);
        } catch (err) {
          console.log(`    l2s 失敗: ${err.message}`);
        }
        await sleep(REQUEST_DELAY_MS);
      }
    }
    console.log('::endgroup::');
  }
}

// 商品詳細の返答の形を調べる診断(素材・特徴の項目名を確かめる用)。
// 実行: debug_url に detail-shape-probe
const DETAIL_SHAPE_PROBE_TOKEN = 'detail-shape-probe';
const DETAIL_SHAPE_SAMPLES = [
  ['uniqlo', 'E450536-000', '00'],
  ['uniqlo', 'E487939-000', '00'],
  ['uniqlo', 'E484249-000', '00'],
  ['gu', 'E351181-000', '00'],
];
async function probeDetailShape() {
  for (const [brand, code, pg] of DETAIL_SHAPE_SAMPLES) {
    console.log(`::group::detail-shape ${brand} ${code}/${pg}`);
    try {
      const url = `${brandOrigin(brand)}/jp/api/commerce/v5/ja/products/${code}/price-groups/${pg}/details?includeModelSize=false&httpFailure=true`;
      const body = await getJson(url, productPageUrl(brand, code, pg));
      const r = body?.result ?? {};
      console.log(`keys: ${Object.keys(r).join(', ')}`);
      for (const [k, v] of Object.entries(r)) {
        const text = typeof v === 'string' ? v : JSON.stringify(v);
        if (text && text.length > 0) console.log(`  ${k}: ${text.slice(0, 600)}`);
      }
    } catch (err) {
      console.log(`取得失敗: ${err.message}`);
    }
    console.log('::endgroup::');
  }
}

// 値下げ履歴の書き出し(Issue #92、muse-export.mjs)。全期間の price_events を
// 商品ごとの変化点に縮め、Supabase Storage の公開バケットへブランド別の JSON で
// 置く。Muse は公開URLを読むだけで、DBの鍵もリポジトリの更新も要らない。
// 置いたあと公開URLを読み直し、generated_at が今回の値になったことを確かめる。
const MUSE_EXPORT_TOKEN = 'muse-export';

// orderColumns は一意になる組にする(ページの境目で行が抜けたり重なったりしないように)。
async function fetchAllRows(table, columns, orderColumns, narrow = (q) => q) {
  const rows = [];
  for (let from = 0; from < 1_000_000; from += 1000) {
    let query = narrow(supabase.from(table).select(columns));
    for (const c of orderColumns) query = query.order(c, { ascending: true });
    const { data, error } = await query.range(from, from + 999);
    if (error) throw error;
    rows.push(...data);
    if (data.length < 1000) break;
  }
  return rows;
}

function groupValues(rows, key, value) {
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r[key])) map.set(r[key], []);
    map.get(r[key]).push(value(r));
  }
  return map;
}

async function exportForMuse() {
  const events = await fetchAllRows(
    'price_events',
    'id, product_id, product_name, brand, url, price, scraped_at, category, gender, event_type, limited_price_end_date, list_price, price_type, scope_kind, scope_detail, image_url',
    ['id']
  );
  const lineRows = await fetchAllRows('product_lines', 'product_id, line_key, line_label', ['product_id', 'line_key']);
  // 販売場所の制限は、外れても行が残る(確認日時が更新されないだけ)。公開ページと
  // 同じく48時間以内に確認できたものだけを出す。
  const flagsSince = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  const flagRows = await fetchAllRows('product_flags', 'product_id, flag_key', ['product_id', 'flag_key'], (q) =>
    q.gte('checked_at', flagsSince)
  );
  const attrRows = await fetchAllRows('product_attributes', 'product_id, composition, colors', ['product_id']);
  const out = buildMuseExport(events, {
    lines: groupValues(lineRows, 'product_id', (r) => r.line_label || r.line_key),
    flags: groupValues(flagRows, 'product_id', (r) => r.flag_key),
    attributes: new Map(attrRows.map((r) => [r.product_id, { composition: r.composition, colors: r.colors ?? [] }])),
  });

  const { error: bucketError } = await supabase.storage.getBucket(EXPORT_BUCKET);
  if (bucketError) {
    const { error } = await supabase.storage.createBucket(EXPORT_BUCKET, { public: true });
    if (error && !/already exists/i.test(error.message ?? '')) throw error;
  }

  for (const [brand, body] of Object.entries(out)) {
    const json = JSON.stringify(body);
    const path = `${brand}.json`;
    const { error } = await supabase.storage
      .from(EXPORT_BUCKET)
      .upload(path, new Blob([json], { type: 'application/json' }), {
        upsert: true,
        contentType: 'application/json',
        cacheControl: '300',
      });
    if (error) throw error;
    const publicUrl = supabase.storage.from(EXPORT_BUCKET).getPublicUrl(path).data.publicUrl;
    // 置いたものが公開URLで読めるか、今回の内容になっているかを確かめる(CDNの
    // 古い控えを避けるため、確認用の問い合わせ文字列を付ける)。
    const check = await fetch(`${publicUrl}?check=${Date.now()}`);
    const seen = check.ok ? (await check.json())?.generated_at : null;
    const fresh = seen === body.generated_at;
    console.log(
      `::notice title=muse-export::${path} ${body.product_count}商品・${(json.length / 1024 / 1024).toFixed(1)}MB ` +
        `generated_at=${body.generated_at} 公開URLの確認=${fresh ? 'OK' : `NG(HTTP ${check.status}, ${seen})`} ${publicUrl}`
    );
    if (!fresh) throw new Error(`${path} の公開URLが今回の内容になっていない`);
  }
}

// 新作・新色・近日販売予定の記録(new-arrivals.mjs)を別の処理として並行で動かす。
// 本体の巡回と同じジョブで動かすが、失敗しても価格の記録には影響させない。
// (新しいワークフローを足せないため、このジョブに相乗りしている。2026-12-14)
function startNewArrivals({ dryRun = false, script = 'new-arrivals.mjs' } = {}) {
  const child = spawn(process.execPath, [script], {
    cwd: SCRIPT_DIR,
    stdio: 'inherit',
    env: { ...process.env, ...(dryRun ? { DRY_RUN: '1' } : {}) },
  });
  const done = new Promise((resolve) => {
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', (err) => {
      console.log(`::warning title=${script}::起動に失敗: ${err.message}`);
      resolve(1);
    });
  });
  return { child, done, script };
}

async function waitNewArrivals(run, maxMs) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), maxMs);
  });
  const result = await Promise.race([run.done, timeout]);
  clearTimeout(timer);
  if (result === 'timeout') {
    console.log(`::warning title=${run.script ?? 'new-arrivals'}::時間内に終わらなかったので止めました(明日また記録します)`);
    run.child.kill('SIGTERM');
    return 1;
  }
  if (result !== 0) console.log(`::warning title=${run.script ?? 'new-arrivals'}::記録が失敗しました(終了コード ${result})。価格の記録は続けています`);
  return result;
}

// 公開ページの最初の表示用の「軽いデータ」(site_snapshot)を作り直す。中身はDBの関数
// refresh_site_snapshot()(migration 0022)が price_events と price_change_points から作る。
async function refreshSiteSnapshot() {
  if (!supabase) return;
  const started = Date.now();
  const { data, error } = await supabase.rpc('refresh_site_snapshot');
  if (error) throw new Error(error.message);
  console.log(`site_snapshot: 価格の記録 ${data?.events ?? '?'}行・変化点 ${data?.older ?? '?'}行を ${((Date.now() - started) / 1000).toFixed(1)}秒で作り直した(最新 ${data?.latest_scraped_at ?? '?'})`);
}

async function main() {
  if (DEBUG_URL) {
    const token = DEBUG_URL.trim();
    if (token === LINES_BACKFILL_TOKEN || token === `${LINES_BACKFILL_TOKEN}-dry`) {
      // 記録済みの全商品について、タグに載らないコラボを詳細から探して補う。
      await recordLinesFromDetails(await fetchAllEventProductIds(), { dryRun: token.endsWith('-dry') });
      return;
    }
    if (token === CATEGORY_BACKFILL_TOKEN || token === `${CATEGORY_BACKFILL_TOKEN}-dry`) {
      // 記録済みの全商品のカテゴリを、公式の分類で付け直す。
      await backfillOfficialCategories(await loadSources(), { dryRun: token.endsWith('-dry') });
      // 記録のカテゴリを書き換えたので、公開ページの軽いデータも作り直す(古いカテゴリのまま残さない)。
      if (!token.endsWith('-dry')) await refreshSiteSnapshot();
      return;
    }
    if (token === 'lines-dry') {
      // ライン記録だけを、DBに書かずに試す(ログでライン名と件数を確認する用)。
      await recordProductLines(await loadSources(), { dryRun: true });
      return;
    }
    if (token === ATTRIBUTES_BACKFILL_TOKEN || token === `${ATTRIBUTES_BACKFILL_TOKEN}-dry`) {
      // 記録済みの商品の属性をまとめて埋める。上限に達したら、もう一度実行すれば続きから。
      await recordProductAttributes(await fetchAllEventProductIds(), {
        maxProducts: token.endsWith('-dry') ? 20 : 5000,
        maxMs: 24 * 60_000,
        dryRun: token.endsWith('-dry'),
      });
      return;
    }
    if (token === MUSE_EXPORT_TOKEN) {
      await exportForMuse();
      return;
    }
    // 軽いデータ(site_snapshot)だけを作り直す。巡回の最後と同じ処理(失敗したら実行を失敗にする)。
    if (token === 'site-snapshot') {
      await refreshSiteSnapshot();
      return;
    }
    if (token === DETAIL_SHAPE_PROBE_TOKEN) {
      await probeDetailShape();
      return;
    }
    // 新作の記録(new-arrivals.mjs)だけを動かす。-dry は書き込まずに件数だけ出す。
    if (token === 'new-arrivals' || token === 'new-arrivals-dry') {
      const code = await waitNewArrivals(startNewArrivals({ dryRun: token.endsWith('-dry') }), 20 * 60 * 1000);
      if (code !== 0) process.exitCode = 1;
      return;
    }
    // コラボの発売日(collab-news.mjs)だけを動かす。-dry は書き込まずに中身を出す。
    if (token === 'collab-news' || token === 'collab-news-dry') {
      const code = await waitNewArrivals(startNewArrivals({ dryRun: token.endsWith('-dry'), script: 'collab-news.mjs' }), 10 * 60 * 1000);
      if (code !== 0) process.exitCode = 1;
      return;
    }
    if (token === NEW_ARRIVALS_PROBE_TOKEN) {
      await probeNewArrivals();
      return;
    }
    if (token === SEARCH_SHAPE_PROBE_TOKEN) {
      await probeSearchShape();
      return;
    }
    if (token === CLEANUP_REVISIT_TOKEN) {
      await cleanupRevisitTestRows();
      await refreshSiteSnapshot(); // 記録を消したので、軽いデータも作り直す
      return;
    }
    if (token === DRY_RUN_TOKEN) {
      await dryRunSources(await loadSources());
      return;
    }
    if (token === DASHBOARD_PROBE_TOKEN) {
      await probeDashboardQuery();
      return;
    }
    if (token === GENDER_LABEL_PROBE_TOKEN) {
      await probeGenderLabels();
      return;
    }
    if (token === GENDER_PROBE_TOKEN) {
      await probeGenderIds();
      return;
    }
    await withBrowser(async (browser) => {
      if (token === API_PROBE_TOKEN) await probeApis(browser);
      else if (token === COLLAB_PROBE_TOKEN) await probeCollabPages(browser);
      else await debugProducts(browser, DEBUG_URL);
    });
    return;
  }

  const sources = await loadSources();
  if (sources.length === 0) {
    console.log('No sources configured in config/sources.json — nothing to scrape.');
    return;
  }

  // 新作の記録は並行で始め、価格の巡回の最後に終わりを待つ。
  const newArrivalsRun = startNewArrivals();
  // コラボの発売日(ニュースの見出し)も並行で記録する。
  const collabNewsRun = startNewArrivals({ script: 'collab-news.mjs' });

  const totals = { discovered: 0, recorded: 0, priceChanged: 0, skipped: 0, failed: 0, emptySources: [] };
  // Shared across every source in this run — see recordExtractedProduct for why.
  const productRunState = new Map();

  // カテゴリを公式の分類から決めるための対応表。失敗しても巡回は続ける(前回の分類・
  // パンくず・商品名の順で決まる)。
  try {
    officialCategoryIndex = await buildOfficialCategoryIndex(sources);
  } catch (err) {
    console.log(`::warning title=official-category::公式タグの取得に失敗: ${err?.message ?? err}`);
  }

  for (const source of sources) {
    const result = await processSource(source, productRunState);
    totals.discovered += result.discovered;
    totals.recorded += result.recorded;
    totals.priceChanged += result.priceChanged;
    totals.skipped += result.skipped;
    totals.failed += result.failed;
    // allowEmpty: そのソースが0件でも正常(例: GU キッズの期間限定は該当商品が無い
    // 時期が長い)。毎回ジョブが赤くなると、本当の失敗に気づけなくなる。
    if (result.discovered === 0 && !source.allowEmpty) totals.emptySources.push(source.id);
  }

  logCategorySources();

  // 一覧から外れた既知商品の値上げ確認。失敗しても巡回全体は成功扱いにする
  // (本体の記録はもう済んでいるため)。
  try {
    await revisitKnownProducts(productRunState);
  } catch (err) {
    console.log(`[revisit] 失敗: ${err?.message ?? err}`);
  }

  // 値下げ前の通常価格の記録。表(regular_prices)がまだ無い、通信が失敗したなど
  // でも巡回全体は成功扱いにする(本体の記録はもう済んでいるため)。
  try {
    await recordRegularPrices(sources, productRunState, totals.emptySources);
  } catch (err) {
    console.log(`::warning title=regular-prices::通常価格の記録に失敗: ${err?.message ?? err}`);
  }

  // コラボ・特別ラインの記録。表(product_lines)がまだ無い、通信が失敗したなどでも
  // 巡回全体は成功扱いにする。
  try {
    await recordProductLines(sources);
  } catch (err) {
    console.log(`::warning title=product-lines::ライン記録に失敗: ${err?.message ?? err}`);
  }

  // タグに載らないコラボ商品を、今日初めて記録した商品の詳細から補う。失敗しても成功扱い。
  try {
    const newIds = [...productRunState].filter(([, st]) => st.isNewProduct).map(([id]) => id);
    await recordLinesFromDetails(newIds);
  } catch (err) {
    console.log(`::warning title=product-lines-detail::詳細からのライン記録に失敗: ${err?.message ?? err}`);
  }

  // 公式の属性(素材・形・色)。まだ記録の無い商品だけ。失敗しても巡回全体は成功扱い。
  try {
    await recordProductAttributes([...productRunState.keys()]);
  } catch (err) {
    console.log(`::warning title=product-attributes::属性の記録に失敗: ${err?.message ?? err}`);
  }

  // 販売場所の制限(一部店舗・オンライン限定)の記録。失敗しても巡回全体は成功扱い。
  try {
    await recordProductFlags(sources);
  } catch (err) {
    console.log(`::warning title=product-flags::フラグ記録に失敗: ${err?.message ?? err}`);
  }

  // Muse 向けの値下げ履歴の書き出し(全部の記録を終えた後)。失敗しても巡回全体は成功扱い。
  try {
    await exportForMuse();
  } catch (err) {
    console.log(`::warning title=muse-export::書き出しに失敗: ${err?.message ?? err}`);
  }

  // 公開ページの最初の表示用の「軽いデータ」(site_snapshot)を作り直す(migration 0022)。
  // 価格の記録を全部書き終えた後に呼ぶ。失敗しても公開ページは表から読むので、巡回全体は成功扱い。
  try {
    await refreshSiteSnapshot();
  } catch (err) {
    console.log(`::warning title=site-snapshot::軽いデータの作り直しに失敗: ${err?.message ?? err}`);
  }

  // 新しい期間限定・値下げが始まった日は、Muse宛ての確認依頼を shared/notes.md に足す(muse-notify.mjs)。
  // 失敗しても巡回全体は成功扱い。
  try {
    await notifyMuse(supabase);
  } catch (err) {
    console.log(`::warning title=muse-notify::Museへの確認依頼の追加に失敗: ${err?.message ?? err}`);
  }

  await waitNewArrivals(newArrivalsRun, 8 * 60 * 1000);
  await waitNewArrivals(collabNewsRun, 3 * 60 * 1000);

  console.log(
    `Done. ${totals.discovered} discovered, ${totals.recorded} recorded ` +
      `(${totals.priceChanged} with a price change), ${totals.skipped} skipped as duplicates, ${totals.failed} failed.`
  );

  // A source that discovers nothing is not a "successful run with fewer
  // products" — it means that brand/gender vanished from the dashboard
  // without anything failing. Name them and fail the job, so it is noticed
  // the same day rather than whenever someone happens to look.
  if (totals.emptySources.length > 0) {
    console.error(
      `!! 1件も発見できなかったソース: ${totals.emptySources.join(', ')} — ` +
        'そのブランド/性別は今回まったく更新されていません。'
    );
    process.exitCode = 1;
  }

  if (totals.discovered > 0 && totals.failed === totals.discovered) {
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error(`fatal: ${err.stack || err.message}`);
    process.exitCode = 1;
  })
  .finally(() => {
    // Playwright/Chromium can occasionally leave a stray handle open even
    // after browser.close() resolves, which would otherwise keep the Node
    // process (and the CI job) alive indefinitely. Force a clean exit.
    process.exit(process.exitCode ?? 0);
  });
