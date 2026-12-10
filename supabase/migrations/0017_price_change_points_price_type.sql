-- price_change_points に price_type(会員価格・再値下げなど)を足す。
--
-- 画面は、GU のまとめ買い(会員価格の一覧に1点の価格が定価のまま載る)の行で、
-- 前より安くなったものを値下げとして読み替える(Issue #124)。まとめ買いの行は
-- price_type = 'member' で見分けるので、35日より前の行にもこの列が要る。
-- 種類が変わった行も「変わった行」に数える。列は末尾に足すだけなので
-- create or replace で置き換えられる。

create or replace view public.price_change_points
with (security_invoker = true) as
select product_id, event_type, price, list_price, currency, scraped_at,
       limited_price_end_date, product_name, brand, gender, category, url,
       price_type
from (
  select
    product_id, event_type, price, list_price, currency, scraped_at,
    limited_price_end_date, product_name, brand, gender, category, url, price_type,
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
