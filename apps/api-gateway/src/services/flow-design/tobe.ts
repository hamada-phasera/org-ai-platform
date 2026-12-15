// To-Be の案（docs/design/dynamic-workflow.md §3.5 の生成の手順）。
//
// (1) 候補出し（LLM なし。candidates.ts）→ (2) 下書き（LLM）→ (3) 検証（LLM なし。checkProposal ＝ 既存の
// buildFlowDefinitionSchema / checkFlowDefinition ＋ 対応表の ID）→ (4) 落ちたら問題点を渡して 1 回だけ直させる →
// (5) まだ落ちたら、最も近いテンプレートの複製 ＋ 全作業を「できない所」に落とす（黙って通さない・黙って捨てない）。
// 画面の並び（composePage）も LLM を使わずにここで作る。

import {
  FLOW_PARTS,
  checkProposal,
  cloneFlowTemplate,
  composePage,
  describeProposalIssues,
  proposalAsIsRefs,
  type FlowProposal,
  type PageDefinition,
  type ViewPreset,
  type ViewProfile,
  type WorkGraph,
} from '@org-ai/shared-types';
import { TOBE_PROMPT_VERSION, type FlowDesignLlm } from './llm';
import { findCandidates, type FlowDesignCandidates } from './candidates';

export interface ProposalView {
  /** 何本目のフローの画面か */
  flow: number;
  profileKey: string;
  ruleId: string;
  page: PageDefinition;
  preset: ViewPreset;
}

export interface ToBeResult {
  proposal: FlowProposal;
  views: ProposalView[];
  candidates: FlowDesignCandidates;
  attempts: number;
  /** 検証を 2 回とも通らず、テンプレートとできない所に落とした */
  fallback: boolean;
  /** fallback のときの最後の問題点（場所と文言だけ） */
  issues: string[];
  promptVersion: string;
  catalogVersion: string;
}

const FALLBACK_REASON = 'AI の案が検証を通りませんでした。近いテンプレートから始めるか、この作業は手でフローにしてください';

/** 2 回とも落ちたときの案（テンプレートの複製は LLM を使わない＝必ず検証を通る） */
export function fallbackProposal(graph: Pick<WorkGraph, 'nodes'>, candidates: FlowDesignCandidates): FlowProposal {
  const tpl = candidates.templates[0] ? cloneFlowTemplate(candidates.templates[0].key) : null;
  const tasks = graph.nodes.filter((n) => n.kind === 'task').slice(0, 20);
  const gaps = tasks.length > 0
    ? tasks.map((t) => ({ asIs: [t.id], kind: 'needs_part' as const, reason: FALLBACK_REASON }))
    : [{ asIs: [], kind: 'needs_part' as const, reason: FALLBACK_REASON }];
  return {
    status: 'DRAFT',
    flows: tpl ? [{ name: tpl.name, definition: tpl.definition, trace: [], reason: '近いテンプレートの複製です' }] : [],
    gaps,
    promptVersion: TOBE_PROMPT_VERSION,
    catalogVersion: candidates.catalogVersion,
  };
}

/** 案の各フローについて、その人向けの画面（正本と並び）を作る（LLM なし） */
export function viewsOf(proposal: Pick<FlowProposal, 'flows'>, profile: ViewProfile): ProposalView[] {
  return proposal.flows.map((f, i) => {
    const c = composePage(f.definition, profile, { title: f.name, parts: FLOW_PARTS });
    return { flow: i, profileKey: c.preset.profileKey, ruleId: c.ruleId, page: c.page, preset: c.preset };
  });
}

/**
 * 案が触れていない痛みの ID（どのフローの trace.pains にも、どの gaps の asIs にも無い）。
 * 検証（checkProposal）とは別の「取りこぼし」の検査。落とさずに 1 回だけ直させる材料にする。
 */
export function uncoveredPains(graph: Pick<WorkGraph, 'nodes'>, proposal: Pick<FlowProposal, 'flows' | 'gaps'>): string[] {
  const seen = proposalAsIsRefs(proposal);
  return graph.nodes.filter((n) => n.kind === 'pain' && !seen.has(n.id)).map((n) => n.id);
}

export async function draftProposal(
  llm: FlowDesignLlm,
  input: { graph: WorkGraph; profile: ViewProfile },
): Promise<ToBeResult> {
  const candidates = findCandidates(input.graph);
  let retryIssues: string[] | undefined;
  let lastIssues: string[] = [];
  /** 1 回目に検証は通ったが痛みを取りこぼした案（直した案が検証に落ちたらこちらを使う） */
  let firstValid: { proposal: FlowProposal; attempts: number } | null = null;
  const done = (proposal: FlowProposal, attempts: number): ToBeResult => ({
    proposal,
    views: viewsOf(proposal, input.profile),
    candidates,
    attempts,
    fallback: false,
    issues: [],
    promptVersion: TOBE_PROMPT_VERSION,
    catalogVersion: candidates.catalogVersion,
  });
  for (let attempts = 1; attempts <= 2; attempts += 1) {
    const raw = await llm.draftToBe({ graph: input.graph, candidates, profile: input.profile, retryIssues });
    const checked = checkProposal(raw, { graph: input.graph, parts: FLOW_PARTS });
    if (checked.proposal) {
      const proposal: FlowProposal = {
        ...checked.proposal,
        status: 'DRAFT',
        promptVersion: TOBE_PROMPT_VERSION,
        catalogVersion: candidates.catalogVersion,
      };
      const missing = uncoveredPains(input.graph, proposal);
      if (missing.length === 0 || attempts >= 2) return done(proposal, attempts);
      firstValid = { proposal, attempts };
      retryIssues = missing.map((id) => `痛み "${id}" がどのフローの trace.pains にも gaps の asIs にもありません。フローで解くか、gaps に理由つきで出してください`);
      continue;
    }
    if (firstValid) return done(firstValid.proposal, attempts);
    lastIssues = describeProposalIssues(checked.issues);
    retryIssues = lastIssues;
  }
  const proposal = fallbackProposal(input.graph, candidates);
  return {
    proposal,
    views: viewsOf(proposal, input.profile),
    candidates,
    attempts: 2,
    fallback: true,
    issues: lastIssues,
    promptVersion: TOBE_PROMPT_VERSION,
    catalogVersion: candidates.catalogVersion,
  };
}
