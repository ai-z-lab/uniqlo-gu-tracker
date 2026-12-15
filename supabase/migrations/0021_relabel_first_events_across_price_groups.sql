-- 価格グループ(/00・/01)をまたいで「初値下げ」「初期間限定」を付け直す(Issue #132)。
--
-- product_id は価格グループごとに別なので、同じ商品の一部の色・サイズが新しい
-- グループ(例: /01)に分かれて値下げされると、そのグループの最初の行が
-- 'first_markdown' になっていた。商品としては、前日までに別グループで値下げ
-- されていれば2段階目以降なので、ふつうの 'markdown' に直す。期間限定も同じ。
--
-- 判定は docs/price-groups.mjs の firstRowsToRelabel と同じ:
--   同じ商品(末尾の -00 / -01 を除いた id)の別グループに、同じ種類
--   (値下げ／期間限定)の記録が、この行の日(日本時間)より前の日にある。
-- 同じ日に2つのグループが同時に現れた新商品は、どちらも初値下げのまま。
-- 巡回(scripts/scrape.mjs)も同じ判定で書くので、この直しは一度きり。

with groups as (
  select
    regexp_replace(product_id, '-\d{2}$', '') as base,
    product_id,
    case when event_type in ('first_limited', 'limited') then 'limited' else 'markdown' end as family,
    min((scraped_at at time zone 'Asia/Tokyo')::date) as first_day
  from price_events
  where event_type in ('first_markdown', 'markdown', 'first_limited', 'limited')
  group by 1, 2, 3
),
targets as (
  select e.id
  from price_events e
  where e.event_type in ('first_markdown', 'first_limited')
    and exists (
      select 1
      from groups g
      where g.base = regexp_replace(e.product_id, '-\d{2}$', '')
        and g.product_id <> e.product_id
        and g.family = case when e.event_type = 'first_limited' then 'limited' else 'markdown' end
        and g.first_day < (e.scraped_at at time zone 'Asia/Tokyo')::date
    )
)
update price_events e
set event_type = case when e.event_type = 'first_limited' then 'limited' else 'markdown' end
from targets t
where e.id = t.id;
