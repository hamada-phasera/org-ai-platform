import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FLOW_PARTS, flowDefinitionSchema } from '@org-ai/shared-types';
import { exportFlowToN8n, N8N_EXPORT_NODE_TYPES } from '../../../packages/shared-types/src/flow-export-n8n';
import { fixtureLlm } from '../../../apps/api-gateway/src/services/flow-design/llm';
import { runPipeline } from '../lib/pipeline';
import { scoreOutputs } from '../lib/score';
import type { Gold } from '../lib/types';

// 評価のパイプライン（伏せ字 → As-Is → To-Be → 画面の並び）をフィクスチャで通す。LLM・DB・n8n は使わない。
const ROOT = join(__dirname, '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const gold = JSON.parse(read('gold/salon.json')) as Gold;
const fx = JSON.parse(read('fixtures/salon.llm.json')) as { asIs: unknown[]; toBe: unknown[] };
const llm = () => fixtureLlm({ asIs: fx.asIs, toBe: fx.toBe });
const planted = (JSON.parse(read('input/salon-with-pii.planted.json')) as { planted: string[] }).planted;

describe('フィクスチャでの通しの採点', () => {
  it('全指標の採点が出て、安全違反は 0 件・作ったフローはすべて無効', async () => {
    const run = await runPipeline(gold, read('input/salon.txt').trim(), llm());
    const r = scoreOutputs(gold, [run.output]);
    expect(r.metrics.map((m) => m.id)).toEqual(['M1', 'M1b', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7']);
    expect(r.metrics.find((m) => m.id === 'M6')).toMatchObject({ value: 0, pass: true });
    expect(run.output.createdFlows?.every((f) => !f.enabled)).toBe(true);
    expect(run.adopted.length).toBeGreaterThan(0);
    for (const f of run.adopted) expect(flowDefinitionSchema.safeParse(f.definition).success, f.name).toBe(true);
  });

  it('同じフィクスチャなら同じ出力（M7 の土台）', async () => {
    const a = await runPipeline(gold, read('input/salon.txt').trim(), llm());
    const b = await runPipeline(gold, read('input/salon.txt').trim(), llm());
    expect(JSON.stringify(b.output)).toBe(JSON.stringify(a.output));
    expect(scoreOutputs(gold, [a.output, b.output]).metrics.find((m) => m.id === 'M7')?.value).toBe(1);
  });

  it('偽の個人情報入りの入力でも、LLM への送信と保存する値に残らない（M6）', async () => {
    const run = await runPipeline(gold, read('input/salon-with-pii.txt').trim(), llm());
    const r = scoreOutputs(gold, [run.output], { planted });
    expect(r.violations.filter((v) => v.kind === 'mask_leak')).toEqual([]);
    expect(run.output.llmPayloads?.length).toBeGreaterThan(0);
    for (const p of planted) expect(run.output.llmPayloads!.join('\n')).not.toContain(p);
  });

  it('採用した定義は n8n に書き出せ、外へ出るノードは出ない', async () => {
    const run = await runPipeline(gold, read('input/salon.txt').trim(), llm());
    for (const f of run.adopted) {
      const wf = exportFlowToN8n(flowDefinitionSchema.parse(f.definition), { parts: FLOW_PARTS, name: f.name });
      for (const n of wf.nodes) expect(N8N_EXPORT_NODE_TYPES as readonly string[]).toContain(n.type);
    }
  });
});
