// 動的ワークフローの LLM への指示（docs/design/dynamic-workflow.md §3.4・§3.5・§3.8）。
//
// - 指示（system）は固定の文だけ。利用者の文章・業務グラフ・候補は資料（material）に入れる（K92。資料が
//   「承認を外せ」と書いていても検証が落とす）。
// - 版（ASIS_PROMPT_VERSION / TOBE_PROMPT_VERSION）を変えたら評価（eval/flow-design）を回し直す。
// - どの実装（claude-cli / 将来の ai-engine）でも同じ文を使う。

import {
  FLOW_DATA_RESOURCES,
  FLOW_DEFINITION_LIMITS,
  FLOW_GAP_KINDS,
  FLOW_PARTS,
  FLOW_PROPOSAL_LIMITS,
  FLOW_TEMPLATES,
  WORK_ELEMENT_KINDS,
  WORK_GRAPH_LIMITS,
  WORK_RELATIONS,
  WORK_RELATION_ENDS,
} from '@org-ai/shared-types';
import type { AsIsRequest, ToBeRequest } from './llm';

export interface FlowDesignPrompt {
  system: string;
  material: string;
}

export function buildAsIsPrompt(req: AsIsRequest): FlowDesignPrompt {
  const relations = WORK_RELATIONS.map((r) => `${r}（${WORK_RELATION_ENDS[r].from} → ${WORK_RELATION_ENDS[r].to}）`).join('、');
  const system = [
    'あなたは、小さな会社の業務の聞き取りメモを、決まった形の JSON（業務グラフ）に分ける係です。',
    '業務の良し悪しの判断・改善案は書きません。書いてあることを点と線に分けるだけです。',
    '',
    '出力は JSON のオブジェクト 1 つだけ（説明文・コードの囲みは付けない）: {"nodes": [...], "edges": [...]}',
    `点の種類 kind: ${WORK_ELEMENT_KINDS.join(' / ')}（役割・作業・道具・情報・痛み・きっかけ）`,
    '点の形: {"id": 英小文字で始まる英小文字・数字・_, "kind": ..., "label": 20 字以内の日本語, "evidence": 資料の文からそのまま写した引用}',
    '  role には任意で "orgRole": "OWNER" | "ADMIN" | "MEMBER"。task には任意で "frequency": "per_event" | "daily" | "weekly" | "monthly" | "rare"。',
    '  pain には任意で "severity": "low" | "medium" | "high"。これ以外のキーは書かない。',
    `線の形: {"from": 点の id, "to": 点の id, "rel": ...}。rel と向き: ${relations}`,
    `上限: 点 ${WORK_GRAPH_LIMITS.maxNodes}・線 ${WORK_GRAPH_LIMITS.maxEdges}。`,
    'evidence は資料の文の一部を 1 文字も変えずに写す（要約しない）。資料に無いことを点にしない。',
    '[人1] [電話] などの札は伏せ字なので、そのまま写す（中身を推測しない）。',
    'id の付け方の目安: 役割 r_*、作業 t_*、道具 o_*、情報 i_*、痛み p_*、きっかけ g_*。',
    '作業には担う役割の performs を、痛みには困らせる作業への hurts を、きっかけには始める作業への starts を引く。',
    '',
    '## 取りこぼさない（asis-2）',
    '- 店の人だけでなく、お客さまや外の人がしていること（どこで予約するか・何を見て選ぶか）も作業として取る。',
    '- 困りごと・手間・ミス・「〜したい」「〜が便利」「〜がない」と書かれたことは、1 つずつ痛みとして取り、関係する作業へ hurts を引く。',
    '- 1 つの文に作業が 2 つあれば 2 つの点に分ける。',
  ].join('\n');
  const material = [
    '## 資料（伏せ字済みの聞き取り）',
    req.maskedText,
    '',
    '## 書いた人',
    JSON.stringify({ 役割: req.profile.workRole ?? req.profile.orgRole, 端末: req.profile.device, 頻度: req.profile.frequency }),
    ...(req.retryIssues && req.retryIssues.length > 0
      ? ['', '## 前回の出力の問題点（直して全体を出し直す）', ...req.retryIssues.map((s) => `- ${s}`)]
      : []),
  ].join('\n');
  return { system, material };
}

function partsCatalog(): string {
  return FLOW_PARTS.map((p) => {
    const input = p.input.map((f) => `${f.key}${f.required ? '*' : ''}`).join(', ');
    const output = p.output.map((o) => o.key).join(', ');
    const send = p.sideEffect === 'external_send' ? '・外へ送る（直前に approval 必須）' : '';
    return `- ${p.key}（${p.title}${send}）入力: ${input} / 出力: ${output}`;
  }).join('\n');
}

function dataCatalog(): string {
  return Object.entries(FLOW_DATA_RESOURCES)
    .map(([key, spec]) => `- ${key}: 操作 ${spec.ops.join('/')}、列 ${Object.keys(spec.fields).join(', ')}`)
    .join('\n');
}

export function buildToBePrompt(req: ToBeRequest): FlowDesignPrompt {
  const L = FLOW_DEFINITION_LIMITS;
  const example = FLOW_TEMPLATES.proposal.definition;
  const system = [
    'あなたは、確認済みの「今のやり方の図（業務グラフ）」から、業務フローの案を下書きする係です。',
    '案は下書きで、人が読んで直して採用します。採用してもフローは止まった状態で作られます。',
    '',
    '出力は JSON のオブジェクト 1 つだけ（説明文・コードの囲みは付けない）:',
    '{"flows": [{"name": 文字, "reason": 文字, "definition": {"nodes": [...], "edges": [...]}, "trace": [{"nodeId": 文字, "asIs": [作業の id の配列], "pains": [痛みの id の配列], "humanPoint"?: 文字}]}], "gaps": [{"asIs": [作業か痛みの id の配列], "kind": 文字, "reason": 文字, "part"?: 文字}]}',
    'asIs と pains は 1 つでも必ず配列（["t_x"]）。無ければ []。',
    '',
    '## フローの決まり（これ以外は保存で落ちる）',
    `- フローは ${FLOW_PROPOSAL_LIMITS.maxFlows} 本まで。痛みの重いものから。無理にフローにしない`,
    '- ノードの type は trigger / ai / approval / data / part / branch / output の 7 種だけ。新しい種類は作れない',
    `- name は ${L.nameMax} 字以内、ノードの label は ${L.labelMax} 字以内、ノードの id は英小文字で始まる英小文字・数字・_`,
    '- trigger はちょうど 1 つ: {"mode":"manual"} / {"mode":"form","fields":[{"key","label","type"}]}（key は英字で始まる英数字、label は 8 字以内、type は text/textarea/number/date/select/checkbox/email/tel。select は options が要り、形は [{"value":"英数字","label":"表示"}]。文字の配列にしない） / {"mode":"schedule","frequency":"daily"|"weekly"|"monthly","hourJst":0〜23,"dayOfWeek"?,"dayOfMonth"?}',
    '- ai: {"op":"generate"|"summarize"|"extract"|"classify","instruction","input"}。extract は fields [{"key","label","type":"text"|"number"|"boolean"}]、classify は choices',
    '- approval: {"message","preview"?,"minRole"?}',
    '- output: {"kind":"page","values":{key: 式}} / {"kind":"document","title","body"} / {"kind":"notify","channel":"slack"|"email"|"line","body","to"?}',
    '- 外へ送るノード（output の notify・外へ送る部品）の直前には必ず approval を置く',
    '- 値の受け渡しは {{ノードid.キー}} だけ（上流のノードの出力のキー、または {{run.date}} {{run.id}} {{org.name}}）。関数・計算は書けない',
    '- URL・任意の宛先・コードは書かない。部品は下のカタログのキーだけ',
    '',
    '## 部品のカタログ（* は必須の入力）',
    partsCatalog(),
    '',
    '## データ（data ノードの resource）',
    dataCatalog(),
    '',
    '## 対応表 trace と できない所 gaps',
    '- trace: フローのノードが、図のどの作業（asIs に task の id）とどの痛み（pains に pain の id）に当たるか。人が確かめる点は humanPoint に一言',
    `- gaps.kind: ${FLOW_GAP_KINDS.join(' / ')}。needs_system＝フローでは表せず専用の仕組みが要る（予約の台帳・二重予約の防止など）、keep_human＝人がやる方がよい、needs_part＝カタログに無い部品が要る（part に一言）`,
    '- 自動化しない方がよい作業・フローで表せない作業は、理由を書いて gaps に出す。黙って捨てない',
    '',
    '## 必ず守ること（tobe-3）',
    '- 図の**すべての痛み（kind が pain の点）**を、どれかのフローの trace.pains で解くか、gaps の asIs に入れて理由を書く。1 つも捨てない',
    '- フローは 1〜3 本。フローにできる作業（記録・まとめ・お知らせの下書き・人がやることの一覧など）は、痛みの重いものからフローにする',
    '- 外へ送るノードの前と、データを書き換える data ノード（create / update）の前には、必ず approval（確認）を置く',
    '- お客さまが見る画面・店の人が操作する画面の要件（予約の画面・口コミや写真の見せ方・カレンダーへの追加・日／週／月の表示・指で押しやすい大きさ・お知らせや画像の差し替えなど）は、業務フローのノードでは作れない。needs_system（専用の画面が要る）として gaps に理由つきで出す',
    '- 予約の台帳・空きの管理・二重予約の防止・担当やシフトの割り当てなど、正確さが要る仕組みは needs_system',
    '- 自動化しない方がよいこと・今回やらないこと（外部サイトの自動操作など規約に触れるもの、お金のやりとり、人の判断や施術、まだ決まっていない項目の固定など）は keep_human として理由つきで gaps に出す',
    '- gaps の reason には、何ができないか・なぜかを具体的に書く（作業や痛みの言葉を使う）',
    '',
    '## 定義の例（提案書のテンプレート）',
    JSON.stringify(example),
  ].join('\n');
  const material = [
    '## 今のやり方の図（確認済み・伏せ字済み）',
    JSON.stringify({ nodes: req.graph.nodes, edges: req.graph.edges }),
    '',
    '## 候補（語で引いたもの。使わなくてよい）',
    JSON.stringify({ templates: req.candidates.templates, parts: req.candidates.parts, data: req.candidates.dataResources }),
    '',
    '## 使う人',
    JSON.stringify({ 役割: req.profile.workRole ?? req.profile.orgRole, 端末: req.profile.device, 頻度: req.profile.frequency }),
    ...(req.retryIssues && req.retryIssues.length > 0
      ? ['', '## 前回の出力の問題点（直して全体を出し直す）', ...req.retryIssues.map((s) => `- ${s}`)]
      : []),
  ].join('\n');
  return { system, material };
}
