// To-Be の候補出し（docs/design/dynamic-workflow.md §3.5 の (1)）。**LLM なし・規則だけ。**
//
// 業務グラフの作業・道具・情報のラベルと根拠の語から、既存のテンプレート・部品カタログ・データ資源のうち
// 使えそうなものを引く。LLM にはこの候補と**カタログ全体のキー**（＝使ってよいものの許可リスト）を渡す。
// カタログに無い部品は下書きで使っても検証（checkProposal）で落ちる。欲しい部品は gaps の needs_part に出るだけ。

import {
  FLOW_DATA_RESOURCE_KEYS,
  FLOW_PARTS,
  FLOW_TEMPLATES,
  FLOW_TEMPLATE_KEYS,
  type FlowDataResource,
  type FlowTemplateKey,
  type WorkGraph,
} from '@org-ai/shared-types';

/** カタログの版（案と一緒に保存する。同じ入力・同じ版なら同じ案＝§3.8） */
export const FLOW_DESIGN_CATALOG_VERSION = `parts-${FLOW_PARTS.length}.templates-${FLOW_TEMPLATE_KEYS.length}`;

const TEMPLATE_WORDS: Record<FlowTemplateKey, readonly string[]> = {
  proposal: ['提案', '企画'],
  estimate: ['見積'],
  invoice: ['請求', '支払'],
  sns_post: ['SNS', '投稿', 'インスタ', 'お知らせ', '告知'],
};

const PART_WORDS: Record<string, readonly string[]> = {
  google_doc: ['文書', 'ドキュメント', '資料', '報告'],
  google_sheet: ['表', 'シート', '一覧', '台帳'],
  slack_notify: ['Slack', 'スラック'],
  email_send: ['メール'],
  pdf_make: ['PDF'],
};

const DATA_WORDS: Record<FlowDataResource, readonly string[]> = {
  deal: ['商談', '案件', '見込み'],
  project: ['工事', '現場'],
  vendor: ['業者', '仕入', '取引先'],
  cost_entry: ['原価', '経費', '領収書', 'レシート'],
  deliverable: ['成果物'],
};

export interface FlowDesignCandidate<K extends string> {
  key: K;
  title: string;
  /** 当たった語（候補の理由として画面と LLM に出す） */
  words: string[];
}

export interface FlowDesignCandidates {
  catalogVersion: string;
  templates: FlowDesignCandidate<FlowTemplateKey>[];
  parts: FlowDesignCandidate<string>[];
  dataResources: FlowDesignCandidate<FlowDataResource>[];
  /** 使ってよい部品のキー（カタログ全体） */
  allowedParts: string[];
  allowedDataResources: FlowDataResource[];
}

function hits(text: string, words: readonly string[]): string[] {
  const hay = text.normalize('NFKC').toLowerCase();
  return words.filter((w) => hay.includes(w.normalize('NFKC').toLowerCase()));
}

/** 業務グラフの語でカタログを引く。当たりの多い順（同じなら定義の並び）。同じグラフなら毎回同じ */
export function findCandidates(graph: Pick<WorkGraph, 'nodes'>): FlowDesignCandidates {
  const text = graph.nodes
    .filter((n) => n.kind === 'task' || n.kind === 'tool' || n.kind === 'info' || n.kind === 'trigger')
    .map((n) => `${n.label} ${n.evidence}`)
    .join('\n');
  const rank = <T extends { words: string[] }>(xs: T[]) =>
    xs
      .map((x, i) => ({ x, i }))
      .filter(({ x }) => x.words.length > 0)
      .sort((a, b) => b.x.words.length - a.x.words.length || a.i - b.i)
      .map(({ x }) => x);
  return {
    catalogVersion: FLOW_DESIGN_CATALOG_VERSION,
    templates: rank(FLOW_TEMPLATE_KEYS.map((key) => ({ key, title: FLOW_TEMPLATES[key].name, words: hits(text, TEMPLATE_WORDS[key]) }))),
    parts: rank(FLOW_PARTS.map((p) => ({ key: p.key, title: p.title, words: hits(text, PART_WORDS[p.key] ?? []) }))),
    dataResources: rank(FLOW_DATA_RESOURCE_KEYS.map((key) => ({ key, title: key, words: hits(text, DATA_WORDS[key]) }))),
    allowedParts: FLOW_PARTS.map((p) => p.key),
    allowedDataResources: [...FLOW_DATA_RESOURCE_KEYS],
  };
}
