-- price_change_points: price_events から「価格・区分・定価欄のどれかが直前の行と変わった行」だけを
-- 残したビュー。
--
-- 画面は表示を速くするため price_events を直近35日分しか読まない。そのため、
-- 35日より前に値下げした商品は、古い段階が数に入らず「1段階目」と表示されていた
-- (Issue #121: GU チェックバルマカーンコートは 4,990円(10/19)→2,990円(11/3)の
-- 2段階目なのに1段階目と出た)。また、値下げ前の価格(期間限定時の定価欄など)も
-- 窓の外に落ちて、元の値段を出せなかった。
--
-- スクレイパーは価格が動かなくても毎回1行書くので、価格も区分も変わらない行は
-- 直前の行の写しにすぎない。それを落としても、画面の段階計算(区分で絞ってから
-- 同じ価格の連続をまとめる)の結果は変わらない。全期間でも数千行に収まるので、
-- 画面は35日より前の分だけをこのビューから読んで補う。
--
-- security_invoker で、読む人の権限(price_events の公開読み取りポリシー)をそのまま使う。

create or replace view public.price_change_points
with (security_invoker = true) as
select product_id, event_type, price, list_price, currency, scraped_at
from (
  select
    product_id, event_type, price, list_price, currency, scraped_at,
    lag(price) over w as prev_price,
    lag(event_type) over w as prev_event_type,
    lag(list_price) over w as prev_list_price
  from public.price_events
  window w as (partition by product_id order by scraped_at)
) t
where prev_price is null
   or prev_price <> price
   or prev_event_type <> event_type
   or prev_list_price is distinct from list_price;

grant select on public.price_change_points to anon, authenticated;
