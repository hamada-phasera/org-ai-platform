import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  WORK_ELEMENT_KINDS,
  WORK_ELEMENT_KIND_LABEL,
  WORK_RELATIONS,
  WORK_RELATION_ENDS,
  WORK_RELATION_LABEL,
} from '../index';

// 業務グラフの語彙（ontology/org.json の workElementKind・workRelation）と shared-types の定数の突き合わせ。
// FLOW_DEPARTMENTS と AGENT_DEPARTMENTS を突き合わせているのと同じ流儀（片方だけ変えるとここが落ちる）。

interface Concept {
  id: string;
  prefLabel: string;
  altLabel: string[];
  status: string;
  from?: string;
  to?: string;
}
interface Scheme {
  label: string;
  boundTo: string[];
  concepts: Concept[];
}

const ontology = JSON.parse(readFileSync(join(__dirname, '../../../../ontology/org.json'), 'utf8')) as {
  schemes: Record<string, Scheme>;
};

describe('ontology の業務グラフの語彙', () => {
  const kinds = ontology.schemes.workElementKind;
  const rels = ontology.schemes.workRelation;

  it('scheme が 2 つあり、業務グラフの型に紐づいている', () => {
    expect(kinds.boundTo).toEqual(['WorkGraphNode.kind']);
    expect(rels.boundTo).toEqual(['WorkGraphEdge.rel']);
  });

  it('点の種類は WORK_ELEMENT_KINDS と同じ並び・同じ表示名で、すべて active', () => {
    expect(kinds.concepts.map((c) => c.id)).toEqual([...WORK_ELEMENT_KINDS]);
    for (const c of kinds.concepts) {
      expect(c.prefLabel, c.id).toBe(WORK_ELEMENT_KIND_LABEL[c.id as keyof typeof WORK_ELEMENT_KIND_LABEL]);
      expect(c.status, c.id).toBe('active');
    }
  });

  it('線の種類は WORK_RELATIONS と同じ並び・同じ表示名・同じ元と先', () => {
    expect(rels.concepts.map((c) => c.id)).toEqual([...WORK_RELATIONS]);
    for (const c of rels.concepts) {
      const id = c.id as keyof typeof WORK_RELATION_ENDS;
      expect(c.prefLabel, c.id).toBe(WORK_RELATION_LABEL[id]);
      expect({ from: c.from, to: c.to }, c.id).toEqual(WORK_RELATION_ENDS[id]);
      expect(c.status, c.id).toBe('active');
    }
  });

  it('別表記が既存の id・表示名とぶつからない（どの表記でも 1 つの概念に解決する）', () => {
    for (const scheme of [kinds, rels]) {
      const seen = new Map<string, string>();
      for (const c of scheme.concepts) {
        for (const t of [c.id, c.prefLabel, ...c.altLabel]) {
          const k = t.trim().toLowerCase();
          expect(seen.get(k) ?? c.id, `${t} が ${seen.get(k)} と ${c.id} で重複`).toBe(c.id);
          seen.set(k, c.id);
        }
      }
    }
  });
});
