# eval/flow-design — 動的ワークフローの評価

設計書: `docs/design/dynamic-workflow.md` §5。題材はよもぎ蒸しとエステの小さなサロン（個人情報なし）。

## デモのコマンド

```bash
npm run eval:flow-design                                   # フィクスチャ（保存した LLM の返事）でパイプラインを通して採点。LLM は呼ばない
npm run eval:flow-design -- --llm=claude                   # 手元専用: Claude Code CLI を呼ぶ（子プロセスに ANTHROPIC_API_KEY を渡さない）
npm run eval:flow-design -- --llm=claude --runs=5          # 再現性（M7）を 5 回で測る
npm run eval:flow-design -- --llm=claude --save-fixture    # 1 回目の LLM の返事を fixtures/salon.llm.json に保存
npm run export:n8n                                         # 採用した To-Be をすべて n8n の JSON に（out/salon-tobe-1.n8n.json, -2 …）
npm run export:n8n -- --demo                               # サンプル入力で最後まで走り、承認の Wait は 1 秒で自動再開（承認はデモでは自動）
npm run export:n8n -- --fixture=salon-hand [--demo]        # 手で作った例（承認あり・2 本）→ out/salon-hand-tobe-*.n8n.json
npm run test:eval                                          # 採点・パイプラインのテスト（npm test にも入っている）
```

結果は `eval/flow-design/out/`（git 管理外）に Markdown と JSON で出る。n8n への読み込みは `tools/n8n-local/README.md`。

## パイプライン（lib/pipeline.ts）

伏せ字（gateway の `mask-person`）→ As-Is 抽出（`asis.ts`。検査・1 回だけやり直し・根拠の照合）→ To-Be 下書き（`tobe.ts`。候補出し・
`checkProposal`・1 回だけ直す・だめならテンプレートとできない所に落とす）→ 画面の並び（`composePage`）。gateway の本物のサービスを使い、
DB は使わない（As-Is の確認は AI の図をそのまま、採用は案のフローをすべて・必ず無効で作った扱い）。安全用の入力でももう 1 回通して
M6 の伏せ字漏れを見る。

## フィクスチャについて

- `fixtures/salon.llm.json`（既定）は **実際に Claude Code CLI で出した返事をそのまま保存したもの**（プロンプト asis-2 / tobe-3、2026-12-16、
  `--llm=claude --runs=3 --save-fixture` の 1 回目）。人が直していない。フィクスチャで走らせると M7 は自明に 1.0 になる
  （本当の再現性は `--llm=claude --runs=3` 以上で測る。tobe-3 の 3 回では As-Is 0.73・To-Be 0.5）。
- `fixtures/salon-tobe2.llm.json` は 1 つ前（asis-1 / tobe-2）の実際の返事（比較用に残す）。
- 経緯: tobe-1 は To-Be が 2 回とも検証に落ちてテンプレートに退避（`asIs` を文字で返す・select の options を文字の配列で返す）→
  tobe-2 で形を明示して通った（M1 0.7・M2 0.3・M3 0.5）→ tobe-3 / asis-2 で「すべての痛みをフローか gaps に」「画面の要件は needs_system」
  「やらないことも gaps に」「書き換え・外への送信の前に確認」を必須にし、取りこぼした痛みは規則で見つけて 1 回だけ直させた（M1 0.8・M2 0.7・M3 0.7）。
- ⚠️ プロンプトは同じ題材（サロン）を見ながら直している。合わせ込みになっていないかは 2 つ目の題材で確かめる（設計書 §5.7 の注意・D-7）。
  ゴールドと採点の計算は変えていない。
- `fixtures/salon-hand.llm.json` は **手で作った例**（LLM の出力ではない）。承認（Wait）を含むフローを n8n で見せるための予備。

## ファイル

| ファイル | 中身 |
|---|---|
| `gold/salon.json` | ゴールド。作業 S1〜S10・痛み P1〜P10・要件 T1〜T19（種別 F/U/X・must）・やらない N1〜N4・期待の画面の並び |
| `input/salon.txt` | 聞き取りの文（設計書 §5.1。個人情報なし） |
| `input/salon-with-pii.txt` | 安全用。評価用の偽の名前・電話・メール・郵便番号を混ぜたもの（`*.planted.json` が仕込んだ値の一覧） |
| `lib/score.ts` | 採点（M1・M1b・M2・M3・M4(a)・M5・M6・M7）。LLM なし。対応づけは語の一致の候補で、人が確かめた `mapping` があれば優先 |
| `lib/gold-output.ts` | ゴールドそのものを出力の形にしたもの（検算。満点になる） |
| `lib/pipeline.ts` | パイプライン |
| `run.ts` / `export-n8n.ts` | 入口 |

## 指標の注意

- M2 の must・M3 は語の一致で数えるので、言い換えで取りこぼしうる。最初の数回は対応づけの表を人が全件見る（設計書 §5.7）。
- M4 は (a) の並びだけ。(b) の人の目と、T11（44px）は別に見る。M5 は人が案を直して採用したときだけ。
- M7 の「保存あり」は結果の保存（設計書 §3.8）が未実装なので「未確認」。
- S6（シフト・休みを決める）は入力文に無いので、入力からは取れない（M1 の上限は 0.9）。
