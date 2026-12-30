# workflows-pending

ClaudeのGitHub接続はワークフロー(.github/workflows/)を書き込めないため、置き先のファイルをここに置いています。
各ファイルの1行目の「置き先」に、中身をそのまま同じ名前でコピーしてmainへコミットしてください(Issueで依頼)。
置いたあとは、ここの同名ファイルは消して構いません。

- page-check.yml → .github/workflows/page-check.yml(公開ページの実物点検、問題があれば to-claude のIssue)

2026-12-30: check.yml は .github/workflows/ に配置済み(中身は同じ)のため、ここから消しました。page-check.yml は、置かれた版が手動だけの別物だったため、ここの版(自動で走る・失敗時に to-claude Issue)への差し替え待ちです(Issue #171)。
