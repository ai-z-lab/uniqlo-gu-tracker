-- price_events に商品写真のURLを足す。
--
-- 公式の一覧APIの項目(images.main)に色ごとの商品写真があり、巡回はこれまで
-- 保存していなかった。代表色(representative.color)の写真を記録し、画面のカードに出す。
-- NULL は「この列を足す前の行」または「写真が取れなかった」。
-- 過去の行は埋めない(次の巡回から、その日の行に入る)。

alter table public.price_events
  add column if not exists image_url text;
