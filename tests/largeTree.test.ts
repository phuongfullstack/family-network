import { describe, expect, it } from 'vitest';
import { Gender, People, Person } from '../types';
import { buildFamilyGraph, NODE_WIDTH } from '../utils/layout';
import { buildConnectors } from '../utils/connectors';
import { findRelationshipPath, getGenerations, pickRootId } from '../utils/relationshipPath';
import { computeFamilyRoles } from '../utils/familyRoles';
import { familyPeople } from './fixtures';

/** A deterministic clan of about `size` people: each son marries and has 2–4 children, the eldest a son. */
const generateClan = (size: number): { people: People; rootId: string } => {
  let seed = 7;
  const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const people: People = {};
  let n = 0;
  const add = (p: Omit<Person, 'id' | 'name'>) => { const id = `p${++n}`; people[id] = { id, name: id, ...p }; return people[id]; };
  const root = add({ gender: Gender.Male, birthDate: '1700' });
  let generation = [root];
  for (let year = 1727; n < size && generation.length; year += 27) {
    const next: Person[] = [];
    for (const father of generation) {
      if (n >= size) break;
      if (father.gender !== Gender.Male) continue;
      const wife = add({ gender: Gender.Female, spouseIds: [father.id] });
      father.spouseIds = [wife.id];
      const count = 2 + Math.floor(random() * 3);
      for (let k = 0; k < count && n < size; k++) {
        const gender = k === 0 || random() < 0.5 ? Gender.Male : Gender.Female;
        next.push(add({ gender, fatherId: father.id, motherId: wife.id, birthDate: String(year + k) }));
      }
    }
    generation = next;
  }
  return { people, rootId: root.id };
};

const time = (fn: () => void) => { const t0 = performance.now(); fn(); return performance.now() - t0; };

describe('large trees', () => {
  const { people, rootId } = generateClan(6000);

  it('lays out thousands of people in linear time', () => {
    expect(Object.keys(people).length).toBeGreaterThanOrEqual(6000);
    // Quadratic algorithms took several seconds here; these finish in tens of milliseconds.
    expect(time(() => buildFamilyGraph(people, rootId, true))).toBeLessThan(1500);
    expect(time(() => getGenerations(people, rootId))).toBeLessThan(1500);
    expect(time(() => computeFamilyRoles(people, rootId))).toBeLessThan(1500);
    expect(time(() => pickRootId(people))).toBeLessThan(1500);
    const youngest = `p${Object.keys(people).length}`;
    expect(time(() => findRelationshipPath(people, youngest, rootId))).toBeLessThan(1500);
  });

  it('places every person without overlapping cards in a row', () => {
    const graph = buildFamilyGraph(people, rootId, true);
    expect(Object.keys(graph.positions)).toHaveLength(Object.keys(people).length);
    const rows = new Map<number, number[]>();
    Object.values(graph.positions).forEach(({ x, y }) => rows.set(y, [...(rows.get(y) ?? []), x]));
    rows.forEach((xs) => {
      xs.sort((a, b) => a - b);
      for (let i = 1; i < xs.length; i++) expect(xs[i] - xs[i - 1]).toBeGreaterThanOrEqual(NODE_WIDTH);
    });
  });

  it('puts every child one row below the parent it hangs from', () => {
    const graph = buildFamilyGraph(people, rootId, true);
    graph.edges.filter((e) => e.kind !== 'spouse').forEach((e) => {
      expect(graph.depth[e.target]).toBe(graph.depth[e.source] + 1);
    });
  });
});

describe('tree layout details', () => {
  it('centres a parent over its children', () => {
    const graph = buildFamilyGraph(familyPeople(), 'ong', false);
    const kids = ['bac', 'cha', 'co'].map((id) => graph.positions[id].x);
    expect(graph.positions.ong.x).toBeCloseTo((Math.min(...kids) + Math.max(...kids)) / 2);
  });

  it('survives cyclic parent links in bad data', () => {
    const people = familyPeople();
    people.ong = { ...people.ong, fatherId: 'con' };
    const graph = buildFamilyGraph(people, 'ong', true);
    expect(graph.positions.con).toBeDefined();
  });
});

describe('buildConnectors', () => {
  const graph = buildFamilyGraph(familyPeople(), 'ong', true);

  it('draws one path per family link and marriage, inside the layer', () => {
    const layer = buildConnectors(graph)!;
    expect(layer.paths).toHaveLength(graph.edges.length);
    const numbers = layer.paths.flatMap((p) => p.d.match(/-?\d+(\.\d+)?/g)!.map(Number));
    expect(Math.min(...numbers)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...numbers)).toBeLessThanOrEqual(Math.max(layer.width, layer.height));
  });

  it('marks and lifts the highlighted relationship path', () => {
    const layer = buildConnectors(graph, new Set(['cha|con', 'con|cha']))!;
    const last = layer.paths[layer.paths.length - 1];
    expect(last).toMatchObject({ id: 'e-cha-con', highlighted: true });
    expect(layer.paths.filter((p) => p.highlighted)).toHaveLength(1);
  });

  it('labels adoptions and is empty for an empty tree', () => {
    const people = { ...familyPeople(), nuoi: { id: 'nuoi', name: 'Nuôi', gender: Gender.Male, adoptiveFatherId: 'cha' } };
    const layer = buildConnectors(buildFamilyGraph(people, 'ong', true))!;
    expect(layer.paths.find((p) => p.kind === 'adopted')?.label).toBeDefined();
    expect(buildConnectors({ positions: {}, edges: [], childCounts: {}, depth: {} })).toBeNull();
  });
});
