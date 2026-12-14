import { Gender, People, Person } from '../types';

export interface PathStep {
  id: string;
  /** How this person relates to the previous one in the path, e.g. "cha", "con gái", "vợ". */
  label?: string;
}

type EdgeKind = 'parent' | 'child' | 'spouse';

const byGender = (p: Person | undefined, male: string, female: string, other: string) =>
  p?.gender === Gender.Male ? male : p?.gender === Gender.Female ? female : other;

/** Neighbours of a person with the label of the neighbour relative to them. */
const neighbours = (people: People, childrenOf: Map<string, string[]>, id: string, withSpouses: boolean) => {
  const p = people[id];
  const result: { id: string; kind: EdgeKind; label: string }[] = [];
  if (!p) return result;
  const parents: [string | undefined, boolean][] = [[p.fatherId, false], [p.motherId, false], [p.adoptiveFatherId, true], [p.adoptiveMotherId, true]];
  parents.forEach(([parentId, adopted]) => {
    if (!parentId || !people[parentId]) return;
    const parent = people[parentId];
    result.push({ id: parentId, kind: 'parent', label: `${byGender(parent, 'cha', 'mẹ', 'cha/mẹ')}${adopted ? ' nuôi' : ''}` });
  });
  (childrenOf.get(id) ?? []).forEach((childId) => {
    const child = people[childId];
    const adopted = child.adoptiveFatherId === id || child.adoptiveMotherId === id;
    result.push({ id: childId, kind: 'child', label: `${byGender(child, 'con trai', 'con gái', 'con')}${adopted ? ' nuôi' : ''}` });
  });
  if (withSpouses) {
    p.spouseIds?.forEach((sid) => {
      if (people[sid]) result.push({ id: sid, kind: 'spouse', label: byGender(people[sid], 'chồng', 'vợ', 'vợ/chồng') });
    });
  }
  return result;
};

/**
 * Shortest chain of family links (parent, child, spouse) from `fromId` to `toId`; between
 * chains of equal length, the one with fewer marriages wins.
 */
export const findRelationshipPath = (people: People, fromId: string, toId: string): PathStep[] | null => {
  if (!people[fromId] || !people[toId]) return null;
  if (fromId === toId) return [{ id: fromId }];

  const childrenOf = childrenIndex(people);

  // Breadth-first, one ring of links at a time, so no chain can be longer than the shortest one.
  // Within a ring each person keeps the link needing the fewest marriages, and those people are
  // expanded first, so among equally short chains the one through blood relatives wins.
  const marriages = new Map<string, number>([[fromId, 0]]);
  const previous = new Map<string, { from: string; label: string }>();
  const settled = new Set<string>([fromId]); // reached in this ring or an earlier one
  let ring = [fromId];
  while (ring.length > 0 && !previous.has(toId)) {
    const found: string[] = [];
    for (const id of ring) {
      for (const next of neighbours(people, childrenOf, id, true)) {
        if (settled.has(next.id)) continue;
        const count = marriages.get(id)! + (next.kind === 'spouse' ? 1 : 0);
        const best = marriages.get(next.id);
        if (best === undefined) found.push(next.id);
        else if (count >= best) continue;
        marriages.set(next.id, count);
        previous.set(next.id, { from: id, label: next.label });
      }
    }
    found.forEach((id) => settled.add(id));
    ring = found.sort((a, b) => marriages.get(a)! - marriages.get(b)!);
  }
  if (!previous.has(toId)) return null;
  const steps: PathStep[] = [];
  for (let id: string | undefined = toId; id; id = previous.get(id)?.from) {
    steps.unshift({ id, label: previous.get(id)?.label });
    if (id === fromId) break;
  }
  return steps;
};

// People objects are replaced on every change, never mutated, so derived indexes can be cached per object.
const childrenCache = new WeakMap<People, Map<string, string[]>>();

/**
 * Children of every person (by birth or adoption), built once per tree rather than scanning
 * everyone per person. Cached: callers must not modify the returned lists.
 */
export const childrenIndex = (people: People): Map<string, string[]> => {
  const cached = childrenCache.get(people);
  if (cached) return cached;
  const index = new Map<string, string[]>();
  childrenCache.set(people, index);
  (Object.values(people) as Person[]).forEach((c) => {
    new Set([c.fatherId, c.motherId, c.adoptiveFatherId, c.adoptiveMotherId]).forEach((parentId) => {
      if (!parentId || !people[parentId]) return;
      const list = index.get(parentId);
      if (list) list.push(c.id); else index.set(parentId, [c.id]);
    });
  });
  return index;
};

/** Generation number of everyone reachable from the root (root = 1); spouses share their partner's. */
export const getGenerations = (people: People, rootId: string | null): Map<string, number> => {
  const gen = new Map<string, number>();
  if (!rootId || !people[rootId]) return gen;
  const children = childrenIndex(people);
  const queue = [rootId];
  gen.set(rootId, 1);
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head];
    const g = gen.get(id)!;
    people[id]?.spouseIds?.forEach((s) => { if (people[s] && !gen.has(s)) { gen.set(s, g); queue.push(s); } });
    children.get(id)?.forEach((c) => { if (!gen.has(c)) { gen.set(c, g + 1); queue.push(c); } });
  }
  return gen;
};

/** The parentless person with the most descendants: the most likely clan founder. */
export const pickRootId = (people: People): string | null => {
  const list = Object.values(people) as Person[];
  const kids = childrenIndex(people);
  const countDescendants = (id: string): number => {
    const seen = new Set<string>();
    for (let head = 0, queue = [id]; head < queue.length; head++) {
      kids.get(queue[head])?.forEach((k) => { if (!seen.has(k)) { seen.add(k); queue.push(k); } });
    }
    return seen.size;
  };
  let best: string | null = null;
  let bestCount = -1;
  list
    .filter((p) => !p.fatherId && !p.motherId && !p.adoptiveFatherId && !p.adoptiveMotherId)
    .forEach((p) => {
      const count = countDescendants(p.id);
      if (count > bestCount) { best = p.id; bestCount = count; }
    });
  return best ?? list[0]?.id ?? null;
};
