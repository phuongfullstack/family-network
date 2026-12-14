import { describe, expect, it } from 'vitest';
import { Gender, People } from '../types';
import { findRelationship } from '../utils/relationship';
import { findRelationshipPath, getGenerations, pickRootId } from '../utils/relationshipPath';
import { computeFamilyRoles, nameAnnotation, splitNameNote } from '../utils/familyRoles';
import { familyPeople, person } from './fixtures';

const people = familyPeople();
const rel = (a: string, b: string) => findRelationship(people, a, b);

describe('findRelationship (what is A to B)', () => {
  it.each([
    ['con', 'cha', 'Con trai (ruột)'],
    ['cha', 'con', 'Cha (ruột)'],
    ['me', 'con', 'Mẹ (ruột)'],
    ['conGai', 'con', 'Em gái ruột'],
    ['con', 'conGai', 'Anh ruột'],
    ['con', 'ong', 'Cháu nội'],
    ['ong', 'con', 'Ông nội'],
    ['ongNgoai', 'con', 'Ông ngoại'],
    ['con', 'baNgoai', 'Cháu ngoại'],
    ['bac', 'con', 'Bác'],
    ['co', 'con', 'Cô'],
    ['cau', 'con', 'Cậu'],
    ['con', 'cau', 'Cháu'],
    ['anhHo', 'con', 'Anh họ'],
    ['con', 'anhHo', 'Em họ'],
  ])('%s → %s: %s', (a, b, text) => {
    expect(rel(a, b)).toBe(text);
  });

  it.each([
    ['me', 'cha', 'Vợ'],
    ['me', 'ong', 'Con dâu'],
    ['cha', 'ongNgoai', 'Con rể'],
    ['mo', 'con', 'Mợ'],
    ['bacGai', 'con', 'Bác gái'],
    ['duong', 'con', 'Dượng'],
    ['cha', 'cau', 'Anh rể'],
    ['cau', 'cha', 'Em vợ'],
    ['co', 'me', 'Em chồng'],
    ['ong', 'me', 'Bố chồng'],
  ])('in-laws: %s → %s: %s', (a, b, text) => {
    expect(rel(a, b)).toBe(text);
  });

  it('says how a nephew addresses an uncle or aunt by marriage', () => {
    expect(rel('con', 'mo')).toBe('Cháu (gọi bằng mợ)');
    expect(rel('con', 'bacGai')).toBe('Cháu (gọi bằng bác gái)');
    expect(rel('con', 'duong')).toBe('Cháu (gọi bằng dượng)');
  });

  it('finds co-parents-in-law and unrelated people', () => {
    expect(rel('ong', 'ongNgoai')).toBe('Thông gia');
    expect(rel('mo', 'duong')).toBe('Không có quan hệ huyết thống hoặc hôn nhân gần');
    expect(rel('con', 'con')).toBe('Chính họ');
    expect(rel('con', 'missing')).toBe('Không rõ');
  });

  it('marks adoption and half-siblings', () => {
    const p = {
      ...familyPeople(),
      nuoi: person('nuoi', Gender.Male, { adoptiveFatherId: 'cha', adoptiveMotherId: 'me', birthDate: '1970-01-01' }),
      rieng: person('rieng', Gender.Female, { fatherId: 'cha', birthDate: '1975-01-01' }),
    };
    expect(findRelationship(p, 'nuoi', 'cha')).toBe('Con trai (nuôi)');
    expect(findRelationship(p, 'rieng', 'con')).toBe('Em gái (cùng cha khác mẹ)');
  });
});

describe('spouses of cousins and far relatives', () => {
  const p: People = {
    ...familyPeople(),
    chiDau: person('chiDau', Gender.Female, { name: 'Chị Dâu', spouseIds: ['anhHo'] }),
    chauHo: person('chauHo', Gender.Male, { fatherId: 'anhHo', motherId: 'chiDau', birthDate: '1980-01-01' }),
    voCon: person('voCon', Gender.Female, { spouseIds: ['con'] }),
  };
  p.anhHo = { ...p.anhHo, spouseIds: ['chiDau'] };
  p.con = { ...p.con, spouseIds: ['voCon'] };

  it('names the in-law by the relative’s word', () => {
    expect(findRelationship(p, 'chiDau', 'con')).toBe('Chị dâu họ');
    expect(findRelationship(p, 'con', 'chauHo')).toBe('Chú họ');
    expect(findRelationship(p, 'voCon', 'chauHo')).toBe('Thím họ');
  });

  it('lets a wife call her husband’s young relatives cháu, without "bên chồng"', () => {
    expect(findRelationship(p, 'chauHo', 'voCon')).toBe('Cháu họ');
  });
});

describe('findRelationshipPath', () => {
  it('walks the shortest chain through blood links first', () => {
    const path = findRelationshipPath(people, 'con', 'anhHo')!;
    expect(path.map((s) => s.id)).toEqual(['con', 'cha', 'ong', 'bac', 'anhHo']);
    expect(path.map((s) => s.label)).toEqual([undefined, 'cha', 'cha', 'con trai', 'con trai']);
  });

  it('goes through marriages when needed', () => {
    const ids = findRelationshipPath(people, 'mo', 'con')!.map((s) => s.id);
    expect(ids).toHaveLength(5);
    expect([ids[0], ids[1], ids[3], ids[4]]).toEqual(['mo', 'cau', 'me', 'con']);
    expect(['ongNgoai', 'baNgoai']).toContain(ids[2]);
    expect(findRelationshipPath(people, 'con', 'nobody')).toBeNull();
  });

  /** Two chains from `a` to `b`: `marriages` marriage links, or `blood` links up a line of fathers. */
  const twoChains = (marriages: number, blood: number): People => {
    const list: People = { a: person('a', Gender.Male), b: person('b', Gender.Male) };
    const link = (length: number, prefix: string, join: (from: string, to: string) => void) => {
      let from = 'a';
      for (let i = 1; i <= length; i++) {
        const to = i === length ? 'b' : `${prefix}${i}`;
        list[to] ??= person(to, Gender.Male);
        join(from, to);
        from = to;
      }
    };
    link(marriages, 's', (from, to) => {
      list[from].spouseIds = [...(list[from].spouseIds ?? []), to];
      list[to].spouseIds = [...(list[to].spouseIds ?? []), from];
    });
    link(blood, 'f', (from, to) => { list[from].fatherId = to; });
    return list;
  };

  it.each([['a', 'b'], ['b', 'a']])('takes the shorter chain from %s to %s however many marriages it has', (from, to) => {
    const path = findRelationshipPath(twoChains(101, 102), from, to)!;
    expect(path).toHaveLength(102);
    expect(path[1].id.startsWith('s')).toBe(true);
  });

  it('prefers the chain with fewer marriages when both are as long', () => {
    const path = findRelationshipPath(twoChains(3, 3), 'a', 'b')!;
    expect(path.map((s) => s.id)).toEqual(['a', 'f1', 'f2', 'b']);
  });

  it('follows adoption links and labels them', () => {
    const adopted: People = {
      a: person('a', Gender.Female, { adoptiveMotherId: 'm' }),
      m: person('m', Gender.Female),
      k: person('k', Gender.Male, { fatherId: 'nobody', adoptiveMotherId: 'm' }),
    };
    expect(findRelationshipPath(adopted, 'a', 'k')).toEqual([
      { id: 'a', label: undefined }, { id: 'm', label: 'mẹ nuôi' }, { id: 'k', label: 'con trai nuôi' },
    ]);
  });

  it('ends on cyclic links and returns null for unconnected people', () => {
    const looped: People = {
      a: person('a', Gender.Male, { fatherId: 'b' }),
      b: person('b', Gender.Male, { fatherId: 'a' }),
      z: person('z', Gender.Male),
    };
    expect(findRelationshipPath(looped, 'a', 'z')).toBeNull();
    expect(findRelationshipPath(looped, 'a', 'b')!.map((s) => s.id)).toEqual(['a', 'b']);
  });

  it('matches an exhaustive search on random small families', () => {
    let seed = 11;
    const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    for (let round = 0; round < 300; round++) {
      const ids = Array.from({ length: 3 + random(6) }, (_, i) => `p${i}`);
      const list: People = Object.fromEntries(ids.map((id) => [id, person(id, Gender.Male)]));
      const links = new Map<string, boolean>(); // "x|y" → whether the link is a marriage
      for (let i = random(12); i > 0; i--) {
        const x = ids[random(ids.length)];
        const y = ids[random(ids.length)];
        if (x === y || links.has(`${x}|${y}`)) continue;
        const married = random(2) === 0;
        if (married) {
          list[x].spouseIds = [...(list[x].spouseIds ?? []), y];
          list[y].spouseIds = [...(list[y].spouseIds ?? []), x];
        } else if (!list[x].fatherId) list[x].fatherId = y;
        else continue;
        links.set(`${x}|${y}`, married).set(`${y}|${x}`, married);
      }

      // Best [steps, marriages] over every chain that visits nobody twice.
      let best: [number, number] | null = null;
      const walk = (at: string, visited: Set<string>, marriages: number) => {
        if (at === 'p1') {
          const found: [number, number] = [visited.size - 1, marriages];
          if (!best || found[0] < best[0] || (found[0] === best[0] && found[1] < best[1])) best = found;
          return;
        }
        ids.forEach((next) => {
          const married = links.get(`${at}|${next}`);
          if (married !== undefined && !visited.has(next)) walk(next, new Set([...visited, next]), marriages + Number(married));
        });
      };
      walk('p0', new Set(['p0']), 0);

      const path = findRelationshipPath(list, 'p0', 'p1');
      const got = path && [path.length - 1, path.slice(1).filter((s, i) => links.get(`${path[i].id}|${s.id}`)).length];
      expect(got, `round ${round}: ${JSON.stringify(list)}`).toEqual(best);
    }
  });
});

describe('generations and the founder', () => {
  it('numbers generations from the root, spouses sharing their partner’s', () => {
    const g = getGenerations(people, 'ong');
    expect([g.get('ong'), g.get('ba'), g.get('cha'), g.get('me'), g.get('con')]).toEqual([1, 1, 2, 2, 3]);
    expect(g.has('ongNgoai')).toBe(false);
  });

  it('picks the parentless person with most descendants', () => {
    expect(['ong', 'ba']).toContain(pickRootId(people));
    expect(pickRootId({})).toBeNull();
  });
});

describe('family roles (vai vế)', () => {
  it('works out birth order, founders and spouses', () => {
    const roles = computeFamilyRoles(people, 'ong');
    expect(roles.ong).toBe('Thủy tổ');
    expect(roles.bac).toBe('Trưởng nam');
    expect(roles.cha).toBe('Út nam');
    expect(roles.co).toBe('Con gái duy nhất');
    expect(roles.me).toBe('Vợ của Cha');
  });

  it('keeps a title written by the user', () => {
    const p = { ...people, cha: { ...people.cha, title: 'Trưởng tộc' } };
    expect(computeFamilyRoles(p, 'ong').cha).toBe('Trưởng tộc');
  });

  it('splits the note out of a name', () => {
    expect(splitNameNote('Anh A (Cháu Đích Tôn)')).toEqual({ main: 'Anh A', note: 'Cháu Đích Tôn' });
    expect(nameAnnotation(person('x', Gender.Male, { name: 'Bác Cả (Chi 1)', branch: 'Chi 1' }), 'Trưởng nam')).toBe('Trưởng nam');
  });
});
