import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

// アーキテクチャテスト（docs/design/multi-tenancy.md ADR-5 / §11.2 A1〜A4）。
// 「各ハンドラが毎回 orgId を書く」規律ではなく、構造でテナント分離を守るための検査。
// ESLint（ルートの eslint.config.js の no-restricted-imports）でも同じことを止めている。

const SRC = resolve(__dirname, '..');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === '__tests__' ? [] : walk(p);
    return p.endsWith('.ts') ? [p] : [];
  });
}
const files = walk(SRC).map((p) => ({ rel: relative(SRC, p).replace(/\\/g, '/'), src: readFileSync(p, 'utf8') }));
const PRISMA_IMPORT = /from '(?:\.\.?\/)+utils\/prisma'/;

/**
 * 素の prisma（全テナント横断）を使ってよいファイル。**増やすときは理由を書くこと。**
 * ルートは request.tenant.db（tenantDb）だけを使う。
 */
export const RAW_PRISMA_ALLOWLIST: Record<string, string> = {
  // ── 入口・テナントの仕組みそのもの ──
  'app.ts': '/ready の SELECT 1',
  'middleware/auth.ts': '所属の確認（テナントが決まる前）',
  'tenancy/tenant-db.ts': 'テナントクライアントの実体',
  'tenancy/membership-cache.ts': '所属の確認（テナントが決まる前）',
  // ── 認証の無い経路・組織を選ぶ前の経路 ──
  'routes/auth.ts': 'ログイン・登録・所属一覧・組織の切り替え/作成（組織をまたぐ）',
  'routes/members.ts': '招待のプレビュー/受諾（トークンで招待を逆引き）だけ',
  'routes/webhooks.ts': 'n8n コールバック（共有トークン + orgId 照合）',
  'routes/inbox/line-webhook.ts': 'LINE destination から接続を逆引き（署名検証後は runAsTenant）',
  'routes/billing-webhook.ts': 'Stripe webhook（署名検証済み。組織自体を更新する）',
  'services/memberships.ts': '所属一覧・トークン発行（組織をまたぐ）',
  'services/organizations.ts': '組織の作成・作成上限・作成者ごとのトライアル（組織をまたいで数える）',
  'services/billing/sync.ts': 'Stripe の写し込み（組織自体を更新する）',
  'services/lifecycle.ts': 'シャットダウン時の後始末（状態を FAILED にするだけ）',
  'services/schedule-dispatcher.ts': '定期実行の claim と候補スキャンだけ（claim 後と失敗の記録は runAsTenant + tenantDb）',
  'services/pages/page-token.ts':
    '業務ページの登録トークンのハッシュから組織を逆引きする resolvePageToken だけ（テナントが決まる前）。以降は runAsTenant + tenantDb',
  'services/step-runner.ts':
    '取り残された RUNNING の回収（組織をまたぐ）と、orgId 無しで呼ばれた再開の Task の逆引きだけ。以降は tenantDb',
  'services/flows/queue.ts':
    '業務フローの回収（全組織の FlowRun から止まった・期限切れ・待ちの行を探す）と保持期間の掃除の組織探し、シャットダウン時の印だけ。行ごとの更新・削除は runAsTenant + tenantDb',
  // チャンク 10 で tenantDb に移したもの（task-executor・capability-resolver/executor・adapters・google-auth・
  // integration-sync・rag・inbox の 3 つ）はここに戻さない。組織が決まっているなら tenantDb(orgId) を使う
};

/** raw SQL を書いてよいファイル。どれも "orgId" か "Organization" を条件に含むこと。 */
const RAW_SQL_ALLOWLIST = ['app.ts', 'tenancy/tenant-db.ts', 'routes/files.ts', 'services/rag.ts'];

describe('A1: 素の prisma を import するのは allowlist のファイルだけ', () => {
  const importers = files.filter((f) => PRISMA_IMPORT.test(f.src)).map((f) => f.rel).sort();

  it('allowlist 外に増えていない', () => {
    expect(importers.filter((f) => !(f in RAW_PRISMA_ALLOWLIST))).toEqual([]);
  });

  it('routes 配下は認証の無い経路と組織をまたぐ経路だけ', () => {
    expect(importers.filter((f) => f.startsWith('routes/'))).toEqual([
      'routes/auth.ts',
      'routes/billing-webhook.ts',
      'routes/inbox/line-webhook.ts',
      'routes/members.ts',
      'routes/webhooks.ts',
    ]);
  });

  it('allowlist に使われていないエントリが残っていない（外したら消す）', () => {
    expect(Object.keys(RAW_PRISMA_ALLOWLIST).filter((f) => !importers.includes(f))).toEqual([]);
  });
});

describe('A2: raw SQL は allowlist のファイルだけで、組織の条件を持つ', () => {
  const RAW = /(?:\$(?:queryRaw|executeRaw)(?:<[^>]*>)?\s*|Prisma\.sql)`([\s\S]*?)`/g;
  it('allowlist 外で使っていない', () => {
    const users = files.filter((f) => /\$(queryRaw|executeRaw)/.test(f.src)).map((f) => f.rel).sort();
    expect(users.filter((f) => !RAW_SQL_ALLOWLIST.includes(f))).toEqual([]);
  });
  it('Unsafe 版は使わない', () => {
    expect(files.filter((f) => /\$(queryRaw|executeRaw)Unsafe/.test(f.src)).map((f) => f.rel)).toEqual([]);
  });
  it.each(['routes/files.ts', 'services/rag.ts'])('%s の SQL はすべて "orgId" か "Organization" を含む', (rel) => {
    const src = files.find((f) => f.rel === rel)!.src;
    // 断片（`AND fc."fileId" IN (...)` など）は組織で絞った WHERE に差し込まれるので、文そのものだけを見る
    const sqls = [...src.matchAll(RAW)].map((m) => m[1]).filter((q) => /^\s*(SELECT|INSERT|UPDATE|DELETE)\b/i.test(q));
    expect(sqls.length).toBeGreaterThan(0);
    for (const sql of sqls) expect(/"orgId"|"Organization"/.test(sql)).toBe(true);
  });
});

describe('A3: ai-engine を呼ぶ箇所はすべて aiEngineHeaders() を通す（X-Internal-Token / X-Org-Id）', () => {
  const AI_FETCH = /fetch\(\s*`\$\{(aiEngineUrl|AI_ENGINE_URL|base)\}/g;
  const callers = files.filter((f) => AI_FETCH.test(f.src));
  it('呼び出し箇所が見つかる（検査が空振りしていない）', () => {
    expect(callers.length).toBeGreaterThan(5);
  });
  it.each(callers.map((f) => [f.rel, f] as const))('%s', (_rel, f) => {
    const fetches = [...f.src.matchAll(AI_FETCH)].length;
    const headers = [...f.src.matchAll(/aiEngineHeaders\(/g)].length;
    expect(headers).toBeGreaterThanOrEqual(fetches);
  });
});

describe('A4: ルートは JWT の role / orgId を直接読まない', () => {
  it('request.user のキャストは組織を選ぶ前の経路（auth.ts）と WebSocket（tasks.ts）だけ', () => {
    const users = files
      .filter((f) => f.rel.startsWith('routes/') && /request\.user as/.test(f.src))
      .map((f) => f.rel)
      .sort();
    expect(users).toEqual(['routes/auth.ts', 'routes/tasks.ts']);
  });
  it('payload.role / request.user.role で権限を判定していない（E4 の再発防止）', () => {
    const bad = files.filter(
      (f) => f.rel.startsWith('routes/') && /(payload|request\.user)(\s+as\s+[^)]*\))?\.role\s*[!=]==/.test(f.src),
    );
    expect(bad.map((f) => f.rel)).toEqual([]);
  });
});

describe('A5: process.env を読むのは config/env.ts だけ（CLAUDE.md「環境変数の読み口は1か所」）', () => {
  it('src/ のほかのファイルは process.env に触れない', () => {
    const offenders = files
      .filter((f) => f.rel !== 'config/env.ts')
      // コメント中の言及は数えない（行頭の // と * の行を落とす）
      .filter((f) =>
        f.src
          .split('\n')
          .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
          .some((line) => /\bprocess\.env\b/.test(line)),
      )
      .map((f) => f.rel);
    expect(offenders).toEqual([]);
  });
});

describe('A6: 業務フローとキャンバスの経路は n8n の public API に触れない（docs/design/canvas-home.md D9・T22・§8.4）', () => {
  const FLOW_FILES = files.filter(
    (f) => f.rel === 'routes/flows.ts' || f.rel === 'routes/canvas.ts' || f.rel.startsWith('services/flows/'),
  );
  /** コメントを除いたコード（説明の文に名前が出るのは構わない） */
  const code = (src: string) =>
    src
      .split('\n')
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join('\n');

  it('対象のファイルがある（検査が空振りしていない）', () => {
    expect(FLOW_FILES.map((f) => f.rel)).toEqual(expect.arrayContaining(['routes/flows.ts', 'routes/canvas.ts', 'services/flows/store.ts']));
  });
  it('n8n-workflow-builder を import せず、n8nApiKey と /api/v1/ を参照しない', () => {
    const bad = FLOW_FILES.filter((f) => /n8n-workflow-builder|n8nApiKey|\/api\/v1\//.test(code(f.src))).map((f) => f.rel);
    expect(bad).toEqual([]);
  });
  it('eval / new Function / node:vm を使わない（T2）', () => {
    const bad = FLOW_FILES.filter((f) => /\beval\s*\(|new\s+Function\s*\(|['"](node:)?vm['"]/.test(code(f.src))).map((f) => f.rel);
    expect(bad).toEqual([]);
  });  it('運営向けリンク（public API を読むだけの services/n8n/part-editor）を使うのは routes/flows.ts だけで、運営の判定の後にだけ呼ぶ', () => {
    const importers = FLOW_FILES.filter((f) => /n8n\/part-editor/.test(code(f.src))).map((f) => f.rel);
    expect(importers).toEqual(['routes/flows.ts']);
    const route = FLOW_FILES.find((f) => f.rel === 'routes/flows.ts')!.src;
    expect(route).toMatch(/admin && p\.via\.kind === 'n8n' \? await partEditorUrl\(/);
    const editor = files.find((f) => f.rel === 'services/n8n/part-editor.ts')!.src;
    // 読むだけ（GET）。作る・変える・消すメソッドが無い
    expect(code(editor)).toMatch(/method: 'GET'/);
    expect(code(editor)).not.toMatch(/method: '(POST|PUT|PATCH|DELETE)'/);
  });
  it('部品の呼び出しの共通部分（services/n8n/webhook-call.ts）は public API に触れない', () => {
    const src = files.find((f) => f.rel === 'services/n8n/webhook-call.ts')!.src;
    expect(/n8nApiKey|\/api\/v1\/|n8n-workflow-builder/.test(code(src))).toBe(false);
  });
  it('業務の設計（動的ワークフロー）の経路も n8n の public API・n8n-workflow-builder・webhook に触れない（docs/design/dynamic-workflow.md §4）', () => {
    const design = files.filter((f) => f.rel === 'routes/flow-design.ts' || f.rel.startsWith('services/flow-design/'));
    expect(design.map((f) => f.rel)).toEqual(expect.arrayContaining(['routes/flow-design.ts', 'services/flow-design/adopt.ts']));
    const bad = design.filter((f) => /n8n|\/api\/v1\/|\/webhook\//i.test(code(f.src))).map((f) => f.rel);
    expect(bad).toEqual([]);
  });
  it('n8n への書き出し（shared-types の flow-export-n8n。発表用）は gateway のどこからも読まない', () => {
    expect(files.filter((f) => /flow-export-n8n|exportFlowToN8n/.test(code(f.src))).map((f) => f.rel)).toEqual([]);
    const index = readFileSync(resolve(SRC, '../../../packages/shared-types/src/index.ts'), 'utf8');
    expect(index).not.toMatch(/flow-export-n8n/);
  });
  it('部品の URL は webhook/parts/<key> の 1 か所だけで組み立てる（T6・T7）', () => {
    const builders = FLOW_FILES.filter((f) => /\/webhook\//.test(code(f.src))).map((f) => f.rel);
    expect(builders).toEqual(['services/flows/part-client.ts']);
    const src = code(FLOW_FILES.find((f) => f.rel === 'services/flows/part-client.ts')!.src);
    expect(src.match(/\/webhook\/[^`'"]*/g)).toEqual(['/webhook/parts/${key}']);
  });
});
