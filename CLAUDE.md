# UNIQLO/GU価格トラッカー 作業ルール

このリポジトリを変更する作業（定期タスク・手動どちらも）は、次を守る。

## Museへのチェック依頼（更新のたびに必須）
- 公開ページ（docs/）、巡回・書き出し（scripts/ のテスト以外）、DB（supabase/、migrate.mjs）、設定（config/）を変えるPRには、同じPRで `shared/notes.md` の末尾にMuse宛ての確認依頼を追記する。IssueのコメントだけではMuseに届かない（12/22〜12/27の6件がIssueのコメントだけで閉じられ、Museの確認が12/17で止まっていた。2026-12-29）。
- 形は `## YYYY-MM-DD / Claude → Muse / 確認依頼：<件名>`。中身は、①変えたところ ②変えた内容 ③出典・根拠 ④Museに見てほしい点（公開ページのどこで何が見えればよいか） ⑤状態：未対応。
- Museの `to-claude` Issueを直したときも同じ。Issueには結果をコメントしてよいが、閉じるのはMuseの確認結果が `shared/notes.md` に返ってから（Museが閉じてもよい）。
- 巡回の新しい期間限定・値下げ（臨時の入れ替えも）は、`scripts/muse-notify.mjs` が巡回の最後に `shared/notes.md` へ自動で確認依頼を書く（見出し「巡回（自動） → Muse」）。
- `scripts/muse-request.test.mjs` が、mainとの差分に対象のファイルがあるのに確認依頼が無いと失敗する。

## ChatGPTへの共有
- アプリの変更をマージしたら、ai-editorial-desk の `desk/status.md` の「アプリの更新」に日付つき1行（何を変えたか・PR番号・Museへの確認依頼を出したか）を足す。

## 変更の検証（必須）
- マージ前に `cd scripts && node --test` を通す。
- 公開ページの実物点検は `scripts/page-check.mjs`（`cd scripts && node page-check.mjs`、Playwright）。キャッシュを避けてスマホ幅で開き、Museのチラシが全部取り込まれているか、期間限定予想が小物以外「その他」に落ちていないか、始まる前の予想を消していないか・終わった予想を出していないか、はみ出し・エラーが無いかを見る。自動で毎回走らせるワークフロー（check.yml・page-check.yml）は、ClaudeのGitHub権限ではワークフローを追加できないため、中身を `workflows-pending/` に置き、.github/workflows/ への配置をMuseに依頼（2026-12-30）。
- カテゴリの規則は `docs/category-rules.mjs` の1つだけ（巡回と公開ページの期間限定予想が共用）。公開ページ側に規則の写しを作らない（Issue #167）。
- 次の作業の前に `shared/notes.md` を読み、Museの未対応の依頼や指摘があれば先に対応する。
