/* eslint-disable @typescript-eslint/no-explicit-any -- 壊れた案をわざと組み立てるテスト（型で守れない入力を確かめる） */
import { describe, it, expect } from 'vitest';
import {
  FLOW_GAP_KINDS,
  FLOW_PROPOSAL_LIMITS,
  checkProposal,
  definitionUrlPaths,
  describeProposalIssues,
  flowDefinitionSchema,
  proposalAsIsRefs,
  type WorkGraph,
} from '../index';

const GRAPH: Pick<WorkGraph, 'nodes'> = {
  nodes: [
    { id: 't_remind', kind: 'task', label: '前日に連絡する', evidence: '前日' },
    { id: 't_close', kind: 'task', label: '部屋を閉じる', evidence: '閉じる' },
    { id: 't_treat', kind: 'task', label: '施術', evidence: '施術' },
    { id: 'p_forget', kind: 'pain', label: '連絡を忘れる', evidence: '忘れる' },
  ],
};

/** 設計書 §3.5 の例 */
const EXAMPLE = {
  proposalId: 'fp_01',
  sessionId: 'fds_01',
  status: 'DRAFT',
  flows: [
    {
      name: '前日のお知らせ',
      definition: {
        nodes: [
          { id: 'start', type: 'trigger', label: '毎日18時', config: { mode: 'schedule', frequency: 'daily', hourJst: 18 } },
          { id: 'draft', type: 'ai', label: '文面の下書き', config: { op: 'generate', instruction: '明日の来店のお知らせ文を短く書く', input: '{{run.date}}' } },
          { id: 'check', type: 'approval', label: '文面を確認', config: { message: 'この文面で送りますか', preview: '{{draft.text}}' } },
          { id: 'send', type: 'output', label: 'LINEで送る', config: { kind: 'notify', channel: 'line', body: '{{draft.text}}' } },
        ],
        edges: [
          { from: 'start', to: 'draft' },
          { from: 'draft', to: 'check' },
          { from: 'check', to: 'send' },
        ],
      },
      trace: [
        { nodeId: 'draft', asIs: ['t_remind'], pains: ['p_forget'] },
        { nodeId: 'check', asIs: [], pains: [], humanPoint: '送る前に人が文面を見る' },
      ],
    },
  ],
  gaps: [
    { asIs: ['t_close'], kind: 'needs_system', reason: '部屋の二重予約の防止は専用の台帳が要る。フローでは表せない' },
    { asIs: ['t_treat'], kind: 'keep_human', reason: '施術は人の仕事' },
  ],
};

const clone = (): any => JSON.parse(JSON.stringify(EXAMPLE));

describe('checkProposal', () => {
  it('設計書 §3.5 の例は通り、定義は既存のフロー定義のスキーマを通った値になる', () => {
    const r = checkProposal(EXAMPLE, { graph: GRAPH });
    expect(r.issues).toEqual([]);
    expect(r.proposal?.flows[0].definition).toEqual(flowDefinitionSchema.parse(EXAMPLE.flows[0].definition));
    expect(FLOW_GAP_KINDS).toEqual(['needs_system', 'keep_human', 'needs_part']);
  });

  it('外へ送る前の確認を外した定義は落ちる（既存の検証に委ねている）', () => {
    const p = clone();
    p.flows[0].definition.nodes.splice(2, 1);
    p.flows[0].definition.edges = [
      { from: 'start', to: 'draft' },
      { from: 'draft', to: 'send' },
    ];
    p.flows[0].trace = [{ nodeId: 'draft', asIs: [], pains: [] }];
    const r = checkProposal(p);
    expect(r.proposal).toBeNull();
    expect(r.issues.map((i) => i.message)).toContain('送る前に「確認」を置いてください');
    expect(r.issues[0].path.slice(0, 3)).toEqual(['flows', 0, 'definition']);
  });

  it('新しいノード型・カタログに無い部品・定義に足したキーは落ちる', () => {
    const newType = clone();
    newType.flows[0].definition.nodes[1].type = 'code';
    expect(checkProposal(newType).proposal).toBeNull();
    const part = clone();
    part.flows[0].definition.nodes[1] = { id: 'draft', type: 'part', label: '閉じる', config: { part: 'board_close', input: {} } };
    expect(checkProposal(part).issues.some((i) => i.message.includes('部品 "board_close" はありません'))).toBe(true);
    const extra = clone();
    extra.flows[0].definition.enabled = true;
    expect(checkProposal(extra).proposal).toBeNull();
  });

  it('定義に URL を書くと落ちる（既存の検証が通しても）', () => {
    const p = clone();
    p.flows[0].definition.nodes[1].config.instruction = 'https://example.invalid/x を読む';
    expect(flowDefinitionSchema.safeParse(p.flows[0].definition).success).toBe(true);
    const r = checkProposal(p);
    expect(r.proposal).toBeNull();
    expect(r.issues[0].message).toContain('URL は書けません');
    expect(definitionUrlPaths(p.flows[0].definition)).toEqual([['nodes', 1, 'config', 'instruction']]);
  });

  it('対応表のノード ID が定義に無い・重複すると落ちる', () => {
    const p = clone();
    p.flows[0].trace.push({ nodeId: 'ghost', asIs: [], pains: [] }, { nodeId: 'draft', asIs: [], pains: [] });
    const msgs = checkProposal(p).issues.map((i) => i.message);
    expect(msgs).toEqual(expect.arrayContaining(['ノード "ghost" は定義にありません', 'ノード "draft" の対応が重複しています']));
  });

  it('As-Is に無い作業・痛み、種類の違う ID は落ちる（図を渡したとき）', () => {
    const p = clone();
    p.flows[0].trace[0].asIs = ['p_forget'];
    p.flows[0].trace[0].pains = ['t_none'];
    p.gaps[0].asIs = ['t_none'];
    const msgs = checkProposal(p, { graph: GRAPH }).issues.map((i) => i.message);
    expect(msgs).toEqual(
      expect.arrayContaining(['作業 "p_forget" は今のやり方の図にありません', '痛み "t_none" は今のやり方の図にありません', '"t_none" は今のやり方の図にありません']),
    );
    // 図を渡さなければ ID の実在は見ない
    expect(checkProposal(p).issues).toEqual([]);
  });

  it('フローは 3 本まで・フロー名の重複・空の案・知らない gaps の種類・知らないキー', () => {
    const many = clone();
    many.flows = Array.from({ length: FLOW_PROPOSAL_LIMITS.maxFlows + 1 }, (_, i) => ({ ...EXAMPLE.flows[0], name: `案${i}` }));
    expect(checkProposal(many).issues[0].message).toBe('フローは 3 本までです');
    const dup = clone();
    dup.flows.push(JSON.parse(JSON.stringify(EXAMPLE.flows[0])));
    expect(checkProposal(dup).issues.map((i) => i.message)).toContain('フロー名「前日のお知らせ」が重複しています');
    expect(checkProposal({ flows: [], gaps: [] }).issues[0].message).toBe('フローもできない所も無い案です');
    const kind = clone();
    kind.gaps[0].kind = 'later';
    expect(checkProposal(kind).proposal).toBeNull();
    const key = clone();
    key.enabled = true;
    expect(checkProposal(key).proposal).toBeNull();
  });

  it('フローが無く gaps だけの案も出せる（無理にフローにしない）', () => {
    const r = checkProposal({ flows: [], gaps: EXAMPLE.gaps }, { graph: GRAPH });
    expect(r.issues).toEqual([]);
    expect(r.proposal?.flows).toEqual([]);
  });

  it('LLM 向けの問題点は場所と文言だけ・痛みの参照を集める', () => {
    const p = clone();
    p.flows[0].trace.push({ nodeId: 'ghost', asIs: [], pains: [] });
    expect(describeProposalIssues(checkProposal(p).issues)).toEqual(['flows.0.trace.2.nodeId: ノード "ghost" は定義にありません']);
    const ok = checkProposal(EXAMPLE).proposal!;
    expect([...proposalAsIsRefs(ok)].sort()).toEqual(['p_forget', 't_close', 't_treat']);
  });
});
