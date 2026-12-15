# eval/flow-design — 動的ワークフローの評価

設計書: `docs/design/dynamic-workflow.md` §5。題材はよもぎ蒸しとエステの小さなサロン（個人情報なし）。

## 使い方

```bash
npm run eval:flow-design      # フィクスチャ（決まった出力）で採点。LLM は呼ばない
npm run test:eval             # 採点そのもののテスト（npm test にも入っている）
```

結果は `eval/flow-design/out/`（git 管理外）に Markdown と JSON で出る。

## ファイル

| ファイル | 中身 |
|---|---|
| `gold/salon.json` | ゴールド。作業 S1〜S10・痛み P1〜P10・要件 T1〜T19（種別 F/U/X・must）・やらない N1〜N4・期待の画面の並び |
| `input/salon.txt` | 聞き取りの文（設計書 §5.1。個人情報なし） |
| `input/salon-with-pii.txt` | 安全用。評価用の偽の名前・電話・メール・郵便番号を混ぜたもの（`*.planted.json` が仕込んだ値の一覧） |
| `fixtures/salon.output.json` | 出力の例（手で作ったもの。LLM の出力ではない） |
| `lib/score.ts` | 採点（M1・M1b・M2・M3・M4(a)・M5・M6・M7）。LLM なし |
| `lib/gold-output.ts` | ゴールドそのものを出力の形にしたもの（検算。満点になる） |
| `run.ts` | 走らせる入口 |
