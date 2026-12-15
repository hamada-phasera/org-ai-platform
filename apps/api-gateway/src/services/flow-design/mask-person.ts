// 聞き取りの文章の伏せ字（docs/design/dynamic-workflow.md §3.3）。**決まった規則だけ。LLM を使わない。**
//
// ■ 順番
//   (1) secret-scrubber（既存。API キー・トークン）→ (2) この mask-person（URL・メール・電話・郵便番号・敬称つきの名前・
//   組織のメンバー名）→ (3) ai-engine の pii_screener（LLMRouter が必ず通す。二重の守り）。
// ■ 伏せ方
//   名前は [人1] [人2]…（同じ名前は同じ札）。電話は [電話]、メールは [メール]、URL は [URL]、郵便番号は [郵便番号]。
//   対応表（どの名前が [人1] か）は返さない・保存しない（画面のメモリにだけ持つのは web の役目）。
// ■ 漏れうるもの（規則なので）
//   敬称の無い名前（「担当の佐藤が」）、ひらがなだけの名前、住所の番地。送る前に本人に伏せた結果を見せる（§3.3）。
//   漏れが評価（eval/flow-design の M6）で見つかったら、小さい固有表現モデルを足す（設計書 §6）。
//
// ⚠️ 元の文章はログに出さない・保存しない。ここは純粋関数で、件数だけを返す。

import { scrubSecrets } from '../secret-scrubber';

export interface MaskStats {
  secret: number;
  url: number;
  email: number;
  phone: number;
  postal: number;
  person: number;
}

export interface MaskResult {
  text: string;
  stats: MaskStats;
}

export interface MaskOptions {
  /** 組織のメンバーの名前（敬称が無くても伏せる）。2 文字以上だけ使う */
  memberNames?: readonly string[];
}

const URL_RE = /\b(?:https?:\/\/|www\.)[^\s\u3000）)」』、。]+/gi;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
/** 0 か +81 で始まり、区切りを挟んで数字が 10〜11 桁（日付や「15 分」を拾わない） */
const PHONE_RE = /(?<![\d])(?:\+81[-\s]?\d{1,4}|0\d{1,4})(?:[-\s()]{0,2}\d{1,4}){1,2}(?![\d])/g;
const POSTAL_RE = /〒\s?\d{3}-?\d{4}|(?<![\d-])\d{3}-\d{4}(?![\d-])/g;
/** 漢字・カタカナの並び＋敬称。ひらがなを含む名前は拾わない（誤検出で普通の文を壊さない） */
const HONORIFIC_RE = /([\p{Script=Han}\p{Script=Katakana}ー々]{1,10})(さん|さま|様|氏|くん|君|ちゃん|殿)/gu;

/**
 * 敬称が付いても人の名前ではない語（「お客さま」「皆さん」「スタッフさん」など）。完全一致のときだけ伏せない。
 * 「田中店長さん」のように名前を含むものは伏せる（安全側）。
 */
const NOT_A_NAME = new Set([
  '客', 'お客', '皆', '皆様', '子', '子供', '親', '家族', '奥', '隣', '方', '先方', '相手', '本人',
  '患者', '利用者', '会員', '新規', '常連', '女性', '男性', '店長', '社長', '部長', '課長', '係長', '担当', '担当者',
  '業者', '職人', '大工', '先生', '施主', '元請', '取引先', '管理者', 'スタッフ', 'オーナー', 'ママ', 'パパ', 'メンバー',
  'ドライバー', 'バイト', 'パート', 'エステ', 'セラピスト', 'お医者', '医者', '神', '仏',
]);

function digitCount(s: string): number {
  return (s.match(/\d/g) ?? []).length;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 文章を伏せる。全角の英数字は先に半角にそろえる（NFKC。「０９０」も電話として拾うため）。
 * 冪等（伏せた札 `[人1]` などは、どの規則にも当たらない）。
 */
export function maskPerson(input: string, opts: MaskOptions = {}): MaskResult {
  const stats: MaskStats = { secret: 0, url: 0, email: 0, phone: 0, postal: 0, person: 0 };
  // 数字の間のダッシュ類（全角のマイナス・長いダッシュ）は '-' にそろえる（「０９０−００００−００００」）
  const normalized = input.normalize('NFKC').replace(/(?<=\d)[\u2010-\u2015\u2212\uFF0D](?=\d)/g, '-');
  const scrubbed = scrubSecrets(normalized);
  stats.secret = scrubbed.kinds.length > 0 ? (scrubbed.text.match(/\[REDACTED_[A-Z_]+\]/g) ?? []).length : 0;
  let text = scrubbed.text;

  text = text.replace(URL_RE, () => {
    stats.url += 1;
    return '[URL]';
  });
  text = text.replace(EMAIL_RE, () => {
    stats.email += 1;
    return '[メール]';
  });
  text = text.replace(PHONE_RE, (m) => {
    const n = digitCount(m.startsWith('+81') ? `0${m.slice(3)}` : m);
    if (n < 10 || n > 11) return m;
    stats.phone += 1;
    return '[電話]';
  });
  text = text.replace(POSTAL_RE, () => {
    stats.postal += 1;
    return '[郵便番号]';
  });

  const labels = new Map<string, string>();
  const labelOf = (name: string) => {
    let label = labels.get(name);
    if (!label) {
      label = `[人${labels.size + 1}]`;
      labels.set(name, label);
    }
    return label;
  };

  // 組織のメンバー名（敬称なしでも）。長い名前から先に（「山田花子」を「山田」より先に）
  const members = [...new Set((opts.memberNames ?? []).map((n) => n.normalize('NFKC').trim()).filter((n) => n.length >= 2))].sort(
    (a, b) => b.length - a.length,
  );
  for (const name of members) {
    text = text.replace(new RegExp(escapeRegExp(name), 'g'), () => {
      stats.person += 1;
      return labelOf(name);
    });
  }

  text = text.replace(HONORIFIC_RE, (whole, name: string, honorific: string) => {
    if (NOT_A_NAME.has(name)) return whole;
    stats.person += 1;
    return `${labelOf(name)}${honorific}`;
  });

  return { text, stats };
}

/** 伏せた件数の合計（画面の「◯件伏せました」） */
export function maskedCount(stats: MaskStats): number {
  return stats.secret + stats.url + stats.email + stats.phone + stats.postal + stats.person;
}
