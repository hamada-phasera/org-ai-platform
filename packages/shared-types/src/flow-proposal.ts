/**
 * To-Be のフロー案（docs/design/dynamic-workflow.md §3.5）。
 *
 * - 案の中のフロー定義は**既存の `FlowDefinition` そのもの**（定義の中には何も足さない。`.strict()` と版・ハッシュを壊さない）。
 *   検査は既存の `buildFlowDefinitionSchema(parts)`（＝ `checkFlowDefinition`）にそのまま委ねる。
 * - 定義の**外**に、対応表（`trace`: どのノードが As-Is のどの作業・痛みに当たるか）と、
 *   できない所（`gaps`: needs_system / keep_human / needs_part）を持つ。無理にフローにしない。
 * - 案は下書き。採用で初めて Flow ができ、**無効（止まった状態）**で始まる（gateway の adopt）。
 * - 定義に URL は書かせない（宛先は部品のカタログと承認の後に人が決める）。既存の検証に加えてここで落とす。
 */
import { z } from 'zod';
import { hasControlChars } from './pages-plan';
import { FLOW_DEFINITION_LIMITS } from './flows-plan';
import { FLOW_PARTS } from './flow-parts';
import { buildFlowDefinitionSchema, flowNodeIdSchema, type FlowDefinition } from './flows';
import type { FlowPartSpec } from './flows-core';
import { WORK_NODE_ID_PATTERN, type WorkGraph } from './work-graph';

export const FLOW_GAP_KINDS = ['needs_system', 'keep_human', 'needs_part'] as const;
export type FlowGapKind = (typeof FLOW_GAP_KINDS)[number];

export const FLOW_GAP_KIND_LABEL: Record<FlowGapKind, string> = {
  needs_system: '専用の仕組みが要る',
  keep_human: '人がやる',
  needs_part: '部品が要る',
};

export const FLOW_PROPOSAL_STATUSES = ['DRAFT', 'ADOPTED', 'REJECTED'] as const;
export type FlowProposalStatus = (typeof FLOW_PROPOSAL_STATUSES)[number];

export const FLOW_PROPOSAL_LIMITS = {
  /** 1 つの業務グラフから出すフローの数（プランのフロー数の上限の内。痛みの重い順） */
  maxFlows: 3,
  maxGaps: 20,
  maxTrace: FLOW_DEFINITION_LIMITS.maxNodes,
  /** 1 行の対応表が指す As-Is の点の数 */
  maxRefs: 10,
  reasonMax: 200,
  humanPointMax: 80,
  partWishMax: 40,
} as const;

const L = FLOW_PROPOSAL_LIMITS;
const CONTROL_MSG = '制御文字は使えません';

const line = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((v) => !hasControlChars(v), CONTROL_MSG);

const workRef = z.string().regex(WORK_NODE_ID_PATTERN, 'As-Is の点の ID の形ではありません');
const refs = z.array(workRef).max(L.maxRefs);

export const flowTraceSchema = z
  .object({
    /** 定義の中のノード ID */
    nodeId: flowNodeIdSchema,
    /** As-Is の作業の ID */
    asIs: refs,
    /** As-Is の痛みの ID（このノードで解く） */
    pains: refs,
    /** 人の確認点の説明（承認ノードなど） */
    humanPoint: line(L.humanPointMax).optional(),
  })
  .strict();

export const flowGapSchema = z
  .object({
    /** As-Is の作業・痛みの ID */
    asIs: refs,
    kind: z.enum(FLOW_GAP_KINDS),
    reason: line(L.reasonMax),
    /** needs_part のとき、欲しい部品を一言で（運営に届くだけ。カタログには足さない） */
    part: line(L.partWishMax).optional(),
  })
  .strict();

const proposalFlowShapeSchema = z
  .object({
    name: line(FLOW_DEFINITION_LIMITS.nameMax),
    /** 形はここでは見ない（`checkProposal` が既存のフロー定義のスキーマに通す） */
    definition: z.unknown(),
    trace: z.array(flowTraceSchema).max(L.maxTrace),
    reason: line(L.reasonMax).optional(),
  })
  .strict();

/** 案の外形（定義の中身は見ない）。LLM の出力はまずこれに通す */
export const flowProposalShapeSchema = z
  .object({
    proposalId: z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/).optional(),
    sessionId: z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/).optional(),
    status: z.enum(FLOW_PROPOSAL_STATUSES).optional(),
    flows: z.array(proposalFlowShapeSchema).max(L.maxFlows, `フローは ${L.maxFlows} 本までです`),
    gaps: z.array(flowGapSchema).max(L.maxGaps),
    promptVersion: line(40).optional(),
    catalogVersion: line(40).optional(),
  })
  .strict();

export type FlowTrace = z.infer<typeof flowTraceSchema>;
export type FlowGap = z.infer<typeof flowGapSchema>;
export interface ProposalFlow extends Omit<z.infer<typeof proposalFlowShapeSchema>, 'definition'> {
  definition: FlowDefinition;
}
export interface FlowProposal extends Omit<z.infer<typeof flowProposalShapeSchema>, 'flows'> {
  flows: ProposalFlow[];
}

export interface ProposalIssue {
  path: (string | number)[];
  message: string;
  flowIndex?: number;
  nodeId?: string;
}

export interface CheckProposalResult {
  /** 問題が無いときだけ値がある（定義は既存のスキーマを通った値） */
  proposal: FlowProposal | null;
  issues: ProposalIssue[];
}

const URL_PATTERN = /(?:https?:\/\/|javascript:|data:[a-z]+\/)/i;

function collectStrings(value: unknown, path: (string | number)[], out: { path: (string | number)[]; value: string }[]): void {
  if (typeof value === 'string') out.push({ path, value });
  else if (Array.isArray(value)) value.forEach((v, i) => collectStrings(v, [...path, i], out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) collectStrings(v, [...path, k], out);
  }
}

/** 定義の中の URL（任意の宛先・スクリプト）の場所 */
export function definitionUrlPaths(def: unknown): (string | number)[][] {
  const strings: { path: (string | number)[]; value: string }[] = [];
  collectStrings(def, [], strings);
  return strings.filter((s) => URL_PATTERN.test(s.value)).map((s) => s.path);
}

/**
 * 案の検査（§3.5）。LLM の出力をそのまま渡してよい（信用しない）。
 * 1. 外形（`flowProposalShapeSchema`）
 * 2. 各フローの定義を既存の `buildFlowDefinitionSchema(parts)` に通す（グラフ・参照・部品・送る前の確認の位置）
 * 3. 定義に URL が無い
 * 4. 対応表のノード ID が定義にある・重複しない
 * 5. `graph` を渡したら、対応表と gaps の As-Is の ID が実在し、種類が合う（作業は task、痛みは pain）
 * 6. フロー名が重複しない・フローも gaps も無い案は出さない
 */
export function checkProposal(
  raw: unknown,
  ctx: { graph?: Pick<WorkGraph, 'nodes'>; parts?: readonly FlowPartSpec[] } = {},
): CheckProposalResult {
  const issues: ProposalIssue[] = [];
  const shape = flowProposalShapeSchema.safeParse(raw);
  if (!shape.success) {
    return { proposal: null, issues: shape.error.issues.map((i) => ({ path: i.path, message: i.message })) };
  }
  const parts = ctx.parts ?? FLOW_PARTS;
  const schema = buildFlowDefinitionSchema(parts);
  const kinds = ctx.graph ? new Map(ctx.graph.nodes.map((n) => [n.id, n.kind])) : null;

  if (shape.data.flows.length === 0 && shape.data.gaps.length === 0) {
    issues.push({ path: [], message: 'フローもできない所も無い案です' });
  }

  const names = new Set<string>();
  const flows: ProposalFlow[] = [];
  shape.data.flows.forEach((flow, i) => {
    const at = ['flows', i];
    if (names.has(flow.name)) issues.push({ path: [...at, 'name'], message: `フロー名「${flow.name}」が重複しています`, flowIndex: i });
    names.add(flow.name);

    const parsed = schema.safeParse(flow.definition);
    if (!parsed.success) {
      for (const x of parsed.error.issues) issues.push({ path: [...at, 'definition', ...x.path], message: x.message, flowIndex: i });
    }
    for (const p of definitionUrlPaths(flow.definition)) {
      issues.push({ path: [...at, 'definition', ...p], message: 'URL は書けません（宛先は部品と人の確認で決めます）', flowIndex: i });
    }

    const nodeIds = new Set(
      parsed.success
        ? parsed.data.nodes.map((n) => n.id)
        : ((flow.definition as { nodes?: { id?: unknown }[] } | null)?.nodes ?? []).map((n) => String(n?.id)),
    );
    const traced = new Set<string>();
    flow.trace.forEach((t, j) => {
      const tAt = [...at, 'trace', j];
      if (!nodeIds.has(t.nodeId)) issues.push({ path: [...tAt, 'nodeId'], message: `ノード "${t.nodeId}" は定義にありません`, flowIndex: i, nodeId: t.nodeId });
      if (traced.has(t.nodeId)) issues.push({ path: [...tAt, 'nodeId'], message: `ノード "${t.nodeId}" の対応が重複しています`, flowIndex: i, nodeId: t.nodeId });
      traced.add(t.nodeId);
      if (kinds) {
        t.asIs.forEach((id, k) => {
          if (kinds.get(id) !== 'task') issues.push({ path: [...tAt, 'asIs', k], message: `作業 "${id}" は今のやり方の図にありません`, flowIndex: i, nodeId: t.nodeId });
        });
        t.pains.forEach((id, k) => {
          if (kinds.get(id) !== 'pain') issues.push({ path: [...tAt, 'pains', k], message: `痛み "${id}" は今のやり方の図にありません`, flowIndex: i, nodeId: t.nodeId });
        });
      }
    });
    if (parsed.success) flows.push({ ...flow, definition: parsed.data });
  });

  if (kinds) {
    shape.data.gaps.forEach((g, i) => {
      g.asIs.forEach((id, k) => {
        if (!kinds.has(id)) issues.push({ path: ['gaps', i, 'asIs', k], message: `"${id}" は今のやり方の図にありません` });
      });
    });
  }

  if (issues.length > 0) return { proposal: null, issues };
  return { proposal: { ...shape.data, flows }, issues: [] };
}

/** LLM に 1 回だけ直させるときに渡す問題点の文（値は入れず、場所と文言だけ） */
export function describeProposalIssues(issues: readonly ProposalIssue[], max = 20): string[] {
  return issues.slice(0, max).map((i) => `${i.path.join('.') || '(全体)'}: ${i.message}`);
}

/** 案が触れている As-Is の ID（対応表で解く痛みと、gaps に挙げた作業・痛み） */
export function proposalAsIsRefs(proposal: Pick<FlowProposal, 'flows' | 'gaps'>): Set<string> {
  const out = new Set<string>();
  for (const f of proposal.flows) for (const t of f.trace) t.pains.forEach((p) => out.add(p));
  for (const g of proposal.gaps) g.asIs.forEach((p) => out.add(p));
  return out;
}
