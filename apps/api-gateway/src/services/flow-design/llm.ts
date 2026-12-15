// 動的ワークフローの LLM の口（docs/design/dynamic-workflow.md §3.8）。
//
// ■ ここが差し替えの境目
//   設計の層は LLM を `FlowDesignLlm` 越しにだけ呼ぶ（抽出 `extractAsIs` と下書き `draftToBe` の 2 つ）。実装は
//     - fixture    … 決まった返事を返す（CI・テスト・評価の既定）
//     - claude-cli … 手元で本物を試すだけ（Claude Code CLI を子プロセスで呼ぶ。llm-claude-cli.ts。テストでは呼ばない）
//     - ai-engine  … 将来の本番の口（ai-engine に /flow-design/asis・/flow-design/tobe を足して LLMRouter を通す）。いまは空
//   本番の LLM 呼び出しは必ず ai-engine の LLMRouter を通す（CLAUDE.md）。claude-cli は本番では選べない（config）。
// ■ 返すのは「生の JSON の値」だけ
//   形の検査（work-graph / flow-proposal）・やり直し・根拠の照合は呼ぶ側（asis.ts / tobe.ts）がする。LLM の言うことは信用しない。
// ■ 渡すもの
//   伏せ字済みの文章と、確認済みの業務グラフだけ。利用者の文章は指示（system）に混ぜず資料（material）に入れる（K92）。

import type { ViewProfile, WorkGraph } from '@org-ai/shared-types';
import type { FlowDesignCandidates } from './candidates';

export const ASIS_PROMPT_VERSION = 'asis-2';
export const TOBE_PROMPT_VERSION = 'tobe-3';

export interface AsIsRequest {
  maskedText: string;
  profile: ViewProfile;
  /** 1 回目が検査に落ちたときの問題点（場所と文言だけ。やり直しは 1 回） */
  retryIssues?: string[];
}

export interface ToBeRequest {
  graph: WorkGraph;
  candidates: FlowDesignCandidates;
  profile: ViewProfile;
  retryIssues?: string[];
}

export interface FlowDesignLlm {
  /** 'fixture' | 'claude-cli' | 'ai-engine' など（記録と画面の表示だけ） */
  readonly name: string;
  /** 文章を業務グラフ（As-Is）に分ける。生の JSON の値を返す */
  extractAsIs(req: AsIsRequest): Promise<unknown>;
  /** 確認済みの業務グラフからフロー案（To-Be）を下書きする。生の JSON の値を返す */
  draftToBe(req: ToBeRequest): Promise<unknown>;
}

/** LLM が使えない・失敗した（ルートは 503 / 502 にする。上流の生のエラー文は利用者に返さない） */
export class FlowDesignLlmError extends Error {
  constructor(
    readonly code: 'FLOW_DESIGN_LLM_UNAVAILABLE' | 'FLOW_DESIGN_LLM_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'FlowDesignLlmError';
  }
}

// ── fixture ───────────────────────────────────────────────

export interface FixtureLlmOptions {
  /** 1 回目・2 回目…に返す値（足りなければ最後の値をくり返す） */
  asIs: unknown[];
  toBe: unknown[];
}

export interface FixtureLlm extends FlowDesignLlm {
  readonly calls: { kind: 'asis' | 'tobe'; request: AsIsRequest | ToBeRequest }[];
}

/** 決まった返事を返す LLM（テスト・評価・CI）。呼ばれた中身は `calls` に残る（伏せ字漏れの検査に使う） */
export function fixtureLlm(opts: FixtureLlmOptions): FixtureLlm {
  const calls: FixtureLlm['calls'] = [];
  let a = 0;
  let t = 0;
  const pick = (list: unknown[], i: number) => structuredClone(list[Math.min(i, list.length - 1)]);
  return {
    name: 'fixture',
    calls,
    async extractAsIs(request) {
      calls.push({ kind: 'asis', request });
      if (opts.asIs.length === 0) throw new FlowDesignLlmError('FLOW_DESIGN_LLM_FAILED', 'フィクスチャがありません');
      return pick(opts.asIs, a++);
    },
    async draftToBe(request) {
      calls.push({ kind: 'tobe', request });
      if (opts.toBe.length === 0) throw new FlowDesignLlmError('FLOW_DESIGN_LLM_FAILED', 'フィクスチャがありません');
      return pick(opts.toBe, t++);
    },
  };
}

// ── ai-engine（将来の本番の口。いまは空） ───────────────────────────

/**
 * ai-engine の `/flow-design/asis` `/flow-design/tobe`（未実装）を呼ぶ口。実装するときは `aiEngineHeaders()` を付けて
 * fetch し（architecture.test.ts の A3）、ai-engine 側は LLMRouter に TaskKind を 1 つ足して呼ぶ（AILog・PII 検知・月間回数に乗る）。
 */
export function aiEngineFlowDesignLlm(): FlowDesignLlm {
  const unavailable = async (): Promise<never> => {
    throw new FlowDesignLlmError('FLOW_DESIGN_LLM_UNAVAILABLE', '業務の設計の AI はまだ使えません（準備中）');
  };
  return { name: 'ai-engine', extractAsIs: unavailable, draftToBe: unavailable };
}

/** LLM が返した文字から JSON の値を取り出す（```json の囲み・前後の説明文を落とす）。取り出せなければ null */
export function parseJsonFromText(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const body = fenced ? fenced[1] : trimmed;
  try {
    return JSON.parse(body);
  } catch {
    const start = body.indexOf('{');
    const end = body.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      return JSON.parse(body.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}
