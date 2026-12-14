-- コラボの発売日(ニュースの見出しから読んだもの)。
--
-- 特別コラボ(UNIQLO : C、JW ANDERSON、GU×ジョジョ など)の発売日は、公式の新作欄より前に
-- ニュースや公式発表で出る。公式ニュース・特集ページは巡回の環境からは 403 で開けないため、
-- ニュース検索(Google ニュースの RSS)の見出しに書かれた発売日を記録する(2026-12-14に確認)。
-- 見出しに日付が無いものは記録しない(推定で埋めない)。
-- 1つのコラボで発売日が複数あるとき(第1弾・第2弾など)は、日付ごとに1行。
create table if not exists public.collab_news (
  brand text not null check (brand in ('uniqlo', 'gu')),
  collab_key text not null,
  collab_label text not null,
  release_date date not null,
  -- 商品と結ぶための文字。ライン名(product_lines)と一致、または商品名に含まれるもの。
  match_lines text[] not null default '{}',
  match_names text[] not null default '{}',
  -- 根拠にした記事(新しい順に最大8件): [{title, source, url, published_at}]
  articles jsonb not null default '[]'::jsonb,
  article_count integer not null default 0,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  primary key (brand, collab_key, release_date)
);

alter table public.collab_news enable row level security;

drop policy if exists "Public read access" on public.collab_news;
create policy "Public read access"
  on public.collab_news
  for select
  to anon
  using (true);
