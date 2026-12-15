# tools/n8n-local — 発表用のローカル n8n

FLOW のフロー定義（DSL が正本）を n8n のワークフローに書き出して、動きを見せるためのローカルの n8n。
**大学の発表用（非商用）**。**Work IQ とは無関係**（別のコンテナ・別のボリューム `flow-n8n-data`・別のポート 5679）。
FLOW 本体（gateway の実行経路）は n8n を使わない。ここは書き出した写しを読み込んで眺める・試すだけ。

## 起動（Mac で 1 コマンド）

```bash
# Docker がある
docker compose -f tools/n8n-local/docker-compose.yml up -d

# Docker が無い（Node と npx で起動。127.0.0.1 だけで待つ）
./tools/n8n-local/start.sh
```

http://localhost:5679 を開き、初回はオーナーのアカウントを画面で作る（パスワードなどの秘密の値はこのリポジトリに書かない）。

止める: `docker compose -f tools/n8n-local/docker-compose.yml down`（データはボリュームに残る）または `./tools/n8n-local/stop.sh`。
npx の n8n は Node の版に左右される（n8n が対応する LTS の Node で動かす）。うまく動かなければ Docker を使う。

## サロンの To-Be を読み込む

```bash
npm run export:n8n             # eval/flow-design/out/salon-tobe-1.n8n.json, -2 …（Claude が出した採用案すべて。承認で止まる）
npm run export:n8n -- --demo   # eval/flow-design/out/salon-tobe-1.demo.n8n.json …（フォームの代わりにサンプル入力で走り、承認はデモでは自動・1 秒で再開）
npm run export:n8n -- --fixture=salon-hand --demo   # 手で作った例（承認の Wait あり）→ out/salon-hand-tobe-*.n8n.json
```

1. n8n の画面で Workflows → 右上の「…」→ **Import from File** → 上の JSON を選ぶ
2. 「Execute workflow」で試す（フォームのきっかけはテスト用のフォームが開く）
3. 承認（Wait）で止まったら、そのノードの実行結果に出る再開 URL（`$execution.resumeUrl`）に POST すると続きが動く。
   `--demo` 版は 1 秒後に自動で進む（承認はデモでは自動）

## 書き出しの決まり（packages/shared-types/src/flow-export-n8n.ts）

| FLOW | n8n |
|---|---|
| きっかけ（手動・定期・フォーム） | Manual Trigger・Schedule Trigger・Form Trigger |
| AI | Code（固定の下書き文を返すスタブ。本物の LLM は呼ばない） |
| 値の受け渡し `{{ node.key }}` | n8n の式 `={{ $('<ノード名>').item.json.key }}`（`run.date` は `$now`、`run.id` は `$execution.id`） |
| 確認（人の承認） | Wait（承認 URL で再開）。外へ送るノードの直前に確認が無ければ「送る前の承認」を足す |
| データ | Set（スタブ。FLOW の DB には触れない） |
| 部品・送信（Slack・メール・LINE） | Code（"[stub] 送信したことにする" を返すだけ。外へは送らない） |
| 分岐 | IF（スタブで常に yes） |
| 出力（ページ・成果物） | Set |

HTTP Request・Slack・Gmail などの本物の連携ノードは出さない（テストで固定）。資格情報（credentials）も入れない。

既定の案（`salon-tobe-*.n8n.json`）は Claude が実際に出したもの（2 本。うち「施術カルテの記録」に承認の Wait がある）。`--demo` 版は「Execute workflow」だけで最後まで走る（フォームの代わりに架空の値の「サンプル入力」）。`salon-hand` は手で作った例。
