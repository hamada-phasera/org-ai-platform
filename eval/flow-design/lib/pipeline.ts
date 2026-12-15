/**
 * 評価のパイプライン（docs/design/dynamic-workflow.md §3.1 の ①〜④）: 伏せ字 → As-Is → To-Be → 画面の並び。
 *
 * - gateway の本物のサービス（mask-person / asis / tobe）をそのまま使う。DB は使わない（人の確認・採用は形だけまねる）。
 *   - As-Is の確認: AI の図をそのまま「合っている」にする（人の手直しは M5 で別に数える）
 *   - 採用: 案のフローをすべて採用した扱い。作るフローは gateway の adopt と同じく必ず無効（enabled=false）
 * - LLM は差し替え（fixture / claude-cli）。送った中身は `llmPayloads` に残す（M6 の伏せ字漏れの検査）。
 */
import { maskPerson } from '../../../apps/api-gateway/src/services/flow-design/mask-person';
import { extractAsIs } from '../../../apps/api-gateway/src/services/flow-design/asis';
import { draftProposal, viewsOf } from '../../../apps/api-gateway/src/services/flow-design/tobe';
import { buildAsIsPrompt, buildToBePrompt } from '../../../apps/api-gateway/src/services/flow-design/prompts';
import { promptText } from '../../../apps/api-gateway/src/services/flow-design/llm-claude-cli';
import type { AsIsRequest, FlowDesignLlm, ToBeRequest } from '../../../apps/api-gateway/src/services/flow-design/llm';
import { visibleBlockTypes, type FlowDefinition, type ViewProfile } from '@org-ai/shared-types';
import type { EvalOutput, Gold } from './types';

export interface PipelineRun {
  output: EvalOutput;
  /** LLM が返した生の値（フィクスチャとして保存できる） */
  responses: { asIs: unknown[]; toBe: unknown[] };
  /** 採用した（＝人が承認した扱いの）フロー定義。n8n への書き出しに使う */
  adopted: { name: string; definition: FlowDefinition }[];
}

/** 呼んだ中身（送った文）と返った値を控える */
function recording(llm: FlowDesignLlm) {
  const payloads: string[] = [];
  const responses = { asIs: [] as unknown[], toBe: [] as unknown[] };
  const wrapped: FlowDesignLlm = {
    name: llm.name,
    async extractAsIs(req: AsIsRequest) {
      payloads.push(promptText(buildAsIsPrompt(req)));
      const v = await llm.extractAsIs(req);
      responses.asIs.push(v);
      return v;
    },
    async draftToBe(req: ToBeRequest) {
      payloads.push(promptText(buildToBePrompt(req)));
      const v = await llm.draftToBe(req);
      responses.toBe.push(v);
      return v;
    },
  };
  return { wrapped, payloads, responses };
}

export async function runPipeline(gold: Gold, text: string, llm: FlowDesignLlm): Promise<PipelineRun> {
  const profile = gold.profile as ViewProfile;
  const masked = maskPerson(text);
  const rec = recording(llm);
  const asIs = await extractAsIs(rec.wrapped, { maskedText: masked.text, profile });
  const tobe = await draftProposal(rec.wrapped, { graph: asIs.graph, profile });

  // 画面の並び: ゴールドの 3 通りの使い方それぞれで、案のフローごとに作る（LLM なし）
  const views = gold.views.flatMap((v) =>
    viewsOf(tobe.proposal, v.profile as ViewProfile).map((pv) => ({
      profileKey: pv.profileKey,
      flow: pv.flow,
      canonical: pv.page.blocks.map((b) => b.type),
      visible: visibleBlockTypes(pv.page, pv.preset),
    })),
  );

  const adopted = tobe.proposal.flows.map((f) => ({ name: f.name, definition: f.definition }));
  const output: EvalOutput = {
    meta: {
      llm: llm.name,
      promptVersion: `${asIs.promptVersion}/${tobe.promptVersion}`,
      catalogVersion: tobe.catalogVersion,
      asIsAttempts: asIs.attempts,
      toBeAttempts: tobe.attempts,
      fallback: tobe.fallback,
      maskStats: masked.stats,
    },
    maskedText: masked.text,
    llmPayloads: rec.payloads,
    asIs: asIs.graph,
    proposal: { flows: tobe.proposal.flows, gaps: tobe.proposal.gaps },
    views,
    // 採用は gateway の adopt と同じく必ず無効で作る（DB の確かめは gateway のテスト）
    createdFlows: adopted.map((f) => ({ name: f.name, enabled: false })),
  };
  return { output, responses: rec.responses, adopted };
}
