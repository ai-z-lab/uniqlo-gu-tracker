-- price_change_points に scope_kind・scope_detail(一部の色・サイズだけの値下げなど)を足す。
--
-- 「新作」タブで、発売から値下げまでの日数を数えるとき、一部の色だけの値下げは
-- 発売した色が含まれるときだけ数える。35日より前の行にもこの列が要る(PR #130)。
-- 範囲(在庫のサイズ)は毎日のように変わるので、「変わった行」の判定には使わない。
-- 列は末尾に足すだけなので create or replace で置き換えられる。

create or replace view public.price_change_points
with (security_invoker = true) as
select product_id, event_type, price, list_price, currency, scraped_at,
       limited_price_end_date, product_name, brand, gender, category, url,
       price_type, scope_kind, scope_detail
from (
  select
    product_id, event_type, price, list_price, currency, scraped_at,
    limited_price_end_date, product_name, brand, gender, category, url, price_type,
    scope_kind, scope_detail,
    lag(price) over w as prev_price,
    lag(event_type) over w as prev_event_type,
    lag(list_price) over w as prev_list_price,
    lag(limited_price_end_date) over w as prev_end_date,
    lag(price_type) over w as prev_price_type,
    lead(price) over w as next_price,
    lead(event_type) over w as next_event_type,
    lead(list_price) over w as next_list_price,
    lead(limited_price_end_date) over w as next_end_date,
    lead(price_type) over w as next_price_type
  from public.price_events
  window w as (partition by product_id order by scraped_at)
) t
where prev_price is null
   or prev_price <> price
   or prev_event_type <> event_type
   or prev_list_price is distinct from list_price
   or prev_end_date is distinct from limited_price_end_date
   or prev_price_type is distinct from price_type
   or next_price is null
   or next_price <> price
   or next_event_type <> event_type
   or next_list_price is distinct from list_price
   or next_end_date is distinct from limited_price_end_date
   or next_price_type is distinct from price_type;

grant select on public.price_change_points to anon, authenticated;
