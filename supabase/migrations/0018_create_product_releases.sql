-- product_releases: 新作・新色・近日販売予定の記録(色ごとに1行)。
--
-- 「いつ発売されて、何日後に期間限定・値下げになったか」を見るため(本人の要望、2026-12-14)。
-- 巡回(new-arrivals.mjs)が毎朝、公式の一覧APIを「新作(salesStart)」「新色・新柄(newSKU)」
-- 「近日販売予定(comingSoon)」「先行販売(preSales)」「再販(reSale)」の印で引き、
-- 商品ごとの色・サイズの明細(l2s)から色ごとに書く。
--
-- 発売日の扱い(推定で埋めない):
--  - release_date / release_at: 公式データの「新作」「新色・新柄」「再販」の印の開始時刻。
--    サイトの「新作」表示はこの時刻から付く。分からなければ null のまま。
--  - release_period_label / release_month / release_period: 近日販売予定に公式が出している
--    「1月中旬販売予定」の月と上旬・中旬・下旬。日付ではないので release_date とは混ぜない。
--  - coming_soon_at: 近日販売予定の印に付いている時刻。画面には出ていない値で、
--    発売日と同じかどうかは未確認。発売後の release_at と照らして確かめるために残す。
-- first_price: 新作として初めて見たときの通常価格(ゲストの base)。出ていなければ null。
-- 古い商品の発売日は公式データに無い(2026-12-14に商品詳細を確認)ので、この表は
-- 2026-12-14 以降に新作・近日販売予定として見えた色だけを持つ。

create table if not exists public.product_releases (
  product_id text not null,
  color_code text not null,
  brand text not null check (brand in ('uniqlo', 'gu')),
  product_code text not null,
  item_code text,
  name text not null,
  color_name text,
  gender text,
  category text,
  official_category text,
  lines text,
  image_url text,
  sizes text[],
  release_kind text not null check (release_kind in ('new', 'new_color', 'resale', 'coming_soon', 'pre_sales')),
  release_date date,
  release_at timestamptz,
  release_period_label text,
  release_month date,
  release_period text check (release_period in ('上旬', '中旬', '下旬')),
  coming_soon_at timestamptz,
  coming_soon_first_seen_at timestamptz,
  pre_sales_at timestamptz,
  first_price integer,
  first_price_at timestamptz,
  on_sale boolean,
  online_only boolean,
  limited_store boolean,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  primary key (product_id, color_code)
);

create index if not exists product_releases_brand_idx on public.product_releases (brand, release_date);

alter table public.product_releases enable row level security;

drop policy if exists "Public read access" on public.product_releases;
create policy "Public read access"
  on public.product_releases
  for select
  to anon
  using (true);
