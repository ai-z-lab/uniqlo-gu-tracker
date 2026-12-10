-- price_change_points を、期間で区切らずに全履歴を見る処理の共通の材料にする。
--
-- 0015 では値下げの段階と元の値段のためだけに作ったが、ほかにも期間で区切って
-- いた処理があった(本人の指摘: ユニクロは去年のモデルでも値下げする)。
-- - 画面: 期間限定の「何回目」・初めて期間限定になった日・定価のままの判定
--   (終了日 limited_price_end_date が要る)
-- - スクレイパー: 一覧から外れた商品の値上げ確認が直近60日の商品しか見ていなかった
--   (商品名・URL などが要る)
-- そのため、終了日の変化も「変わった行」に数え、商品の情報の列を後ろに足す。
-- 列は末尾に足すだけなので create or replace で置き換えられる。

create or replace view public.price_change_points
with (security_invoker = true) as
select product_id, event_type, price, list_price, currency, scraped_at,
       limited_price_end_date, product_name, brand, gender, category, url
from (
  select
    product_id, event_type, price, list_price, currency, scraped_at,
    limited_price_end_date, product_name, brand, gender, category, url,
    lag(price) over w as prev_price,
    lag(event_type) over w as prev_event_type,
    lag(list_price) over w as prev_list_price,
    lag(limited_price_end_date) over w as prev_end_date
  from public.price_events
  window w as (partition by product_id order by scraped_at)
) t
where prev_price is null
   or prev_price <> price
   or prev_event_type <> event_type
   or prev_list_price is distinct from list_price
   or prev_end_date is distinct from limited_price_end_date;

grant select on public.price_change_points to anon, authenticated;
