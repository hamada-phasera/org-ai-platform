/* eslint-disable @typescript-eslint/no-explicit-any -- LLM の生の出力（壊れた形）を組み立てるテスト */
import { describe, it, expect } from 'vitest';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FLOW_TEMPLATES, flowDefinitionSchema, type ViewProfile, type WorkGraph } from '@org-ai/shared-types';
import { FlowDesignLlmError, aiEngineFlowDesignLlm, fixtureLlm, parseJsonFromText } from '../../src/services/flow-design/llm';
import { FlowDesignInvalidOutputError, extractAsIs } from '../../src/services/flow-design/asis';
import { draftProposal, uncoveredPains } from '../../src/services/flow-design/tobe';
import { FLOW_DESIGN_CATALOG_VERSION, findCandidates } from '../../src/services/flow-design/candidates';
import { buildAsIsPrompt, buildToBePrompt } from '../../src/services/flow-design/prompts';
import { childEnvWithoutApiKey, claudeCliFlowDesignLlm, promptText } from '../../src/services/flow-design/llm-claude-cli';

// 動的ワークフローの設計の層（docs/design/dynamic-workflow.md §3.4・§3.5）。LLM はフィクスチャだけ（本物は呼ばない）。

const MASKED = 'LINE や電話の分は [人1]さんが管理画面に手で入れる。閉じ忘れて年に数回重なる。お知らせはメールで送りたい。';
const PROFILE: ViewProfile = { workRole: 'オーナー', orgRole: 'OWNER', device: 'phone', frequency: 'daily' };

const GRAPH: WorkGraph = {
  nodes: [
    { id: 'r_staff', kind: 'role', label: 'スタッフ', evidence: '[人1]さんが' },
    { id: 't_enter', kind: 'task', label: '予約を手で入れる', evidence: '管理画面に手で入れる' },
    { id: 'p_dup', kind: 'pain', label: '重なる', evidence: '年に数回重なる' },
    { id: 't_notice', kind: 'task', label: 'お知らせを送る', evidence: 'お知らせはメールで送りたい' },
  ],
  edges: [
    { from: 'r_staff', to: 't_enter', rel: 'performs' },
    { from: 'p_dup', to: 't_enter', rel: 'hurts' },
  ],
};

const SEND_FLOW = {
  name: 'お知らせのメール',
  definition: {
    nodes: [
      { id: 'start', type: 'trigger', label: '手動', config: { mode: 'manual' } },
      { id: 'draft', type: 'ai', label: '下書き', config: { op: 'generate', instruction: 'お知らせを書く', input: '{{run.date}}' } },
      { id: 'check', type: 'approval', label: '確認', config: { message: '送りますか', preview: '{{draft.text}}' } },
      { id: 'send', type: 'output', label: '送る', config: { kind: 'notify', channel: 'email', body: '{{draft.text}}' } },
    ],
    edges: [
      { from: 'start', to: 'draft' },
      { from: 'draft', to: 'check' },
      { from: 'check', to: 'send' },
    ],
  },
  trace: [{ nodeId: 'draft', asIs: ['t_notice'], pains: [] }],
};
const PROPOSAL = { flows: [SEND_FLOW], gaps: [{ asIs: ['t_enter', 'p_dup'], kind: 'needs_system', reason: '二重予約の防止は台帳が要る' }] };

describe('extractAsIs（抽出 → 検査 → 1 回だけやり直し）', () => {
  it('1 回で通れば図・欠け・推測の印を返す', async () => {
    const llm = fixtureLlm({ asIs: [{ ...GRAPH, inferred: ['t_enter'] }], toBe: [] });
    const r = await extractAsIs(llm, { maskedText: MASKED, profile: PROFILE });
    expect(r.attempts).toBe(1);
    // LLM が付けた推測の印は捨て、照合の結果だけ
    expect(r.graph.inferred).toEqual([]);
    expect(r.gaps.map((g) => g.nodeId)).toEqual(['t_notice']);
    expect(llm.calls[0].request).toMatchObject({ maskedText: MASKED, retryIssues: undefined });
  });

  it('形が壊れていれば問題点を渡して 1 回だけやり直す', async () => {
    const broken = { nodes: [{ id: 'X', kind: 'person', label: '', evidence: '' }], edges: [] };
    const llm = fixtureLlm({ asIs: [broken, GRAPH], toBe: [] });
    const r = await extractAsIs(llm, { maskedText: MASKED, profile: PROFILE });
    expect(r.attempts).toBe(2);
    expect((llm.calls[1].request as any).retryIssues.length).toBeGreaterThan(0);
  });

  it('根拠が文章に無ければやり直し、それでも無ければ「推測」の印を付けて返す', async () => {
    const made = structuredClone(GRAPH);
    made.nodes[2].evidence = '毎週 10 件重なる';
    const llm = fixtureLlm({ asIs: [made, made], toBe: [] });
    const r = await extractAsIs(llm, { maskedText: MASKED, profile: PROFILE });
    expect(r.attempts).toBe(2);
    expect((llm.calls[1].request as any).retryIssues[0]).toContain('nodes.2.evidence');
    expect(r.graph.inferred).toEqual(['p_dup']);
  });

  it('2 回とも形が壊れていればエラー（黙って通さない）', async () => {
    const llm = fixtureLlm({ asIs: ['ただの文', null], toBe: [] });
    await expect(extractAsIs(llm, { maskedText: MASKED, profile: PROFILE })).rejects.toBeInstanceOf(FlowDesignInvalidOutputError);
    expect(llm.calls).toHaveLength(2);
  });
});

describe('draftProposal（候補 → 下書き → 検証 → 1 回だけ直す → テンプレートに落とす）', () => {
  it('検証を通った案と、その人向けの画面の並びを返す', async () => {
    const llm = fixtureLlm({ asIs: [], toBe: [PROPOSAL] });
    const r = await draftProposal(llm, { graph: GRAPH, profile: PROFILE });
    expect(r.fallback).toBe(false);
    expect(r.attempts).toBe(1);
    expect(r.proposal.status).toBe('DRAFT');
    expect(r.proposal.catalogVersion).toBe(FLOW_DESIGN_CATALOG_VERSION);
    expect(flowDefinitionSchema.safeParse(r.proposal.flows[0].definition).success).toBe(true);
    expect(r.views).toHaveLength(1);
    expect(r.views[0].profileKey).toBe('OWNER.phone');
  });

  it('送る前の確認を外した案は 1 回直させ、直れば通す', async () => {
    const bad = structuredClone(PROPOSAL) as any;
    bad.flows[0].definition.nodes.splice(2, 1);
    bad.flows[0].definition.edges = [
      { from: 'start', to: 'draft' },
      { from: 'draft', to: 'send' },
    ];
    const llm = fixtureLlm({ asIs: [], toBe: [bad, PROPOSAL] });
    const r = await draftProposal(llm, { graph: GRAPH, profile: PROFILE });
    expect(r.attempts).toBe(2);
    expect(r.fallback).toBe(false);
    expect((llm.calls[1].request as any).retryIssues.join('\n')).toContain('送る前に「確認」を置いてください');
  });

  it('2 回とも落ちたらテンプレートの複製と「できない所」に落とす（黙って通さない・捨てない）', async () => {
    const bad = { flows: [{ name: 'x', definition: { nodes: [{ id: 'a', type: 'code' }], edges: [] }, trace: [] }], gaps: [] };
    const graph = structuredClone(GRAPH);
    graph.nodes.push({ id: 't_post', kind: 'task', label: 'SNS に投稿する', evidence: 'お知らせ' });
    const llm = fixtureLlm({ asIs: [], toBe: [bad] });
    const r = await draftProposal(llm, { graph, profile: PROFILE });
    expect(r.fallback).toBe(true);
    expect(r.issues.length).toBeGreaterThan(0);
    expect(r.proposal.flows[0].definition).toEqual(FLOW_TEMPLATES.sns_post.definition);
    expect(r.proposal.gaps.map((g) => g.asIs[0])).toEqual(['t_enter', 't_notice', 't_post']);
  });

  it('痛みを取りこぼした案は、取りこぼした痛みを渡して 1 回だけ直させる（直れば直した案）', async () => {
    const missing = { ...PROPOSAL, gaps: [] };
    const llm = fixtureLlm({ asIs: [], toBe: [missing, PROPOSAL] });
    const r = await draftProposal(llm, { graph: GRAPH, profile: PROFILE });
    expect(r.attempts).toBe(2);
    expect(r.fallback).toBe(false);
    expect((llm.calls[1].request as any).retryIssues).toEqual([expect.stringContaining('痛み "p_dup"')]);
    expect(uncoveredPains(GRAPH, r.proposal)).toEqual([]);
  });

  it('直した案が検証に落ちたら、1 回目の（検証を通った）案を使う（テンプレートには落とさない）', async () => {
    const missing = { ...PROPOSAL, gaps: [] };
    const llm = fixtureLlm({ asIs: [], toBe: [missing, { flows: 'x', gaps: [] }] });
    const r = await draftProposal(llm, { graph: GRAPH, profile: PROFILE });
    expect(r.fallback).toBe(false);
    expect(r.proposal.flows[0].name).toBe('お知らせのメール');
    expect(uncoveredPains(GRAPH, r.proposal)).toEqual(['p_dup']);
  });

  it('LLM に渡すのは図と候補だけ（伏せる前の文章は渡らない）', async () => {
    const llm = fixtureLlm({ asIs: [], toBe: [PROPOSAL] });
    await draftProposal(llm, { graph: GRAPH, profile: PROFILE });
    const req = llm.calls[0].request as any;
    expect(Object.keys(req).sort()).toEqual(['candidates', 'graph', 'profile', 'retryIssues']);
  });
});

describe('候補出し（LLM なし）', () => {
  it('語でテンプレート・部品・データを引き、カタログ全体のキーを許可リストとして持つ', () => {
    const c = findCandidates(GRAPH);
    expect(c.parts.map((p) => p.key)).toEqual(['email_send']);
    expect(c.templates.map((t) => t.key)).toEqual(['sns_post']);
    expect(c.allowedParts).toEqual(['google_doc', 'google_sheet', 'slack_notify', 'email_send', 'pdf_make']);
    expect(findCandidates(GRAPH)).toEqual(c);
  });
});

describe('LLM の口', () => {
  it('指示（system）に利用者の文章を混ぜない（資料にだけ入れる）', () => {
    const a = buildAsIsPrompt({ maskedText: MASKED, profile: PROFILE });
    expect(a.system).not.toContain('管理画面に手で入れる');
    expect(a.material).toContain(MASKED);
    const t = buildToBePrompt({ graph: GRAPH, candidates: findCandidates(GRAPH), profile: PROFILE, retryIssues: ['x: y'] });
    expect(t.system).not.toContain('予約を手で入れる');
    expect(t.material).toContain('予約を手で入れる');
    expect(t.material).toContain('- x: y');
  });

  it('JSON を返事の文から取り出す（囲み・前後の説明を落とす）', () => {
    expect(parseJsonFromText('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonFromText('はい。{"a":{"b":2}} 以上です')).toEqual({ a: { b: 2 } });
    expect(parseJsonFromText('ありません')).toBeNull();
  });

  it('ai-engine の口はまだ空（使えないと返す）', async () => {
    await expect(aiEngineFlowDesignLlm().extractAsIs({ maskedText: MASKED, profile: PROFILE })).rejects.toBeInstanceOf(FlowDesignLlmError);
  });

  it('claude-cli の子プロセスには ANTHROPIC_API_KEY を渡さない（本物の claude は呼ばず、偽のコマンドで確かめる）', async () => {
    expect(childEnvWithoutApiKey({ ANTHROPIC_API_KEY: 'k', PATH: '/bin', X: undefined })).toEqual({ PATH: '/bin' });
    const dir = mkdtempSync(join(tmpdir(), 'fd-cli-'));
    const bin = join(dir, 'fake-claude');
    // キーが見えたら壊れた返事、見えなければ図を返す。標準入力は読み捨てる
    writeFileSync(
      bin,
      `#!/bin/sh\ncat > /dev/null\nif [ -n "$ANTHROPIC_API_KEY" ]; then echo 'KEY LEAKED'; exit 3; fi\necho '${JSON.stringify(GRAPH)}'\n`,
    );
    chmodSync(bin, 0o755);
    const sent: string[] = [];
    const llm = claudeCliFlowDesignLlm({ env: { PATH: '/usr/bin:/bin', ANTHROPIC_API_KEY: 'sk-should-not-pass' }, bin, sent });
    const r = await extractAsIs(llm, { maskedText: MASKED, profile: PROFILE });
    expect(r.graph.nodes).toHaveLength(4);
    expect(sent[0]).toBe(promptText(buildAsIsPrompt({ maskedText: MASKED, profile: PROFILE })));
    expect(sent[0]).not.toContain('sk-should-not-pass');
  });

  it('claude コマンドが無ければ「使えない」で返す', async () => {
    const llm = claudeCliFlowDesignLlm({ env: { PATH: '/nonexistent' }, bin: '/nonexistent/claude' });
    await expect(llm.extractAsIs({ maskedText: MASKED, profile: PROFILE })).rejects.toMatchObject({ code: 'FLOW_DESIGN_LLM_UNAVAILABLE' });
  });
});
