/* eslint-disable @typescript-eslint/no-explicit-any -- 壊れたグラフをわざと組み立てるテスト（型で守れない入力を確かめる） */
import { describe, it, expect } from 'vitest';
import {
  WORK_ELEMENT_KINDS,
  WORK_GRAPH_LIMITS,
  WORK_GRAPH_TOO_LARGE_MESSAGE,
  WORK_RELATIONS,
  WORK_RELATION_ENDS,
  checkWorkGraph,
  evidenceIssues,
  markInferred,
  painsOfTask,
  workGraphSchema,
  workNodesOf,
  type WorkGraph,
} from '../index';

const MASKED =
  '予約は予約サイトと LINE と電話で来る。セットの予約が入ると [スタッフA] がもう片方の部屋を手で閉じるが、閉じ忘れて年に数回重なる。';

/** 設計書 §3.4 の例 */
const EXAMPLE: WorkGraph = {
  nodes: [
    { id: 'r_staff', kind: 'role', label: 'スタッフ', orgRole: 'MEMBER', evidence: '[スタッフA] が' },
    { id: 't_close', kind: 'task', label: 'もう片方の部屋を閉じる', frequency: 'per_event', evidence: 'もう片方の部屋を手で閉じる' },
    { id: 'o_board', kind: 'tool', label: '予約サイトの管理画面', evidence: '予約サイト' },
    { id: 'p_dup', kind: 'pain', label: '閉じ忘れで重複', severity: 'high', evidence: '年に数回重なる' },
    { id: 'g_set', kind: 'trigger', label: 'セット予約が入る', evidence: 'セットの予約が入ると' },
  ],
  edges: [
    { from: 'r_staff', to: 't_close', rel: 'performs' },
    { from: 't_close', to: 'o_board', rel: 'uses' },
    { from: 'p_dup', to: 't_close', rel: 'hurts' },
    { from: 'g_set', to: 't_close', rel: 'starts' },
  ],
  inferred: [],
};

const clone = (g: WorkGraph): any => JSON.parse(JSON.stringify(g));

describe('workGraphSchema', () => {
  it('設計書 §3.4 の例は通り、欠けも無い', () => {
    expect(workGraphSchema.safeParse(EXAMPLE).success).toBe(true);
    expect(checkWorkGraph(EXAMPLE)).toEqual([]);
  });

  it('点 6 種・線 7 種で、線の元と先の種類はどれも点の種類', () => {
    expect(WORK_ELEMENT_KINDS).toHaveLength(6);
    expect(WORK_RELATIONS).toHaveLength(7);
    for (const rel of WORK_RELATIONS) {
      expect(WORK_ELEMENT_KINDS).toContain(WORK_RELATION_ENDS[rel].from);
      expect(WORK_ELEMENT_KINDS).toContain(WORK_RELATION_ENDS[rel].to);
    }
  });

  it('知らないキー・知らない種類・知らない線は落ちる（strict）', () => {
    const extraKey = clone(EXAMPLE);
    extraKey.nodes[0].note = 'x';
    expect(workGraphSchema.safeParse(extraKey).success).toBe(false);
    const badKind = clone(EXAMPLE);
    badKind.nodes[0].kind = 'person';
    expect(workGraphSchema.safeParse(badKind).success).toBe(false);
    const badRel = clone(EXAMPLE);
    badRel.edges[0].rel = 'owns';
    expect(workGraphSchema.safeParse(badRel).success).toBe(false);
    const topKey = clone(EXAMPLE);
    topKey.summary = '…';
    expect(workGraphSchema.safeParse(topKey).success).toBe(false);
  });

  it('作業にしか付かない属性を役割に付けると落ちる', () => {
    const g = clone(EXAMPLE);
    g.nodes[0].frequency = 'daily';
    expect(workGraphSchema.safeParse(g).success).toBe(false);
  });

  it('ラベル 20 字・根拠 200 字・制御文字・ID の形', () => {
    const long = clone(EXAMPLE);
    long.nodes[1].label = 'あ'.repeat(WORK_GRAPH_LIMITS.labelMax + 1);
    expect(workGraphSchema.safeParse(long).success).toBe(false);
    const ev = clone(EXAMPLE);
    ev.nodes[1].evidence = 'あ'.repeat(WORK_GRAPH_LIMITS.evidenceMax + 1);
    expect(workGraphSchema.safeParse(ev).success).toBe(false);
    const ctrl = clone(EXAMPLE);
    ctrl.nodes[1].label = '閉じる\u0007';
    expect(workGraphSchema.safeParse(ctrl).success).toBe(false);
    const id = clone(EXAMPLE);
    id.nodes[1].id = 'T-close';
    expect(workGraphSchema.safeParse(id).success).toBe(false);
  });

  it('点 40・線 80 を超えたら「業務を分けてください」', () => {
    const g = clone(EXAMPLE);
    g.nodes = Array.from({ length: WORK_GRAPH_LIMITS.maxNodes + 1 }, (_, i) => ({ id: `t_${i}`, kind: 'task', label: '作業', evidence: '予約' }));
    g.edges = [];
    g.inferred = [];
    const r = workGraphSchema.safeParse(g);
    expect(r.success).toBe(false);
    expect(r.success ? '' : r.error.issues[0].message).toBe(WORK_GRAPH_TOO_LARGE_MESSAGE);
    const e = clone(EXAMPLE);
    e.edges = Array.from({ length: WORK_GRAPH_LIMITS.maxEdges + 1 }, () => ({ from: 'r_staff', to: 't_close', rel: 'performs' }));
    expect(workGraphSchema.safeParse(e).success).toBe(false);
  });
});

describe('checkWorkGraph', () => {
  it('線の元と先の種類が違うと error（役割 → 道具の「担う」）', () => {
    const g = clone(EXAMPLE);
    g.edges.push({ from: 'r_staff', to: 'o_board', rel: 'performs' });
    const issues = checkWorkGraph(g);
    expect(issues.some((i) => i.level === 'error' && i.message.includes('役割から作業へ'))).toBe(true);
    expect(workGraphSchema.safeParse(g).success).toBe(false);
  });

  it('ID の重複・端の無い線・自分に戻る線・同じ線・無い点の推測印は error', () => {
    const g = clone(EXAMPLE);
    g.nodes.push({ ...g.nodes[1] });
    g.edges.push({ from: 'r_staff', to: 't_none', rel: 'performs' });
    g.edges.push({ from: 't_close', to: 't_close', rel: 'next' });
    g.edges.push({ ...g.edges[0] });
    g.inferred = ['t_none'];
    const msgs = checkWorkGraph(g).filter((i) => i.level === 'error').map((i) => i.message);
    expect(msgs).toEqual(
      expect.arrayContaining([
        'ID "t_close" が重複しています',
        '線の端の点がありません',
        '自分に戻る線は引けません',
        '同じ線が重複しています',
        '点 "t_none" がありません',
      ]),
    );
  });

  it('役割の無い作業・宙に浮いた痛み・何も始めないきっかけは gap（保存はできる）', () => {
    const g = clone(EXAMPLE);
    g.edges = [{ from: 't_close', to: 'o_board', rel: 'uses' }];
    const gaps = checkWorkGraph(g).filter((i) => i.level === 'gap');
    expect(gaps.map((i) => i.nodeId).sort()).toEqual(['g_set', 'p_dup', 't_close']);
    expect(gaps.find((i) => i.nodeId === 't_close')?.message).toBe('「もう片方の部屋を閉じる」は誰がしていますか');
    expect(workGraphSchema.safeParse(g).success).toBe(true);
  });
});

describe('根拠の照合（evidenceIssues・markInferred）', () => {
  it('すべての根拠が文章にあれば推測は無い（空白の入れ方の違いは同じとみなす）', () => {
    expect(evidenceIssues(EXAMPLE, MASKED)).toEqual([]);
    const spaced = clone(EXAMPLE);
    spaced.nodes[2].evidence = '予約 サイト';
    expect(evidenceIssues(spaced, MASKED)).toEqual([]);
  });

  it('文章に無い引用の点は推測として返す', () => {
    const g = clone(EXAMPLE);
    g.nodes[3].evidence = '毎月 10 件重なる';
    const issues = evidenceIssues(g, MASKED);
    expect(issues).toEqual([{ nodeId: 'p_dup', index: 3, message: '「閉じ忘れで重複」の根拠が文章にありません（推測）' }]);
  });

  it('伏せる前の名前で引用しても推測になる（伏せ字済みの文章とだけ照合する）', () => {
    const g = clone(EXAMPLE);
    g.nodes[0].evidence = '山田テスト子さんが';
    expect(evidenceIssues(g, MASKED).map((i) => i.nodeId)).toEqual(['r_staff']);
  });

  it('markInferred は LLM が付けた印を捨てて、照合の結果だけにする', () => {
    const g = clone(EXAMPLE);
    g.inferred = ['r_staff'];
    g.nodes[3].evidence = '書いていない話';
    expect(markInferred(g, MASKED).inferred).toEqual(['p_dup']);
  });
});

describe('小物', () => {
  it('種類ごとの点・作業を困らせる痛み', () => {
    expect(workNodesOf(EXAMPLE, 'task').map((n) => n.id)).toEqual(['t_close']);
    expect(painsOfTask(EXAMPLE, 't_close')).toEqual(['p_dup']);
  });
});
