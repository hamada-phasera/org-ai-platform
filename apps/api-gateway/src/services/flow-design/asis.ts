// As-Is の抽出（docs/design/dynamic-workflow.md §3.4）。LLM の出力を信用せず、決まった検査に通す。
//
// 1. LLM に抽出させる（FlowDesignLlm.extractAsIs）
// 2. 形と構造（workGraphSchema）と根拠の照合（evidenceIssues）に通す
// 3. どちらかに問題があれば、問題点（場所と文言だけ）を渡して **1 回だけ** やり直させる
// 4. やり直しても形が壊れていればエラー（黙って通さない）。根拠が文章に無い点は「推測」の印にして返す
//    （LLM が付けた印は捨て、照合の結果だけにする＝ markInferred）
// ⚠️ 文章・グラフの中身はログに出さない。

import {
  checkWorkGraph,
  evidenceIssues,
  markInferred,
  workGraphSchema,
  type ViewProfile,
  type WorkGraph,
  type WorkGraphIssue,
} from '@org-ai/shared-types';
import { ASIS_PROMPT_VERSION, type FlowDesignLlm } from './llm';

export class FlowDesignInvalidOutputError extends Error {
  constructor(
    readonly stage: 'asis' | 'tobe',
    readonly issues: string[],
  ) {
    super(stage === 'asis' ? 'AI の出力を今のやり方の図にできませんでした' : 'AI の出力をフローの案にできませんでした');
    this.name = 'FlowDesignInvalidOutputError';
  }
}

export interface AsIsResult {
  graph: WorkGraph;
  /** 欠け（聞き返しのフォームで 1 回だけ聞く） */
  gaps: WorkGraphIssue[];
  /** LLM を呼んだ回数（1 か 2） */
  attempts: number;
  promptVersion: string;
}

function schemaIssues(raw: unknown): { graph: WorkGraph | null; issues: string[] } {
  const parsed = workGraphSchema.safeParse(raw);
  if (parsed.success) return { graph: parsed.data, issues: [] };
  if (raw === null || typeof raw !== 'object') return { graph: null, issues: ['(全体): JSON のオブジェクトではありません'] };
  return { graph: null, issues: parsed.error.issues.slice(0, 20).map((i) => `${i.path.join('.') || '(全体)'}: ${i.message}`) };
}

export async function extractAsIs(
  llm: FlowDesignLlm,
  input: { maskedText: string; profile: ViewProfile },
): Promise<AsIsResult> {
  let attempts = 0;
  let retryIssues: string[] | undefined;
  for (;;) {
    attempts += 1;
    const raw = await llm.extractAsIs({ maskedText: input.maskedText, profile: input.profile, retryIssues });
    const { graph, issues } = schemaIssues(raw);
    const evidence = graph ? evidenceIssues(graph, input.maskedText) : [];
    if (graph && (evidence.length === 0 || attempts >= 2)) {
      const marked = markInferred(graph, input.maskedText);
      return { graph: marked, gaps: checkWorkGraph(marked).filter((i) => i.level === 'gap'), attempts, promptVersion: ASIS_PROMPT_VERSION };
    }
    if (attempts >= 2) throw new FlowDesignInvalidOutputError('asis', issues);
    retryIssues = graph
      ? evidence.map((e) => `nodes.${e.index}.evidence: 資料の文にそのまま無い引用です。資料から 1 文字も変えずに写してください`)
      : issues;
  }
}
