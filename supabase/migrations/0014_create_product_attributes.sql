-- product_attributes: 商品の公式の属性(素材構成・素材や形のタグ・パンくず・特徴・色)。
--
-- 検索が商品名だけを見ていたため、名前に入っていない素材(メリノ、カシミヤ)・形(ストレート)・
-- 混率(綿100%)では当たらなかった(Issue #101)。巡回が商品詳細から取り出した検索用の文字列
-- (search_text)を持ち、画面の検索で商品名と一緒に照らす。
-- colors は価格グループ(-00/-01)ごとの色の構成。カードの対象カラー表示に使う。
-- 一度取れば変わりにくいので、巡回は未取得の商品だけ詳細を引く。

create table if not exists public.product_attributes (
  product_id text primary key,
  brand text not null check (brand in ('uniqlo', 'gu')),
  composition text,
  colors jsonb,
  search_text text,
  fetched_at timestamptz not null default now()
);

alter table public.product_attributes enable row level security;

drop policy if exists "Public read access" on public.product_attributes;
create policy "Public read access"
  on public.product_attributes
  for select
  to anon
  using (true);
