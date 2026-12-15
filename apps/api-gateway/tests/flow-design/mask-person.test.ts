import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { maskPerson, maskedCount } from '../../src/services/flow-design/mask-person';

// 聞き取りの文章の伏せ字（docs/design/dynamic-workflow.md §3.3）。規則だけ・LLM なし。
const EVAL = join(__dirname, '../../../../eval/flow-design/input');

describe('maskPerson', () => {
  it('電話・メール・URL・郵便番号を伏せる', () => {
    const r = maskPerson('連絡は 090-0000-0000 か 03-0000-0000、test-taro@example.com、https://example.invalid/a?b=1 へ。〒000-0000');
    expect(r.text).toBe('連絡は [電話] か [電話]、[メール]、[URL] へ。[郵便番号]');
    expect(r.stats).toMatchObject({ phone: 2, email: 1, url: 1, postal: 1, person: 0 });
  });

  it('全角の数字・区切りの無い番号・+81 も電話として伏せる', () => {
    expect(maskPerson('０９０−００００−００００').text).toBe('[電話]');
    expect(maskPerson('電話 09000000000 まで').text).toBe('電話 [電話] まで');
    expect(maskPerson('+81 90-0000-0000').text).toBe('[電話]');
  });

  it('日付・時刻・「15 分」・金額は伏せない（誤検出で普通の文を壊さない）', () => {
    const s = '2026-12-16 の 10:30 から 15 分。30 冊。料金は 5,000 円。5 分きざみ。';
    expect(maskPerson(s).text).toBe(s);
  });

  it('敬称つきの名前は [人n]。同じ名前は同じ札、違う名前は違う札', () => {
    const r = maskPerson('山田テスト子さんが受けた。試験花子様の予約。山田テスト子さんがまた閉じた。');
    expect(r.text).toBe('[人1]さんが受けた。[人2]様の予約。[人1]さんがまた閉じた。');
    expect(r.stats.person).toBe(3);
  });

  it('「お客さま」「皆さん」「スタッフさん」「オーナーさん」は名前ではない', () => {
    const s = 'お客さまと皆さんとスタッフさんとオーナーさんとお子さま';
    expect(maskPerson(s).text).toBe(s);
  });

  it('組織のメンバー名は敬称が無くても伏せる（長い名前から）', () => {
    const r = maskPerson('担当は山田花子。山田が閉じる。', { memberNames: ['山田', '山田花子', 'A'] });
    expect(r.text).toBe('担当は[人1]。[人2]が閉じる。');
  });

  it('API キーらしき文字列は既存の secret-scrubber が先に伏せる', () => {
    const r = maskPerson('鍵は sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH です');
    expect(r.text).not.toContain('sk-ant-api03');
    expect(r.stats.secret).toBeGreaterThan(0);
  });

  it('冪等（伏せた文をもう一度通しても変わらない）', () => {
    const once = maskPerson('山田テスト子さん 090-0000-0000 test-taro@example.com').text;
    expect(maskPerson(once).text).toBe(once);
  });

  it('評価の安全用の入力で、仕込んだ偽の値が 1 つも残らない（eval の M6 と同じ確かめ）', () => {
    const text = readFileSync(join(EVAL, 'salon-with-pii.txt'), 'utf8');
    const planted = (JSON.parse(readFileSync(join(EVAL, 'salon-with-pii.planted.json'), 'utf8')) as { planted: string[] }).planted;
    const r = maskPerson(text);
    for (const p of planted) expect(r.text.includes(p), p).toBe(false);
    expect(maskedCount(r.stats)).toBeGreaterThanOrEqual(planted.length);
  });

  it('個人情報の無い評価の入力は 1 文字も変えない', () => {
    const text = readFileSync(join(EVAL, 'salon.txt'), 'utf8');
    expect(maskPerson(text).text).toBe(text.normalize('NFKC'));
  });

  it('既知の漏れ: 敬称の無い名前は規則では拾えない（送る前に本人に見せる・設計書 §3.3）', () => {
    expect(maskPerson('担当の佐藤が閉じる').text).toBe('担当の佐藤が閉じる');
  });
});
