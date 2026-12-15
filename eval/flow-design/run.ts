/**
 * 動的ワークフローの評価を走らせる（npm run eval:flow-design）。
 *
 *   npm run eval:flow-design                      # フィクスチャ（決まった出力）で採点。LLM は呼ばない
 *   npm run eval:flow-design -- --gold=salon      # 題材を選ぶ（gold/<名前>.json）
 *
 * 結果は eval/flow-design/out/（git 管理外）に JSON と Markdown で書く。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scoreOutputs, toMarkdown } from './lib/score';
import type { EvalOutput, Gold } from './lib/types';

const ROOT = __dirname;

function arg(name: string, fallback: string): string {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const eq = hit.indexOf('=');
  return eq < 0 ? 'true' : hit.slice(eq + 1);
}

function main(): void {
  const goldName = arg('gold', 'salon');
  const llm = arg('llm', 'fixture');
  if (llm !== 'fixture') {
    process.stderr.write(`--llm=${llm} はまだありません（fixture だけ）\n`);
    process.exit(2);
  }
  const gold = JSON.parse(readFileSync(join(ROOT, 'gold', `${goldName}.json`), 'utf8')) as Gold;
  const output = JSON.parse(readFileSync(join(ROOT, 'fixtures', `${goldName}.output.json`), 'utf8')) as EvalOutput;
  const result = scoreOutputs(gold, [output]);
  const md = toMarkdown(result, `動的ワークフローの評価（${llm}）`);
  const outDir = join(ROOT, 'out');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, `${goldName}-${llm}.json`), JSON.stringify({ result, output }, null, 2) + '\n');
  writeFileSync(join(outDir, `${goldName}-${llm}.md`), md);
  process.stdout.write(md);
  process.stdout.write(`\n-> eval/flow-design/out/${goldName}-${llm}.{md,json}\n`);
}

main();
