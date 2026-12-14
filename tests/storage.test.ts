import { describe, expect, it } from 'vitest';
import { Gender } from '../types';
import { detectSchemaVersion, migrateData, SCHEMA_VERSION, SchemaError } from '../utils/schema';
import {
  createSaver, fromWebStorage, loadStoredData, moveLegacyCopy, PRESERVED_PREFIX, readLastBackup, recordBackup, saveStoredData,
  shouldRemindBackup, snoozeBackupReminder, STORAGE_KEY,
} from '../utils/storage';
import { createBackup, parseBackup, validatePeople } from '../utils/backup';
import { createSampleData } from '../utils/sampleData';
import { familyData, memoryStorage, person } from './fixtures';

const v1 = { people: { a: { id: 'a', name: 'A', gender: Gender.Male } }, rootId: 'a' };
const v2 = {
  people: {
    a: { id: 'a', name: 'A', gender: Gender.Male, spouseIds: ['b'], weddingDate: '1950-02-03' },
    b: { id: 'b', name: 'B', gender: Gender.Female, spouseIds: ['a'] },
    c: { id: 'c', name: 'C', gender: Gender.Male, spouseIds: ['d', 'e'], weddingDate: '1960-01-01' },
    d: { id: 'd', name: 'D', gender: Gender.Female, spouseIds: ['c'] },
    e: { id: 'e', name: 'E', gender: Gender.Female, spouseIds: ['c'] },
  },
  places: {},
  rootId: 'a',
};

describe('schema migrations', () => {
  it('detects the version of unversioned data', () => {
    expect(detectSchemaVersion(v1)).toBe(1);
    expect(detectSchemaVersion(v2)).toBe(2);
    expect(detectSchemaVersion({ schemaVersion: 3 })).toBe(3);
  });

  it('adds places to v1 data', () => {
    expect(migrateData(v1)).toEqual({ people: v1.people, places: {}, rootId: 'a' });
  });

  it('moves an unambiguous legacy wedding date into weddingDates', () => {
    const data = migrateData(v2);
    expect(data.people.a.weddingDate).toBeUndefined();
    expect(data.people.a.weddingDates).toEqual({ b: '1950-02-03' });
    // Two marriages: the date cannot be assigned, so it is kept as it was.
    expect(data.people.c.weddingDate).toBe('1960-01-01');
  });

  it('repairs a root that points nowhere', () => {
    expect(migrateData({ ...v2, rootId: 'gone' }).rootId).not.toBe('gone');
  });

  it('refuses data from a newer version and non-tree data', () => {
    expect(() => migrateData({ ...v2, schemaVersion: SCHEMA_VERSION + 1 })).toThrow(/phiên bản mới hơn/);
    expect(() => migrateData({ foo: 1 })).toThrow(SchemaError);
    expect(() => migrateData([])).toThrow(SchemaError);
  });
});

describe('loadStoredData', () => {
  it('reports an empty browser', async () => {
    expect(await loadStoredData(fromWebStorage(memoryStorage()))).toEqual({ kind: 'empty' });
  });

  it('loads and migrates saved data', async () => {
    const result = await loadStoredData(fromWebStorage(memoryStorage({ [STORAGE_KEY]: JSON.stringify(v2) })));
    expect(result.kind).toBe('loaded');
    if (result.kind === 'loaded') expect(result.data.people.a.weddingDates).toEqual({ b: '1950-02-03' });
  });

  it('sets an unreadable copy aside instead of deleting it', async () => {
    const storage = memoryStorage({ [STORAGE_KEY]: '{"people": broken' });
    const result = await loadStoredData(fromWebStorage(storage), new Date('2026-10-20T07:00:00Z'));
    expect(result).toMatchObject({ kind: 'unreadable', newerVersion: false });
    const key = result.kind === 'unreadable' ? result.preservedKey! : '';
    expect(key.startsWith(PRESERVED_PREFIX)).toBe(true);
    expect(storage.getItem(key)).toBe('{"people": broken');
    expect(storage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('keeps the copy in place when it cannot be set aside', async () => {
    const storage = memoryStorage({ [STORAGE_KEY]: 'not json' }, 1);
    const result = await loadStoredData(fromWebStorage(storage));
    expect(result).toMatchObject({ kind: 'unreadable', preservedKey: null });
    expect(storage.getItem(STORAGE_KEY)).toBe('not json');
  });

  it('leaves data from a newer app version untouched', async () => {
    const newer = JSON.stringify({ schemaVersion: 99, people: {}, rootId: null });
    const storage = memoryStorage({ [STORAGE_KEY]: newer });
    expect(await loadStoredData(fromWebStorage(storage))).toMatchObject({ kind: 'unreadable', preservedKey: null, newerVersion: true });
    expect([...storage.items.keys()]).toEqual([STORAGE_KEY]);
  });

  it('saves with the schema version and reads it back', async () => {
    const storage = memoryStorage();
    await saveStoredData(fromWebStorage(storage), familyData());
    expect(JSON.parse(storage.getItem(STORAGE_KEY)!).schemaVersion).toBe(SCHEMA_VERSION);
    expect(await loadStoredData(fromWebStorage(storage))).toEqual({ kind: 'loaded', data: familyData() });
  });
});

describe('moving to IndexedDB', () => {
  it('moves the localStorage copy once it reads back identical', async () => {
    const legacy = memoryStorage({ [STORAGE_KEY]: JSON.stringify(v2) });
    const target = memoryStorage();
    expect(await moveLegacyCopy(fromWebStorage(target), legacy)).toBe(true);
    expect(target.getItem(STORAGE_KEY)).toBe(JSON.stringify(v2));
    expect(legacy.getItem(STORAGE_KEY)).toBeNull();
  });

  it('never overwrites a tree already in IndexedDB', async () => {
    const legacy = memoryStorage({ [STORAGE_KEY]: 'old' });
    const target = memoryStorage({ [STORAGE_KEY]: 'new' });
    expect(await moveLegacyCopy(fromWebStorage(target), legacy)).toBe(false);
    expect([target.getItem(STORAGE_KEY), legacy.getItem(STORAGE_KEY)]).toEqual(['new', 'old']);
  });

  it('keeps the old copy when the new store fails', async () => {
    const legacy = memoryStorage({ [STORAGE_KEY]: 'x' });
    await expect(moveLegacyCopy(fromWebStorage(memoryStorage({}, 0)), legacy)).rejects.toThrow();
    expect(legacy.getItem(STORAGE_KEY)).toBe('x');
  });
});

describe('createSaver', () => {
  it('writes only the newest tree while a write is running', async () => {
    const writes: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const store = {
      get: async () => null,
      remove: async () => {},
      set: async (_key: string, value: string) => { writes.push(JSON.parse(value).rootId); if (writes.length === 1) await gate; },
    };
    const results: unknown[] = [];
    const saver = createSaver(store, (error) => results.push(error));
    const first = saver.save({ ...familyData(), rootId: 'a' });
    void saver.save({ ...familyData(), rootId: 'b' });
    void saver.save({ ...familyData(), rootId: 'c' });
    expect(saver.busy()).toBe(true);
    release();
    await first;
    expect(writes).toEqual(['a', 'c']);
    expect(results).toEqual([null]);
    expect(saver.busy()).toBe(false);
  });

  it('reports a failed write', async () => {
    const results: unknown[] = [];
    const saver = createSaver(fromWebStorage(memoryStorage({}, 0)), (error) => results.push(error));
    await saver.save(familyData());
    expect(results[0]).toBeInstanceOf(DOMException);
  });
});

describe('backup reminder', () => {
  const now = new Date('2026-10-20T00:00:00Z');

  it('nudges for real data that was never or long ago backed up', () => {
    const storage = memoryStorage();
    expect(shouldRemindBackup(storage, familyData(), now)).toBe(true);
    recordBackup(storage, new Date('2026-10-01T00:00:00Z'));
    expect(readLastBackup(storage)?.toISOString()).toBe('2026-10-01T00:00:00.000Z');
    expect(shouldRemindBackup(storage, familyData(), now)).toBe(false);
    recordBackup(storage, new Date('2026-09-01T00:00:00Z'));
    expect(shouldRemindBackup(storage, familyData(), now)).toBe(true);
    snoozeBackupReminder(storage, 7, now);
    expect(shouldRemindBackup(storage, familyData(), now)).toBe(false);
  });

  it('stays quiet for the sample and for tiny trees', () => {
    const storage = memoryStorage();
    expect(shouldRemindBackup(storage, createSampleData(), now)).toBe(false);
    expect(shouldRemindBackup(storage, { people: { a: person('a', Gender.Male) }, places: {}, rootId: 'a' }, now)).toBe(false);
  });
});

describe('backup files', () => {
  const nestedFields = [
    ['contact', 'thông tin liên hệ'],
    ['burial', 'thông tin mộ phần'],
  ] as const;

  it.each(nestedFields)('rejects explicit null %s with a validation problem', (field, label) => {
    expect(validatePeople({ a: { id: 'a', name: 'A', gender: Gender.Male, [field]: null } })).toEqual([
      `Thành viên "a": ${label} không hợp lệ.`,
    ]);
  });

  it.each(nestedFields)('rejects null %s in raw and wrapped backups with a readable error', (field, label) => {
    const data = { people: { a: { id: 'a', name: 'A', gender: Gender.Male, [field]: null } }, places: {}, rootId: 'a' };
    for (const backup of [data, { format: 'gia-pha-backup', version: SCHEMA_VERSION, data }]) {
      expect(() => parseBackup(JSON.stringify(backup))).toThrow(`Thành viên "a": ${label} không hợp lệ.`);
    }
  });

  it.each([
    {},
    { contact: undefined, burial: undefined },
    { contact: {}, burial: {} },
    { contact: { phones: [{ number: '0900000000' }], email: 'sample@example.invalid' }, burial: { location: { lat: 0, lng: 0 }, plot: 'Sample' } },
  ])('keeps valid optional contact and burial data round-trippable: %j', (fields) => {
    const data = { people: { a: person('a', Gender.Male, fields) }, places: {}, rootId: 'a' };
    expect(validatePeople(data.people)).toEqual([]);
    expect(parseBackup(createBackup(data))).toEqual(JSON.parse(JSON.stringify(data)));
  });

  it('round-trips the tree', () => {
    const data = familyData();
    const restored = parseBackup(createBackup(data));
    expect(restored).toEqual(data);
    expect(JSON.parse(createBackup(data)).version).toBe(SCHEMA_VERSION);
  });

  it('migrates version 2 files and raw localStorage objects', () => {
    const file = JSON.stringify({ format: 'gia-pha-backup', version: 2, data: v2 });
    expect(parseBackup(file).people.a.weddingDates).toEqual({ b: '1950-02-03' });
    expect(parseBackup(JSON.stringify(v1)).places).toEqual({});
  });

  it('explains what is wrong with a bad file', () => {
    expect(() => parseBackup('nope')).toThrow('Tệp không phải JSON hợp lệ.');
    expect(() => parseBackup(JSON.stringify({ format: 'other' }))).toThrow('Tệp không phải bản sao lưu gia phả.');
    expect(() => parseBackup(JSON.stringify({ format: 'gia-pha-backup', version: 9, data: v2 }))).toThrow(/phiên bản mới hơn/);
    expect(() => parseBackup(JSON.stringify({ people: { a: { id: 'b', name: '', gender: 'x' } }, rootId: 'a' }))).toThrow(/id không khớp/);
  });

  it('validates the fields the app relies on', () => {
    expect(validatePeople({ a: { id: 'a', name: 'A', gender: Gender.Male, deathLunar: { day: 31, month: 1 } } })).toEqual([
      'Thành viên "a": ngày giỗ âm lịch không hợp lệ.',
    ]);
    expect(validatePeople([])).toEqual(['Thiếu danh sách thành viên ("people").']);
  });
});

describe('sample data', () => {
  it('is a valid, marked demo family', () => {
    const sample = createSampleData();
    expect(sample.isSample).toBe(true);
    expect(validatePeople(sample.people)).toEqual([]);
    expect(Object.values(sample.people).some((p) => p.weddingDate)).toBe(false);
    expect(sample.people[sample.rootId!].name).toBe('Cụ Tổ Chung');
  });
});
