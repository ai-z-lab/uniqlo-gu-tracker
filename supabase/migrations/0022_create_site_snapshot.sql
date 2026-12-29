-- 公開ページの最初の表示を速くするための「軽いデータ」(2026-12-29)。
--
-- 公開ページは、直近35日の price_events(約3.9万行・JSONで約23MB)と、それより前の変化点
-- (price_change_points)を1,000行ずつ読んでいて、一覧が出るまで約8秒かかっていた。
-- 巡回の最後に refresh_site_snapshot() を呼び、同じ中身を1行にまとめて置く:
--   - 商品名・ブランド・性別・カテゴリ・URL・画像は、同じ組み合わせを1回だけ持ち、行からは番号で指す
--   - 対象範囲(scope_detail)も同じものは1回だけ
--   - 行は列名なしの配列
-- 中身は price_events / price_change_points と同じ(並びも同じ)。公開ページは、この行の
-- latest_scraped_at が price_events の最新と同じときだけ使い、違えば(巡回中・作り損ね)今までどおり表から読む。
--
-- 公開ページは「いま−35日」で区切るので、作ってから時間が経っても区切りを動かせるように、
-- 価格の記録は36日分、変化点は「作った時刻−33日」より前を持つ(作ってから2日以内なら、公開ページ側で
-- いまの区切りに切り直せば、表から読んだのと同じになる)。

create table if not exists public.site_snapshot (
  id text primary key,
  built_at timestamptz not null default now(),
  events_since timestamptz not null,
  older_before timestamptz not null,
  latest_scraped_at timestamptz,
  events_count integer not null default 0,
  older_count integer not null default 0,
  payload json not null
);

alter table public.site_snapshot enable row level security;

drop policy if exists "Public read access" on public.site_snapshot;
create policy "Public read access"
  on public.site_snapshot
  for select
  to anon
  using (true);

-- 最新の記録の時刻を速く引く(公開ページが軽いデータの新しさを確かめるのに使う)。
create index if not exists price_events_scraped_at_idx on public.price_events (scraped_at desc);

create or replace function public.refresh_site_snapshot()
returns jsonb
language plpgsql
security invoker
set work_mem = '64MB'
set statement_timeout = '120s'
as $$
declare
  v_built timestamptz := now();
  v_events_since timestamptz := now() - interval '36 days';
  v_older_before timestamptz := now() - interval '33 days';
  v_latest timestamptz;
  v_events json;
  v_older json;
  v_events_count integer;
  v_older_count integer;
begin
  select max(scraped_at) into v_latest from public.price_events;

  -- 価格の記録(直近36日)。並びは公開ページと同じ scraped_at の新しい順。
  with ranked as materialized (
    select e.*,
           dense_rank() over (order by product_name, brand, gender, category, url, image_url) - 1 as mi,
           dense_rank() over (order by scope_detail) - 1 as si
    from public.price_events e
    where scraped_at >= v_events_since
  )
  select json_build_object(
           'm', coalesce((select json_agg(json_build_array(product_name, brand, gender, category, url, image_url) order by mi)
                          from (select distinct on (mi) mi, product_name, brand, gender, category, url, image_url from ranked order by mi) x), '[]'::json),
           's', coalesce((select json_agg(scope_detail order by si)
                          from (select distinct on (si) si, scope_detail from ranked order by si) y), '[]'::json),
           'r', coalesce((select json_agg(json_build_array(product_id, mi, event_type, price, list_price, currency, price_type,
                                                           stock_status, in_stock_size_count, scraped_at, limited_price_end_date, scope_kind, si)
                                          order by scraped_at desc, id)
                          from ranked), '[]'::json)
         ),
         (select count(*) from ranked)
    into v_events, v_events_count;

  -- それより前の変化点。並びは公開ページと同じ product_id・scraped_at の順。
  with ranked as materialized (
    select c.*,
           dense_rank() over (order by product_name, brand, gender, category) - 1 as mi,
           dense_rank() over (order by scope_detail) - 1 as si
    from public.price_change_points c
    where scraped_at < v_older_before
  )
  select json_build_object(
           'm', coalesce((select json_agg(json_build_array(product_name, brand, gender, category) order by mi)
                          from (select distinct on (mi) mi, product_name, brand, gender, category from ranked order by mi) x), '[]'::json),
           's', coalesce((select json_agg(scope_detail order by si)
                          from (select distinct on (si) si, scope_detail from ranked order by si) y), '[]'::json),
           'r', coalesce((select json_agg(json_build_array(product_id, mi, event_type, price, list_price, currency, price_type,
                                                           scraped_at, limited_price_end_date, scope_kind, si)
                                          order by product_id, scraped_at)
                          from ranked), '[]'::json)
         ),
         (select count(*) from ranked)
    into v_older, v_older_count;

  insert into public.site_snapshot (id, built_at, events_since, older_before, latest_scraped_at, events_count, older_count, payload)
  values ('main', v_built, v_events_since, v_older_before, v_latest, v_events_count, v_older_count,
          json_build_object('v', 1, 'events', v_events, 'older', v_older))
  on conflict (id) do update set
    built_at = excluded.built_at,
    events_since = excluded.events_since,
    older_before = excluded.older_before,
    latest_scraped_at = excluded.latest_scraped_at,
    events_count = excluded.events_count,
    older_count = excluded.older_count,
    payload = excluded.payload;

  return jsonb_build_object('built_at', v_built, 'latest_scraped_at', v_latest, 'events', v_events_count, 'older', v_older_count);
end;
$$;

-- 作り直しは巡回(service_role)だけ。誰でも呼べると重い計算を何度も走らせられるため。
revoke all on function public.refresh_site_snapshot() from public;
revoke all on function public.refresh_site_snapshot() from anon, authenticated;
grant execute on function public.refresh_site_snapshot() to service_role;
