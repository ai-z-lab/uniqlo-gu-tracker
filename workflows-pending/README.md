# workflows-pending

ClaudeのGitHub接続はワークフロー(.github/workflows/)を書き込めないため、置き先のファイルをここに置いています。
各ファイルの1行目の「置き先」に、中身をそのまま同じ名前でコピーしてmainへコミットしてください(Issueで依頼)。
置いたあとは、ここの同名ファイルは消して構いません。

- check.yml → .github/workflows/check.yml(PR・mainへの反映ごとのテスト)
- page-check.yml → .github/workflows/page-check.yml(公開ページの実物点検、問題があれば to-claude のIssue)
