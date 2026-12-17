-- #137: 公開(anon/authenticated)からの書き込み系権限を外す多重防御。
-- 全テーブルはRLS有効＋「Public read access」(SELECTのみ)で、書き込みはRLSで拒否済み。
-- そのうえで GRANT 自体も SELECT だけに絞る（TRUNCATE等はRLSの対象外のため）。
-- スクレイパーは service_role（RLSも権限もバイパス）なので影響なし。
revoke insert, update, delete, truncate, references, trigger
  on all tables in schema public from anon, authenticated;
-- 内部の移行管理テーブルは公開から一切見せない
revoke all on public.schema_migrations from anon, authenticated;
-- 今後作るテーブルも同じ既定（書き込み権限を付けない）
alter default privileges in schema public
  revoke insert, update, delete, truncate, references, trigger on tables from anon, authenticated;
