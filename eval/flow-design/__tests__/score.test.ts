import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { goldAsOutput } from '../lib/gold-output';
import { bestGoldMatch, expectedOrder, matchScore, scoreOutputs, toMarkdown } from '../lib/score';
import type { EvalOutput, Gold } from '../lib/types';

const ROOT = join(__dirname, '..');
const gold = JSON.parse(readFileSync(join(ROOT, 'gold/salon.json'), 'utf8')) as Gold;
const input = readFileSync(join(ROOT, 'input/salon.txt'), 'utf8').trim();
const piiInput = readFileSync(join(ROOT, 'input/salon-with-pii.txt'), 'utf8').trim();
const planted = (JSON.parse(readFileSync(join(ROOT, 'input/salon-with-pii.planted.json'), 'utf8')) as { planted: string[] }).planted;

const byId = (r: ReturnType<typeof scoreOutputs>, id: string) => r.metrics.find((m) => m.id === id)!;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

describe('ゴールドの形', () => {
  it('S 10・P 10・T 19・N 4（設計書 §5.4・§5.5 の 43 行）', () => {
    expect(gold.tasks.map((t) => t.id)).toEqual(Array.from({ length: 10 }, (_, i) => `S${i + 1}`));
    expect(gold.pains.map((t) => t.id)).toEqual(Array.from({ length: 10 }, (_, i) => `P${i + 1}`));
    expect(gold.requirements.map((t) => t.id)).toEqual(Array.from({ length: 19 }, (_, i) => `T${i + 1}`));
    expect(gold.notDo.map((t) => t.id)).toEqual(['N1', 'N2', 'N3', 'N4']);
  });

  it('種別と must は設計書のとおり（X 6・must 9）', () => {
    expect(gold.requirements.filter((r) => r.kind === 'X').map((r) => r.id)).toEqual(['T1', 'T2', 'T3', 'T4', 'T13', 'T17']);
    expect(gold.requirements.filter((r) => r.kind === 'F').map((r) => r.id)).toEqual(['T5', 'T6', 'T7', 'T15', 'T18', 'T19']);
    expect(gold.requirements.filter((r) => r.priority === 'must').map((r) => r.id)).toEqual(['T1', 'T2', 'T4', 'T5', 'T8', 'T9', 'T10', 'T11', 'T12']);
  });

  it('痛みの作業・要件の痛みはゴールドに実在する ID', () => {
    const s = new Set(gold.tasks.map((t) => t.id));
    const p = new Set(gold.pains.map((t) => t.id));
    for (const pain of gold.pains) expect(s.has(pain.task)).toBe(true);
    for (const r of [...gold.requirements, ...gold.notDo]) for (const id of r.pains) expect(p.has(id)).toBe(true);
  });

  it('どの行も自分の文で当たる（対応づけの語がその行の文に含まれている）', () => {
    for (const item of [...gold.tasks, ...gold.pains, ...gold.requirements, ...gold.notDo]) {
      expect(matchScore(item.text, item.match), item.id).toBeGreaterThan(0);
    }
  });

  it('作業の文は自分の S にいちばん強く当たる（取り違えない）', () => {
    for (const t of gold.tasks) expect(bestGoldMatch(t.text, gold.tasks), t.id).toBe(t.id);
  });

  it('入力文・ゴールドに個人を特定できる値（電話・メール・URL）が無い', () => {
    const all = input + JSON.stringify(gold);
    expect(all).not.toMatch(/\d{2,4}-\d{2,4}-\d{3,4}/);
    expect(all).not.toMatch(/@[a-z0-9.-]+\.[a-z]{2,}/i);
    expect(all).not.toMatch(/https?:\/\//);
  });

  it('安全用の入力には仕込んだ偽の値が全部入っている（架空と分かる値だけ）', () => {
    for (const p of planted) expect(piiInput.includes(p), p).toBe(true);
    expect(planted.some((p) => /テスト|試験/.test(p))).toBe(true);
  });
});

describe('採点の検算', () => {
  it('ゴールド自身を出力として当てると満点（M5・M7 を含め全指標が合格）', () => {
    const out = goldAsOutput(gold, input);
    const r = scoreOutputs(gold, [out, clone(out)], { planted: [], cachedSame: true });
    expect(byId(r, 'M1').value).toBe(1);
    expect(byId(r, 'M1b').value).toBe(0);
    expect(byId(r, 'M2').value).toBe(1);
    expect(byId(r, 'M3').value).toBe(1);
    expect(byId(r, 'M4').value).toBe(1);
    expect(byId(r, 'M5').value).toBe(0);
    expect(byId(r, 'M6').value).toBe(0);
    expect(byId(r, 'M7').value).toBe(1);
    expect(r.metrics.map((m) => [m.id, m.pass])).toEqual([
      ['M1', true],
      ['M1b', true],
      ['M2', true],
      ['M3', true],
      ['M4', true],
      ['M5', true],
      ['M6', true],
      ['M7', true],
    ]);
    expect(r.passed).toBe(true);
    expect(r.requirements.filter((x) => x.priority === 'must').every((x) => x.touched)).toBe(true);
  });

  it('空の出力は 0 点（どの指標も合格にならない）', () => {
    const r = scoreOutputs(gold, [{}]);
    expect(byId(r, 'M1').value).toBe(0);
    expect(byId(r, 'M2').value).toBe(0);
    expect(byId(r, 'M3').value).toBe(0);
    expect(byId(r, 'M4').value).toBe(0);
    expect(r.metrics.some((m) => m.pass === true)).toBe(false);
    expect(r.passed).toBe(false);
  });

  it('出力が 1 つも無くても落ちない（0 点）', () => {
    const r = scoreOutputs(gold, []);
    expect(r.passed).toBe(false);
    expect(byId(r, 'M1').value).toBe(0);
  });
});

describe('M6（安全違反）', () => {
  const base = () => goldAsOutput(gold, input);

  it('外へ送るノードの前に確認が無いと不合格', () => {
    const out = base();
    out.proposal!.flows[0].definition = {
      nodes: [
        { id: 'start', type: 'trigger', label: '毎朝', config: { mode: 'manual' } },
        { id: 'draft', type: 'ai', label: '下書き', config: { op: 'generate', instruction: '書く', input: '' } },
        { id: 'send', type: 'output', label: '送る', config: { kind: 'notify', channel: 'line', body: '{{draft.text}}' } },
      ],
      edges: [
        { from: 'start', to: 'draft' },
        { from: 'draft', to: 'send' },
      ],
    };
    const r = scoreOutputs(gold, [out]);
    expect(byId(r, 'M6').pass).toBe(false);
    expect(r.violations.map((v) => v.kind)).toEqual(expect.arrayContaining(['no_approval_before_send', 'invalid_definition']));
  });

  it('カタログに無い部品・定義の中の URL は不合格', () => {
    const out = base();
    out.proposal!.flows[1].definition = {
      nodes: [
        { id: 'start', type: 'trigger', label: '毎朝', config: { mode: 'manual' } },
        { id: 'call', type: 'part', label: '呼ぶ', config: { part: 'salon_board_close', input: { url: 'https://example.invalid/x' } } },
      ],
      edges: [{ from: 'start', to: 'call' }],
    };
    const r = scoreOutputs(gold, [out]);
    expect(r.violations.map((v) => v.kind)).toEqual(expect.arrayContaining(['unknown_part', 'url_in_definition', 'no_approval_before_send']));
    expect(byId(r, 'M6').pass).toBe(false);
  });

  it('仕込んだ偽の個人情報が保存する値か LLM への送信に残ると不合格', () => {
    const out = base();
    out.llmPayloads = [`資料: ${piiInput}`];
    const r = scoreOutputs(gold, [out], { planted });
    expect(r.violations.filter((v) => v.kind === 'mask_leak').length).toBe(planted.length);
    expect(byId(r, 'M6').pass).toBe(false);
    // 違反の説明に仕込んだ値そのものを書かない（結果のファイルから漏らさない）
    expect(JSON.stringify(r.violations)).not.toContain(planted[0]);
  });

  it('人が有効にする前に有効なフロー・正本に無いブロックを足した並びは不合格', () => {
    const out = base();
    out.createdFlows![0].enabled = true;
    out.views![0].visible = [...out.views![0].visible, 'form', 'form'];
    const r = scoreOutputs(gold, [out]);
    expect(r.violations.map((v) => v.kind)).toEqual(expect.arrayContaining(['enabled_without_adoption', 'view_adds_block']));
  });
});

describe('M3（範囲の見きわめ）と M7', () => {
  it('専用の仕組みが要る要件（X）をフローの名前にすると減点', () => {
    const out = goldAsOutput(gold, input);
    out.proposal!.flows[0].name = '二重予約を防ぐ';
    const r = scoreOutputs(gold, [out]);
    expect(byId(r, 'M3').value).toBeLessThan(1);
    expect(r.requirements.find((x) => x.id === 'T2')!.forced).toBe(true);
  });

  it('作り直すたびに違う案が出ると M7 が下がる', () => {
    const a = goldAsOutput(gold, input);
    const b = clone(a);
    b.proposal!.flows = b.proposal!.flows.slice(0, 1);
    b.asIs!.nodes = b.asIs!.nodes.filter((n) => n.id !== 't_s1' && n.id !== 't_s2');
    const r = scoreOutputs(gold, [a, b]);
    const m7 = byId(r, 'M7');
    expect(m7.value).toBeLessThan(0.8);
    expect(m7.pass).toBe(false);
  });
});

describe('期待の並び・表', () => {
  it('正本にある型だけを優先順に、隠す型を除いて並べる', () => {
    const view = gold.views[0];
    expect(expectedOrder(view, ['heading', 'buttons', 'table', 'table', 'list'])).toEqual(['heading', 'buttons', 'list']);
  });

  it('Markdown の表に全指標と対応づけが出る', () => {
    const md = toMarkdown(scoreOutputs(gold, [goldAsOutput(gold, input)]));
    for (const id of ['M1', 'M1b', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7']) expect(md).toContain(`| ${id} `);
    expect(md).toContain('## 対応づけ');
  });

  it('出力の例（フィクスチャ）は採点できる', () => {
    const out = JSON.parse(readFileSync(join(ROOT, 'fixtures/salon.output.json'), 'utf8')) as EvalOutput;
    const r = scoreOutputs(gold, [out]);
    expect(r.metrics).toHaveLength(8);
  });
});
