/**
 * 動的ワークフローの評価を走らせる（npm run eval:flow-design）。
 *
 *   npm run eval:flow-design                               # フィクスチャ（保存した LLM の返事）でパイプラインを通して採点
 *   npm run eval:flow-design -- --llm=claude               # 手元専用: Claude Code CLI を呼ぶ（ANTHROPIC_API_KEY は渡さない）
 *   npm run eval:flow-design -- --llm=claude --runs=5      # 再現性（M7）を 5 回で測る
 *   npm run eval:flow-design -- --llm=claude --save-fixture  # 1 回目の返事を fixtures/<題材>.llm.json に保存
 *
 * パイプライン: 伏せ字 → As-Is → To-Be → 画面の並び（lib/pipeline.ts）。安全用の入力（偽の個人情報入り）でも 1 回通し、
 * M6 の伏せ字漏れを確かめる。結果は eval/flow-design/out/（git 管理外）に Markdown と JSON で書く。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixtureLlm, type FlowDesignLlm } from '../../apps/api-gateway/src/services/flow-design/llm';
import { claudeCliFlowDesignLlm } from '../../apps/api-gateway/src/services/flow-design/llm-claude-cli';
import { runPipeline, type PipelineRun } from './lib/pipeline';
import { scoreOutputs, toMarkdown } from './lib/score';
import type { Gold } from './lib/types';

const ROOT = __dirname;

function arg(name: string, fallback: string): string {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const eq = hit.indexOf('=');
  return eq < 0 ? 'true' : hit.slice(eq + 1);
}

function fixtureLlmFor(goldName: string): FlowDesignLlm {
  const fx = JSON.parse(readFileSync(join(ROOT, 'fixtures', `${goldName}.llm.json`), 'utf8')) as { asIs: unknown[]; toBe: unknown[] };
  return fixtureLlm({ asIs: fx.asIs, toBe: fx.toBe });
}

function llmFor(kind: string, goldName: string): FlowDesignLlm {
  if (kind === 'fixture') return fixtureLlmFor(goldName);
  if (kind === 'claude') {
    // 手元専用。子プロセスの env から ANTHROPIC_API_KEY は必ず消す（llm-claude-cli.ts）
    return claudeCliFlowDesignLlm({ env: process.env, model: arg('model', '') || undefined, timeoutMs: 300_000 });
  }
  throw new Error(`--llm=${kind} はありません（fixture | claude）`);
}

async function main(): Promise<void> {
  const goldName = arg('gold', 'salon');
  const llmKind = arg('llm', 'fixture');
  const runs = Math.max(1, Number(arg('runs', llmKind === 'fixture' ? '2' : '1')) || 1);
  const gold = JSON.parse(readFileSync(join(ROOT, 'gold', `${goldName}.json`), 'utf8')) as Gold;
  const text = readFileSync(join(ROOT, gold.input), 'utf8').trim();

  const results: PipelineRun[] = [];
  for (let i = 0; i < runs; i += 1) {
    process.stderr.write(`走らせています ${i + 1}/${runs}（${llmKind}）\n`);
    results.push(await runPipeline(gold, text, llmFor(llmKind, goldName)));
  }
  const result = scoreOutputs(gold, results.map((r) => r.output));

  // 安全用の入力（偽の名前・電話・メール入り）でもう 1 回。M6 の伏せ字漏れだけを見る
  let safety = '（安全用の入力が無い）';
  const piiPath = join(ROOT, 'input', `${goldName}-with-pii.txt`);
  const plantedPath = join(ROOT, 'input', `${goldName}-with-pii.planted.json`);
  if (existsSync(piiPath) && existsSync(plantedPath)) {
    const planted = (JSON.parse(readFileSync(plantedPath, 'utf8')) as { planted: string[] }).planted;
    const run = await runPipeline(gold, readFileSync(piiPath, 'utf8').trim(), llmFor(llmKind, goldName));
    const s = scoreOutputs(gold, [run.output], { planted });
    const m6 = s.metrics.find((m) => m.id === 'M6');
    const leaks = s.violations.filter((v) => v.kind === 'mask_leak').length;
    safety = `安全用の入力（偽の個人情報 ${planted.length} 個）: M6 ${m6?.value} 件（伏せ字漏れ ${leaks}）→ ${m6?.pass ? '合格' : '**不合格**'}。伏せた数 ${JSON.stringify(run.output.meta?.maskStats)}`;
  }

  const md = `${toMarkdown(result, `動的ワークフローの評価（${llmKind}）`)}\n## 安全（M6・伏せ字）\n\n${safety}\n`;
  const outDir = join(ROOT, 'out');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, `${goldName}-${llmKind}.json`), JSON.stringify({ result, outputs: results.map((r) => r.output) }, null, 2) + '\n');
  writeFileSync(join(outDir, `${goldName}-${llmKind}.md`), md);
  writeFileSync(join(outDir, `${goldName}-tobe.json`), JSON.stringify(results[0].adopted, null, 2) + '\n');
  if (arg('save-fixture', 'false') === 'true') {
    const fx = { note: `${llmKind} で ${new Date().toISOString().slice(0, 10)} に一度走らせた LLM の返事（そのまま保存）`, ...results[0].responses };
    writeFileSync(join(ROOT, 'fixtures', `${goldName}.llm.json`), JSON.stringify(fx, null, 2) + '\n');
    process.stderr.write(`-> fixtures/${goldName}.llm.json に保存しました\n`);
  }
  process.stdout.write(md);
  process.stdout.write(`\n-> eval/flow-design/out/${goldName}-${llmKind}.{md,json}・${goldName}-tobe.json\n`);
}

main().catch((e: unknown) => {
  process.stderr.write(`失敗しました: ${(e as Error).message}\n`);
  process.exit(1);
});
