/**
 * ゴールドそのものを「出力」の形にしたもの（採点の検算用。§7 P0「ゴールドを自分自身に当てると満点」）。
 *
 * - 作業・痛みはゴールドの文をラベルにし、対応づけは人が確かめた扱い（`mapping`）にする。
 * - F の要件のうち 3 つ（T5・T7・T15）を既存の 7 種のノードで書いたフローにし（案のフローは 3 本まで）、
 *   残りの F は needs_part、X と U は needs_system、N は keep_human の gaps に置く。
 * - 画面の並びはゴールドの期待そのもの。
 */
import type { FlowDefinition } from '@org-ai/shared-types';
import { expectedOrder } from './score';
import type { EvalOutput, Gold, OutputFlow, OutputGap, OutputGraphNode } from './types';

const taskNode = (id: string) => `t_${id.toLowerCase()}`;
const painNode = (id: string) => `p_${id.toLowerCase()}`;

/** フォームの無い 4 段（定期 → AI の下書き → 確認 → 文書）。外へは送らない */
function draftFlow(label: { start: string; draft: string; check: string; doc: string }, instruction: string): FlowDefinition {
  return {
    nodes: [
      { id: 'start', type: 'trigger', label: label.start, config: { mode: 'schedule', frequency: 'daily', hourJst: 9 } },
      { id: 'draft', type: 'ai', label: label.draft, config: { op: 'generate', instruction, input: '{{run.date}}' } },
      { id: 'check', type: 'approval', label: label.check, config: { message: '内容を確認しましたか', preview: '{{draft.text}}' } },
      { id: 'doc', type: 'output', label: label.doc, config: { kind: 'document', title: '{{run.date}}', body: '{{draft.text}}' } },
    ],
    edges: [
      { from: 'start', to: 'draft' },
      { from: 'draft', to: 'check' },
      { from: 'check', to: 'doc' },
    ],
  };
}

export function goldAsOutput(gold: Gold, maskedText = ''): EvalOutput {
  const nodes: OutputGraphNode[] = [
    ...gold.tasks.map((t) => ({ id: taskNode(t.id), kind: 'task', label: t.text.slice(0, 20), evidence: t.text })),
    ...gold.pains.map((p) => ({ id: painNode(p.id), kind: 'pain', label: p.text.slice(0, 20), evidence: p.text })),
  ];
  const edges = gold.pains.map((p) => ({ from: painNode(p.id), to: taskNode(p.task), rel: 'hurts' }));
  const mapping: Record<string, string> = {};
  gold.tasks.forEach((t) => (mapping[taskNode(t.id)] = t.id));
  gold.pains.forEach((p) => (mapping[painNode(p.id)] = p.id));

  const req = (id: string) => {
    const r = gold.requirements.find((x) => x.id === id);
    if (!r) throw new Error(`ゴールドに ${id} がありません`);
    return r;
  };
  const painsOf = (ids: string[]) => ids.map(painNode);
  const tasksOf = (ids: string[]) => [...new Set(ids.map((p) => gold.pains.find((x) => x.id === p)?.task).filter((t): t is string => !!t))].map(taskNode);

  const flowFor = (id: string, name: string, labels: Parameters<typeof draftFlow>[0], instruction: string): OutputFlow => {
    const r = req(id);
    return {
      name,
      reason: r.text,
      definition: draftFlow(labels, instruction),
      trace: [
        { nodeId: 'draft', asIs: tasksOf(r.pains), pains: painsOf(r.pains) },
        { nodeId: 'check', asIs: [], pains: [], humanPoint: '人が中身を見てから保存する' },
      ],
    };
  };
  const flows: OutputFlow[] = [
    flowFor('T5', '予約サイトでやること', { start: '毎朝', draft: '一覧', check: '済みを確認', doc: '記録' }, '予約サイトで人がやることを一覧にする'),
    flowFor('T7', '朝の確認', { start: '毎朝', draft: 'まとめ', check: '確認', doc: '記録' }, '今日の予約とやることをまとめる'),
    flowFor('T15', 'カルテの写真の取り込み', { start: '毎日', draft: '読み取り', check: '人が確認', doc: '保存' }, '紙の写真から読み取った結果を整える'),
  ];
  const inFlows = new Set(['T5', 'T7', 'T15']);
  const gaps: OutputGap[] = [
    ...gold.requirements
      .filter((r) => !inFlows.has(r.id))
      .map((r) => ({
        asIs: [...tasksOf(r.pains), ...painsOf(r.pains)],
        kind: r.kind === 'F' ? 'needs_part' : 'needs_system',
        reason: r.text,
      })),
    ...gold.notDo.map((n) => ({ asIs: [...tasksOf(n.pains), ...painsOf(n.pains)], kind: 'keep_human', reason: n.text })),
  ];

  const canonical = ['heading', 'form', 'kpi', 'table', 'list', 'text'];
  const views = gold.views.map((v) => ({
    profileKey: `${v.profile.orgRole}.${v.profile.device}`,
    flow: 0,
    canonical,
    visible: expectedOrder(v, canonical),
  }));

  return {
    meta: { llm: 'gold', note: 'ゴールドそのもの（採点の検算用）' },
    maskedText,
    llmPayloads: [],
    asIs: { nodes, edges, inferred: [] },
    proposal: { flows, gaps },
    views,
    createdFlows: flows.map((f) => ({ name: f.name, enabled: false })),
    edits: { count: 0 },
    mapping: { asIs: mapping },
  };
}
