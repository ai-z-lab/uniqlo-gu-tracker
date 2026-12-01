-- price_events に「値下げ・期間限定の対象範囲」を足す。
--
-- 公式の l2s API は、値下げ価格を専用の価格グループに載せ、対象が商品の一部のときは
-- priceFlags に colorSizeLimitedPrice(一部色サイズ対象)を付ける。巡回はこれまで
-- 範囲を保存していなかったので、全色全サイズの値下げと「2色だけ」「XXL以上だけ」の
-- 値下げが同じに見えていた。
--
--   scope_kind   all(全色全サイズ) / color(一部の色) / size(一部のサイズ) / color_size(両方一部)
--                NULL は「判定できなかった・この列を足す前の行」で、全色全サイズとは別の意味。
--   scope_detail 対象の色・サイズと、商品全体の色数・サイズ数(kind が all のときは NULL)
--                { colors:[{code,name}], sizes:[{code,name}], total_colors, total_sizes }
--
-- 過去の行は埋めない(当時の全体SKUは残っていないため、推測で埋めない)。

alter table public.price_events
  add column if not exists scope_kind text
    check (scope_kind in ('all', 'color', 'size', 'color_size')),
  add column if not exists scope_detail jsonb;
