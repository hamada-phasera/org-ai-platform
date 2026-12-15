import { describe, it, expect } from 'vitest';
import { FLOW_PARTS, FLOW_TEMPLATES, flowDefinitionSchema, type FlowDefinition } from '../index';
import { N8N_DEMO_APPROVAL_NOTE, N8N_EXPORT_NODE_TYPES, exportFlowToN8n, stableUuid, type N8nWorkflow } from '../flow-export-n8n';

/** 確認の無い送信（LINE）・部品の送信（メール）・分岐・データを含む定義 */
const MIXED: FlowDefinition = {
  nodes: [
    { id: 'form', type: 'trigger', label: '予約の入力', config: { mode: 'form', fields: [{ key: 'menu', label: 'メニュー', type: 'select', required: true, options: [{ value: 'set', label: 'セット' }] }] } },
    { id: 'todo', type: 'ai', label: 'やること', config: { op: 'generate', instruction: '一覧にする', input: '{{form.menu}}' } },
    { id: 'deals', type: 'data', label: '商談', config: { resource: 'deal', op: 'list' } },
    { id: 'big', type: 'branch', label: '多いか', config: { left: '{{deals.count}}', op: 'gt', right: 3 } },
    { id: 'check', type: 'approval', label: '確認', config: { message: '送りますか', preview: '{{todo.text}}' } },
    { id: 'mail', type: 'part', label: 'メール', config: { part: 'email_send', input: { to: 'x@example.invalid', subject: '件名', body: '{{todo.text}}' } } },
    { id: 'line', type: 'output', label: 'LINE', config: { kind: 'notify', channel: 'line', body: '{{todo.text}}' } },
    { id: 'page', type: 'output', label: '結果', config: { kind: 'page', values: { todo: '{{todo.text}}' } } },
  ],
  edges: [
    { from: 'form', to: 'todo' },
    { from: 'todo', to: 'deals' },
    { from: 'deals', to: 'big' },
    { from: 'big', to: 'check', when: 'yes' },
    { from: 'big', to: 'page', when: 'no' },
    { from: 'check', to: 'mail' },
    { from: 'check', to: 'line' },
  ],
};

const SEND_NO_CHECK: FlowDefinition = {
  nodes: [
    { id: 'start', type: 'trigger', label: '毎朝', config: { mode: 'schedule', frequency: 'daily', hourJst: 9 } },
    { id: 'draft', type: 'ai', label: '下書き', config: { op: 'generate', instruction: '書く', input: '' } },
    { id: 'send', type: 'output', label: 'Slack', config: { kind: 'notify', channel: 'slack', body: '{{draft.text}}' } },
  ],
  edges: [
    { from: 'start', to: 'draft' },
    { from: 'draft', to: 'send' },
  ],
};

const SEND_TYPES = new Set(['Slack', 'メール', 'LINE']);
const byName = (wf: N8nWorkflow, name: string) => wf.nodes.find((n) => n.name === name)!;
const predecessors = (wf: N8nWorkflow, name: string) =>
  Object.entries(wf.connections).filter(([, c]) => c.main.some((slot) => slot.some((x) => x.node === name))).map(([from]) => from);

describe('exportFlowToN8n', () => {
  it('入力の定義は既存のスキーマを通るもの（採用済みの定義と同じ条件）', () => {
    expect(flowDefinitionSchema.safeParse(MIXED).success).toBe(true);
  });

  it('全ノードが対応する（元のノード数＋足した承認＋説明のメモ）', () => {
    const wf = exportFlowToN8n(MIXED, { parts: FLOW_PARTS, name: '予約のやること' });
    const work = wf.nodes.filter((n) => n.type !== 'n8n-nodes-base.stickyNote');
    // LINE の前は確認があるので足さない
    expect(work).toHaveLength(MIXED.nodes.length);
    expect(work.map((n) => n.type)).toEqual([
      'n8n-nodes-base.formTrigger',
      'n8n-nodes-base.code',
      'n8n-nodes-base.set',
      'n8n-nodes-base.if',
      'n8n-nodes-base.wait',
      'n8n-nodes-base.code',
      'n8n-nodes-base.code',
      'n8n-nodes-base.set',
    ]);
    expect(work.map((n) => n.name)).toEqual(['予約の入力', 'やること', '商談', '多いか', '確認', 'メール', 'LINE', '結果']);
  });

  it('外へ出るノード（HTTP Request・Slack・Gmail など本物の連携）を一切出さない', () => {
    for (const def of [MIXED, SEND_NO_CHECK, ...Object.values(FLOW_TEMPLATES).map((t) => t.definition)]) {
      const wf = exportFlowToN8n(def, { parts: FLOW_PARTS });
      for (const n of wf.nodes) expect(N8N_EXPORT_NODE_TYPES as readonly string[]).toContain(n.type);
      const text = JSON.stringify(wf);
      expect(text).not.toMatch(/httpRequest|n8n-nodes-base\.(slack|gmail|emailSend|line|telegram|googleSheets|googleDocs)|credentials/i);
    }
  });

  it('外へ送るノードの直前は必ず Wait（元に確認が無ければ「送る前の承認」を足す）', () => {
    for (const def of [MIXED, SEND_NO_CHECK]) {
      const wf = exportFlowToN8n(def, { parts: FLOW_PARTS });
      const sends = wf.nodes.filter((n) => SEND_TYPES.has(n.name));
      expect(sends.length).toBeGreaterThan(0);
      for (const s of sends) {
        const preds = predecessors(wf, s.name);
        expect(preds.length, s.name).toBeGreaterThan(0);
        for (const p of preds) expect(byName(wf, p).type, `${p} → ${s.name}`).toBe('n8n-nodes-base.wait');
        expect(JSON.stringify(s.parameters)).toContain('[stub] 送信したことにする');
      }
    }
    const wf = exportFlowToN8n(SEND_NO_CHECK, { parts: FLOW_PARTS });
    expect(byName(wf, '送る前の承認').parameters).toMatchObject({ resume: 'webhook' });
  });

  it('接続はグラフと一致する（分岐の yes は出口 0・no は出口 1）', () => {
    const wf = exportFlowToN8n(MIXED, { parts: FLOW_PARTS });
    const label = new Map(MIXED.nodes.map((n) => [n.id, n.label]));
    const got = Object.entries(wf.connections)
      .flatMap(([from, c]) => c.main.flatMap((slot, i) => slot.map((x) => `${from}>${x.node}${from === '多いか' ? (i === 0 ? ':yes' : ':no') : ''}`)))
      .sort();
    const want = MIXED.edges.map((e) => `${label.get(e.from)}>${label.get(e.to)}${e.when ? `:${e.when}` : ''}`).sort();
    expect(got).toEqual(want);
  });

  it('位置は左から右（線の元は先より左）', () => {
    const wf = exportFlowToN8n(MIXED, { parts: FLOW_PARTS });
    for (const [from, c] of Object.entries(wf.connections)) {
      for (const x of c.main.flat()) expect(byName(wf, from).position[0]).toBeLessThan(byName(wf, x.node).position[0]);
    }
  });

  it('承認は既定では承認 URL で再開、--demo では 1 秒で再開（デモでは自動）', () => {
    const real = byName(exportFlowToN8n(MIXED, { parts: FLOW_PARTS }), '確認');
    expect(real.parameters).toEqual({ resume: 'webhook', httpMethod: 'POST', options: {} });
    const demo = byName(exportFlowToN8n(MIXED, { parts: FLOW_PARTS, demo: true }), '確認');
    expect(demo.parameters).toEqual({ resume: 'timeInterval', amount: 1, unit: 'seconds' });
    expect(demo.notes).toBe(N8N_DEMO_APPROVAL_NOTE);
  });

  it('同じ名前のラベルは番号を付けて重ならない・輪は書き出さない', () => {
    const def: FlowDefinition = {
      nodes: [
        { id: 'a', type: 'trigger', label: '確認', config: { mode: 'manual' } },
        { id: 'b', type: 'approval', label: '確認', config: { message: 'ok' } },
      ],
      edges: [{ from: 'a', to: 'b' }],
    };
    expect(exportFlowToN8n(def).nodes.map((n) => n.name)).toEqual(['確認', '確認 2', 'FLOW について']);
    expect(() => exportFlowToN8n({ ...def, edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }] })).toThrow();
  });

  it('決まった入力で同じ JSON（乱数・時刻を使わない）', () => {
    const a = exportFlowToN8n(MIXED, { parts: FLOW_PARTS, name: '予約のやること' });
    expect(JSON.stringify(exportFlowToN8n(MIXED, { parts: FLOW_PARTS, name: '予約のやること' }))).toBe(JSON.stringify(a));
    expect(stableUuid('x')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a).toMatchSnapshot();
  });
});
