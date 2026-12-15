/**
 * サロンの To-Be（フィクスチャでパイプラインを通し、採用した定義）を n8n のワークフロー JSON に書き出す（npm run export:n8n）。
 * 大学の発表用（非商用）。FLOW の DSL が正本で、これは写し。AI・部品・送信はスタブで外へは送らない。LLM は呼ばない。
 *
 *   npm run export:n8n                 # eval/flow-design/out/salon-tobe-1.n8n.json …（採用した案すべて。承認は承認 URL で再開）
 *   npm run export:n8n -- --demo       # eval/flow-design/out/salon-tobe-1.demo.n8n.json …（サンプル入力で走り、承認は 1 秒で自動再開）
 *   npm run export:n8n -- --fixture=salon-hand [--demo]   # 手で作った例（承認あり）→ salon-hand-tobe-*.n8n.json
 *
 * 案が複数あれば salon-tobe-1, -2, -3 と番号を付ける。n8n では「Import from File」で読み込む（tools/n8n-local/README.md）。
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FLOW_PARTS, flowDefinitionSchema } from '@org-ai/shared-types';
import { N8N_DEMO_APPROVAL_NOTE, exportFlowToN8n } from '../../packages/shared-types/src/flow-export-n8n';
import { fixtureLlm } from '../../apps/api-gateway/src/services/flow-design/llm';
import { runPipeline } from './lib/pipeline';
import type { Gold } from './lib/types';

const ROOT = __dirname;

async function main(): Promise<void> {
  const demo = process.argv.includes('--demo');
  const goldName = 'salon';
  // 既定は実際に claude CLI で一度出した返事（fixtures/salon.llm.json）。--fixture=salon-hand は手で作った例（承認あり）
  const fixtureArg = process.argv.find((a) => a.startsWith('--fixture='));
  const fixtureName = fixtureArg ? fixtureArg.slice('--fixture='.length) : goldName;
  if (!/^[a-z0-9-]+$/.test(fixtureName)) throw new Error('--fixture の名前の形ではありません');
  const gold = JSON.parse(readFileSync(join(ROOT, 'gold', `${goldName}.json`), 'utf8')) as Gold;
  const fx = JSON.parse(readFileSync(join(ROOT, 'fixtures', `${fixtureName}.llm.json`), 'utf8')) as { asIs: unknown[]; toBe: unknown[] };
  const run = await runPipeline(gold, readFileSync(join(ROOT, gold.input), 'utf8').trim(), fixtureLlm(fx));
  if (run.adopted.length === 0) throw new Error('採用できるフローがありません');
  const outDir = join(ROOT, 'out');
  mkdirSync(outDir, { recursive: true });
  // 前回の書き出し（同じ題材・同じモード）を消してから書く（本数が減ったときに古いファイルを残さない）
  const suffix = `${demo ? '.demo' : ''}.n8n.json`;
  for (const f of readdirSync(outDir)) {
    if (new RegExp(`^${fixtureName}-tobe(-\\d+)?${demo ? '\\.demo' : ''}\\.n8n\\.json$`).test(f)) rmSync(join(outDir, f));
  }
  run.adopted.forEach((flow, i) => {
    // 採用済みの定義（既存の検証を通ったもの）だけを書き出す
    const def = flowDefinitionSchema.parse(flow.definition);
    const wf = exportFlowToN8n(def, { name: `FLOW: ${flow.name}${demo ? '（デモ）' : ''}`, parts: FLOW_PARTS, demo });
    const file = `${fixtureName}-tobe-${i + 1}${suffix}`;
    writeFileSync(join(outDir, file), JSON.stringify(wf, null, 2) + '\n');
    process.stdout.write(`-> eval/flow-design/out/${file}（${flow.name}・ノード ${wf.nodes.length}）\n`);
    for (const n of wf.nodes.filter((x) => x.type === 'n8n-nodes-base.wait')) {
      process.stdout.write(demo ? `   ${N8N_DEMO_APPROVAL_NOTE}: ${n.name}\n` : `   承認で止まる: ${n.name}（承認 URL を叩くと再開）\n`);
    }
    if (demo && wf.nodes.some((n) => n.name === 'サンプル入力')) {
      process.stdout.write('   フォームの代わりにサンプル入力（架空の値）で走る\n');
    }
  });
}

main().catch((e: unknown) => {
  process.stderr.write(`失敗しました: ${(e as Error).message}\n`);
  process.exit(1);
});
