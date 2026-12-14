import { describe, expect, it } from 'vitest';
import { createApp, CSRF_HEADER } from '../server/app';
import { loadConfig } from '../server/config';
import { openDatabase } from '../server/nodeDb';
import type { Mail } from '../server/mailer';
import { FamilyTreeData, Gender, PlaceKind } from '../types';
import { createBackup, parseBackup } from '../utils/backup';
import { diffTrees } from '../utils/changes';
import { addPerson, removePerson, updatePerson } from '../utils/treeOps';
import { familyData } from './fixtures';

type App = ReturnType<typeof createApp>;

/** A server on an in-memory database, with a clock the test moves and a mailbox it reads. */
const setup = () => {
  let clock = new Date('2026-10-21T08:00:00Z');
  const sent: Mail[] = [];
  const config = { ...loadConfig({}), dbPath: ':memory:', staticDir: null, appUrl: 'http://app.test' };
  const db = openDatabase(':memory:');
  const app = createApp({
    config,
    db,
    mailer: { send: async (mail) => { sent.push(mail); } },
    now: () => clock,
    // Tests hand the profile itself in place of a signed Google token.
    verifyGoogle: async (credential) => JSON.parse(credential),
  });
  const lastMail = (to: string) => [...sent].reverse().find((m) => m.to === to)!;
  return { app, db, sent, lastMail, advance: (ms: number) => { clock = new Date(clock.getTime() + ms); } };
};

/** A browser: keeps the session cookie between requests. */
const browser = (app: App) => {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(path, {
      method,
      headers: { 'content-type': 'application/json', [CSRF_HEADER]: '1', ...(cookie ? { cookie } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie')?.match(/gp_session=([^;]*)/);
    if (set) cookie = set[1] ? `gp_session=${set[1]}` : '';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, body: (await res.json().catch(() => null)) as any, headers: res.headers };
  };
  return {
    get: (path: string) => call('GET', path),
    post: (path: string, body: unknown = {}, headers?: Record<string, string>) => call('POST', path, body, headers),
    patch: (path: string, body: unknown) => call('PATCH', path, body),
    put: (path: string, body: unknown) => call('PUT', path, body),
    del: (path: string) => call('DELETE', path),
    get cookie() { return cookie; },
  };
};

/** Made-up passwords for the tests. */
const PW = { short: 'ngắn', first: 'mat-khau-mot', second: 'mat-khau-hai', wrong: 'sai-mat-khau' }; // betterleaks:allow

const codeIn = (mail: Mail) => mail.text.match(/\b(\d{6})\b/)![1];
const tokenIn = (mail: Mail, param: string) => decodeURIComponent(mail.text.match(new RegExp(`[?&]${param}=([^\\s&]+)`))![1]);

/** Signs in by email code, creating the account the first time. */
const signIn = async (env: ReturnType<typeof setup>, email: string, name?: string) => {
  const b = browser(env.app);
  expect((await b.post('/api/auth/email/start', { email })).status).toBe(200);
  const res = await b.post('/api/auth/email/verify', { email, code: codeIn(env.lastMail(email)), name });
  expect(res.status).toBe(200);
  return b;
};

const withBranches = (): FamilyTreeData => {
  const data = familyData();
  ['ong', 'ba', 'bac', 'bacGai', 'cha', 'co', 'duong', 'con', 'conGai', 'anhHo'].forEach((id) => { data.people[id] = { ...data.people[id], branch: 'Chi 1' }; });
  ['me', 'ongNgoai', 'baNgoai', 'cau', 'mo'].forEach((id) => { data.people[id] = { ...data.people[id], branch: 'Chi 2' }; });
  data.people.con = { ...data.people.con, contact: { phones: [{ number: '0900000000' }] } };
  return data;
};

/** An admin with a family, and helpers to bring in other members. */
const familySetup = async () => {
  const env = setup();
  const admin = await signIn(env, 'truong.toc@example.com', 'Trưởng tộc');
  const created = await admin.post('/api/families', { name: 'Họ Nguyễn', data: withBranches() });
  expect(created.status).toBe(201);
  const familyId: string = created.body.family.id;
  const join = async (email: string, role: string, branches: string[] | null = null) => {
    const invite = await admin.post(`/api/families/${familyId}/invites`, { email, role, branches });
    expect(invite.status).toBe(201);
    expect(env.lastMail(email).text).toContain(invite.body.invite.url);
    const member = await signIn(env, email);
    expect((await member.post(`/api/invites/${new URL(invite.body.invite.url).searchParams.get('invite')}/accept`)).status).toBe(200);
    return member;
  };
  const tree = async (b = admin) => {
    const res = await b.get(`/api/families/${familyId}`);
    return { version: res.body.family.version as number, data: res.body.data as FamilyTreeData };
  };
  /** Sends the change from `edit` made on the tree as this member last loaded it. */
  const change = async (b: ReturnType<typeof browser>, base: { version: number; data: FamilyTreeData }, edit: (d: FamilyTreeData) => FamilyTreeData) =>
    b.post(`/api/families/${familyId}/changes`, { baseVersion: base.version, changes: diffTrees(base.data, edit(base.data)) });
  return { env, admin, familyId, join, tree, change, path: (rest = '') => `/api/families/${familyId}${rest}` };
};

describe('accounts', () => {
  it('signs in with an emailed code, creating the account once', async () => {
    const env = setup();
    const b = browser(env.app);
    expect((await b.get('/api/auth/me')).body.user).toBeNull();
    await b.post('/api/auth/email/start', { email: ' An@Example.com ' });
    const mail = env.lastMail('an@example.com');
    expect(mail.subject).toContain(codeIn(mail));
    expect((await b.post('/api/auth/email/verify', { email: 'an@example.com', code: '000000' })).status).toBe(400);
    const res = await b.post('/api/auth/email/verify', { email: 'an@example.com', code: codeIn(mail), name: 'An' });
    expect(res.body.user).toMatchObject({ email: 'an@example.com', name: 'An', hasPassword: false });
    expect(b.cookie).toMatch(/^gp_session=/);
    expect((await b.get('/api/auth/me')).body.user.email).toBe('an@example.com');
    // The code works once.
    expect((await browser(env.app).post('/api/auth/email/verify', { email: 'an@example.com', code: codeIn(mail) })).status).toBe(400);
    await b.post('/api/auth/logout');
    expect((await b.get('/api/auth/me')).body.user).toBeNull();
  });

  it('signs in with the link from the email, and locks a code after five wrong tries', async () => {
    const env = setup();
    const b = browser(env.app);
    await b.post('/api/auth/email/start', { email: 'binh@example.com' });
    const mail = env.lastMail('binh@example.com');
    expect(mail.text).toContain('http://app.test/?login=');
    expect((await b.post('/api/auth/email/verify', { token: tokenIn(mail, 'login') })).body.user.email).toBe('binh@example.com');

    await b.post('/api/auth/email/start', { email: 'binh@example.com' });
    const code = codeIn(env.lastMail('binh@example.com'));
    for (let i = 0; i < 5; i++) await b.post('/api/auth/email/verify', { email: 'binh@example.com', code: code === '111111' ? '222222' : '111111' });
    const locked = await b.post('/api/auth/email/verify', { email: 'binh@example.com', code });
    expect(locked.status).toBe(400);
    expect(locked.body.error).toContain('quá nhiều lần');
  });

  it('expires codes and sessions', async () => {
    const env = setup();
    const b = await signIn(env, 'chi@example.com');
    await b.post('/api/auth/email/start', { email: 'chi@example.com' });
    env.advance(16 * 60_000);
    expect((await b.post('/api/auth/email/verify', { email: 'chi@example.com', code: codeIn(env.lastMail('chi@example.com')) })).status).toBe(400);
    env.advance(31 * 86_400_000);
    expect((await b.get('/api/auth/me')).body.user).toBeNull();
  });

  it('registers with a password only once the email is confirmed', async () => {
    const env = setup();
    const b = browser(env.app);
    expect((await b.post('/api/auth/register', { email: 'dung@example.com', password: PW.short })).status).toBe(400);
    await b.post('/api/auth/register', { email: 'dung@example.com', password: PW.first, name: 'Dũng' });
    expect((await b.post('/api/auth/login', { email: 'dung@example.com', password: PW.first })).status).toBe(401);
    const verified = await b.post('/api/auth/email/verify', { email: 'dung@example.com', code: codeIn(env.lastMail('dung@example.com')) });
    expect(verified.body.user).toMatchObject({ name: 'Dũng', hasPassword: true });

    const other = browser(env.app);
    expect((await other.post('/api/auth/login', { email: 'dung@example.com', password: PW.wrong })).status).toBe(401);
    expect((await other.post('/api/auth/login', { email: 'DUNG@example.com', password: PW.first })).body.user.email).toBe('dung@example.com');
  });

  it('resets a forgotten password and signs out other sessions', async () => {
    const env = setup();
    const first = await signIn(env, 'em@example.com');
    await first.post('/api/auth/password', { password: PW.first });
    const b = browser(env.app);
    await b.post('/api/auth/password/forgot', { email: 'em@example.com' });
    await b.post('/api/auth/password/forgot', { email: 'khong-co@example.com' });
    expect(env.sent.some((m) => m.to === 'khong-co@example.com')).toBe(false);
    const res = await b.post('/api/auth/password/reset', { token: tokenIn(env.lastMail('em@example.com'), 'reset'), password: PW.second });
    expect(res.status).toBe(200);
    expect((await first.get('/api/auth/me')).body.user).toBeNull();
    expect((await browser(env.app).post('/api/auth/login', { email: 'em@example.com', password: PW.first })).status).toBe(401);
    expect((await browser(env.app).post('/api/auth/login', { email: 'em@example.com', password: PW.second })).status).toBe(200);
  });

  it('needs the current password to change it', async () => {
    const env = setup();
    const b = await signIn(env, 'giang@example.com');
    await b.post('/api/auth/password', { password: PW.first });
    expect((await b.post('/api/auth/password', { password: PW.second })).status).toBe(400);
    expect((await b.post('/api/auth/password', { currentPassword: PW.first, password: PW.second })).body.user.hasPassword).toBe(true);
    expect((await b.get('/api/auth/me')).body.user).not.toBeNull();
  });

  it('signs in with Google, joining an account with the same email', async () => {
    const env = setup();
    await signIn(env, 'ha@example.com', 'Hà');
    const b = browser(env.app);
    const profile = { sub: 'g-1', email: 'Ha@example.com', emailVerified: true, name: 'Hà Google' };
    const res = await b.post('/api/auth/google', { credential: JSON.stringify(profile) });
    expect(res.body.user).toMatchObject({ email: 'ha@example.com', name: 'Hà', hasGoogle: true });
    const unverified = { ...profile, sub: 'g-2', email: 'x@example.com', emailVerified: false };
    expect((await b.post('/api/auth/google', { credential: JSON.stringify(unverified) })).status).toBe(401);
  });

  it('refuses requests other sites could forge, and too many emails', async () => {
    const env = setup();
    const b = browser(env.app);
    const noHeader = await env.app.request('/api/auth/logout', { method: 'POST' });
    expect(noHeader.status).toBe(403);
    expect((await b.post('/api/auth/logout', {}, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await b.post('/api/auth/logout', {}, { origin: 'http://app.test' })).status).toBe(200);
    for (let i = 0; i < 5; i++) expect((await b.post('/api/auth/email/start', { email: 'spam@example.com' })).status).toBe(200);
    expect((await b.post('/api/auth/email/start', { email: 'spam@example.com' })).status).toBe(429);
  });
});

describe('families', () => {
  it('lists families for members and hides them from everyone else', async () => {
    const { env, admin, familyId, path } = await familySetup();
    const list = await admin.get('/api/families');
    expect(list.body.families).toEqual([expect.objectContaining({ id: familyId, name: 'Họ Nguyễn', people: 15, members: 1, membership: { role: 'admin', branches: null } })]);
    const stranger = await signIn(env, 'la@example.com');
    expect((await stranger.get(path())).status).toBe(404);
    expect((await browser(env.app).get(path())).status).toBe(401);
    expect((await stranger.post('/api/families', { name: 'X', data: { people: { a: { id: 'b', name: '', gender: 'x' } } } })).status).toBe(400);
  });

  it('keeps trees larger than one stored value (many photos) in parts, and drops them with the family', async () => {
    const { env, admin, tree, change, path } = await familySetup();
    const photo = `data:image/jpeg;base64,${'A'.repeat(20_000)}`;
    const base = await tree();
    const withPhotos = (d: FamilyTreeData): FamilyTreeData =>
      ({ ...d, people: Object.fromEntries(Object.entries(d.people).map(([id, p]) => [id, { ...p, photoUrl: `${photo}${id}` }])) });
    const many = withPhotos(base.data);
    for (let i = 0; i < 60; i += 1) many.people[`chau${i}`] = { id: `chau${i}`, name: `Cháu ${i}`, gender: Gender.Male, fatherId: 'con', photoUrl: photo };
    const res = await change(admin, base, () => many);
    expect(res.status).toBe(200);
    const after = await tree();
    expect(after.data).toEqual(many);
    expect((await admin.get('/api/families')).body.families[0].people).toBe(75);
    const history = await admin.get(path(`/history/${after.version}`));
    expect(history.body.entry.changes.people.chau59.photoUrl).toBe(photo);
    expect((env.db.prepare('SELECT COUNT(*) AS n FROM blobs').get() as { n: number }).n).toBeGreaterThan(0);
    expect((await admin.del(path())).status).toBe(200);
    expect(env.db.prepare('SELECT COUNT(*) AS n FROM blobs').get()).toEqual({ n: 0 });
  });

  it('applies edits, and refuses viewers with a hint to propose', async () => {
    const { admin, join, tree, change, path } = await familySetup();
    const base = await tree();
    const res = await change(admin, base, (d) => updatePerson(d, 'cau', { bio: 'Thợ mộc' }));
    expect(res.body.version).toBe(base.version + 1);
    expect(Object.keys(res.body.changes.people)).toEqual(['cau']);
    const viewer = await join('xem@example.com', 'viewer');
    const refused = await change(viewer, await tree(viewer), (d) => updatePerson(d, 'cau', { bio: 'x' }));
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: 'forbidden', canPropose: true });
    expect((await admin.get(path('/history'))).body.history.map((h: { kind: string }) => h.kind)).toEqual(['edit', 'create']);
  });

  it('keeps branch editors to their branch', async () => {
    const { join, tree, change } = await familySetup();
    const editor = await join('chi2@example.com', 'editor', ['Chi 2']);
    const base = await tree(editor);
    expect((await change(editor, base, (d) => updatePerson(d, 'cau', { bio: 'x' }))).status).toBe(200);
    const out = await change(editor, await tree(editor), (d) => updatePerson(d, 'bac', { bio: 'x' }));
    expect(out.status).toBe(403);
    expect(out.body.ids).toEqual(['bac']);
  });

  it('merges edits of different people and refuses edits of the same person', async () => {
    const { admin, join, tree, change, path } = await familySetup();
    const editor = await join('bientap@example.com', 'editor');
    const base = await tree();
    expect((await change(admin, base, (d) => updatePerson(d, 'co', { bio: 'admin' }))).status).toBe(200);
    // Same starting version, another person: accepted on top.
    const other = await change(editor, base, (d) => updatePerson(d, 'cau', { bio: 'editor' }));
    expect(other.status).toBe(200);
    // Same person: conflict, with what is there now.
    const clash = await change(editor, base, (d) => updatePerson(d, 'co', { bio: 'editor' }));
    expect(clash.status).toBe(409);
    expect(clash.body).toMatchObject({ code: 'conflict', keys: ['person:co'] });
    expect(clash.body.current.people.co.bio).toBe('admin');
    // Making the same edit someone already made is not a conflict.
    expect((await change(editor, base, (d) => updatePerson(d, 'co', { bio: 'admin' }))).body.version).toBe(other.body.version);

    // An app at an older version catches up with only what changed.
    const sync = await editor.get(path(`/changes?since=${base.version}`));
    expect(sync.body.version).toBe(base.version + 2);
    expect(sync.body.changes.map((c: { changes: { people: object } }) => Object.keys(c.changes.people))).toEqual([['co'], ['cau']]);
  });

  it('refuses a child added to someone deleted meanwhile', async () => {
    const { admin, join, tree, change } = await familySetup();
    const editor = await join('bientap@example.com', 'editor');
    const base = await tree();
    expect((await change(admin, base, (d) => removePerson(d, 'anhHo'))).status).toBe(200);
    const orphan = await change(editor, base, (d) => addPerson(d, 'chau', { name: 'Cháu', gender: Gender.Male, fatherId: 'anhHo' }));
    expect(orphan.status).toBe(409);
    expect(orphan.body.code).toBe('integrity');
  });

  it('reviews proposals: approve, reject, and conflicts', async () => {
    const { env, admin, join, tree, change, path } = await familySetup();
    const viewer = await join('xem@example.com', 'viewer');
    const base = await tree(viewer);
    const propose = (edit: (d: FamilyTreeData) => FamilyTreeData, message?: string) =>
      viewer.post(path('/proposals'), { baseVersion: base.version, changes: diffTrees(base.data, edit(base.data)), message });
    const first = await propose((d) => addPerson(d, 'chat', { name: 'Chắt', gender: Gender.Female, fatherId: 'con', branch: 'Chi 1' }), 'Con gái của Con');
    expect(first.status).toBe(201);
    expect(env.lastMail('truong.toc@example.com').subject).toContain('Đề xuất mới');
    const second = await propose((d) => updatePerson(d, 'mo', { bio: 'đề xuất' }));
    const third = await propose((d) => updatePerson(d, 'co', { bio: 'đề xuất' }));

    const listed = (await admin.get(path('/proposals?status=pending'))).body.proposals;
    expect(listed).toHaveLength(3);
    expect(listed.every((p: { canReview: boolean }) => p.canReview)).toBe(true);
    expect((await viewer.post(path(`/proposals/${first.body.proposal.id}/approve`))).status).toBe(403);

    const approved = await admin.post(path(`/proposals/${first.body.proposal.id}/approve`));
    expect(approved.status).toBe(200);
    expect((await tree()).data.people.chat.name).toBe('Chắt');
    const history = (await admin.get(path('/history'))).body.history[0];
    expect(history).toMatchObject({ kind: 'proposal', user: { name: 'xem' }, approvedBy: 'Trưởng tộc' });

    expect((await admin.post(path(`/proposals/${second.body.proposal.id}/reject`), { note: 'Chưa rõ nguồn' })).status).toBe(200);
    // Someone edits Cô before the third proposal is reviewed: approving needs a second look.
    await change(admin, await tree(), (d) => updatePerson(d, 'co', { bio: 'mới' }));
    expect((await admin.get(path('/proposals?status=pending'))).body.proposals[0].conflicts).toEqual(['person:co']);
    expect((await admin.post(path(`/proposals/${third.body.proposal.id}/approve`))).status).toBe(409);
    expect((await admin.post(path(`/proposals/${third.body.proposal.id}/approve`), { force: true })).status).toBe(200);
    expect((await tree()).data.people.co.bio).toBe('đề xuất');
    // Viewers see their own proposals and how they ended.
    const mine = (await viewer.get(path('/proposals'))).body.proposals.map((p: { status: string; note: string | null }) => [p.status, p.note]);
    expect(mine).toEqual(expect.arrayContaining([['approved', null], ['rejected', 'Chưa rõ nguồn']]));
  });

  it('reverts a recorded change unless it was changed again', async () => {
    const { admin, tree, change, path } = await familySetup();
    const edited = await change(admin, await tree(), (d) => updatePerson(d, 'cau', { bio: 'sai' }));
    await change(admin, await tree(), (d) => updatePerson(d, 'mo', { bio: 'khác' }));
    expect((await admin.post(path(`/history/${edited.body.version}/revert`))).status).toBe(200);
    expect((await tree()).data.people.cau.bio).toBeUndefined();
    const again = await change(admin, await tree(), (d) => updatePerson(d, 'mo', { bio: 'lần hai' }));
    await change(admin, await tree(), (d) => updatePerson(d, 'mo', { bio: 'lần ba' }));
    expect((await admin.post(path(`/history/${again.body.version}/revert`))).status).toBe(409);
  });
});

describe('nested person validation', () => {
  const fields = ['contact', 'burial'] as const;
  const operations = ['create', 'update', 'restore', 'propose'] as const;

  it.each(fields.flatMap((field) => operations.map((operation) => ({ field, operation }))))(
    'rejects null $field on $operation without changing stored state',
    async ({ field, operation }) => {
      const { env, admin, path, tree, join } = await familySetup();
      try {
        const author = operation === 'propose' ? await join('proposal@example.com', 'viewer') : admin;
        const base = await tree();
        const invalid = { ...base.data.people.con, [field]: null };
        const data = { ...base.data, people: { ...base.data.people, con: invalid } };
        const changes = { people: { con: invalid, conGai: null }, places: {} };
        const snapshot = () => ({
          families: env.db.prepare('SELECT * FROM families ORDER BY id').all(),
          memberships: env.db.prepare('SELECT * FROM memberships ORDER BY family_id, user_id').all(),
          changes: env.db.prepare('SELECT * FROM changes ORDER BY id').all(),
          proposals: env.db.prepare('SELECT * FROM proposals ORDER BY id').all(),
          blobs: env.db.prepare('SELECT * FROM blobs ORDER BY id, seq').all(),
        });
        const before = snapshot();
        const sent = env.sent.length;
        const result = operation === 'create'
          ? await admin.post('/api/families', { name: 'Invalid nested data', data })
          : operation === 'restore'
            ? await admin.put(path('/data'), { data })
            : await author.post(path(operation === 'update' ? '/changes' : '/proposals'), { baseVersion: base.version, changes });

        expect(snapshot()).toEqual(before);
        expect(await tree()).toEqual(base);
        expect(env.sent).toHaveLength(sent);
        expect(result.status).toBe(400);
        expect(result.body).toMatchObject({ code: 'invalid_data' });
        expect(result.body.problems).toContain(`Thành viên "con": ${field === 'contact' ? 'thông tin liên hệ' : 'thông tin mộ phần'} không hợp lệ.`);
      } finally {
        env.db.close();
      }
    },
  );

  it('keeps valid nested data working through create, update, backup restore and proposal approval', async () => {
    const env = setup();
    try {
      const admin = await signIn(env, 'nested@example.com');
      const data = familyData();
      data.people.con = {
        ...data.people.con,
        contact: { phones: [{ number: '0900000000' }], email: 'sample@example.invalid' },
        burial: { location: { lat: 0, lng: 0 }, plot: 'Sample' },
      };
      const created = await admin.post('/api/families', { name: 'Valid nested data', data });
      expect(created.status).toBe(201);
      const path = `/api/families/${created.body.family.id}`;
      expect(created.body.data).toEqual(data);

      const empty = { ...data.people.con, contact: {}, burial: {} };
      const updated = await admin.post(`${path}/changes`, { baseVersion: 1, changes: { people: { con: empty }, places: {} } });
      expect(updated.status).toBe(200);
      expect(updated.body.version).toBe(2);
      expect((await admin.get(path)).body.data.people.con).toEqual(empty);

      const restored = await admin.put(`${path}/data`, { data: parseBackup(createBackup(data)) });
      expect(restored.status).toBe(200);
      expect(restored.body.version).toBe(3);
      expect((await admin.get(path)).body.data).toEqual(data);

      const { contact: _contact, burial: _burial, ...omitted } = data.people.con;
      const proposed = await admin.post(`${path}/proposals`, { baseVersion: 3, changes: { people: { con: omitted }, places: {} } });
      expect(proposed.status).toBe(201);
      expect((await admin.get(path)).body.family.version).toBe(3);
      const approved = await admin.post(`${path}/proposals/${proposed.body.proposal.id}/approve`);
      expect(approved.status).toBe(200);
      expect(approved.body.version).toBe(4);
      expect((await admin.get(path)).body.data.people.con).toEqual(omitted);
    } finally {
      env.db.close();
    }
  });

  it.each(['update', 'propose'] as const)('keeps person and place deletion tombstones on %s', async (operation) => {
    const { env, admin, path, tree, join } = await familySetup();
    try {
      const author = operation === 'propose' ? await join('delete@example.com', 'viewer') : admin;
      const base = await tree();
      const place = { id: 'unused', name: 'Sample cemetery', kind: PlaceKind.Cemetery };
      expect((await admin.post(path('/changes'), { baseVersion: base.version, changes: { people: {}, places: { unused: place } } })).status).toBe(200);
      const version = (await tree()).version;
      const changes = { people: { conGai: null }, places: { unused: null } };
      const submitted = await author.post(path(operation === 'update' ? '/changes' : '/proposals'), { baseVersion: version, changes });
      let result = submitted;
      if (operation === 'propose') {
        expect(submitted.status).toBe(201);
        expect((await tree()).version).toBe(version);
        result = await admin.post(path(`/proposals/${submitted.body.proposal.id}/approve`));
      }
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ version: version + 1, changes });
      const after = await tree();
      expect(after.version).toBe(version + 1);
      expect(after.data.people.conGai).toBeUndefined();
      expect(after.data.places.unused).toBeUndefined();
      expect(after.data.rootId).toBe(base.data.rootId);
      const entry = (await admin.get(path(`/history/${after.version}`))).body.entry;
      expect(entry.changes).toEqual(changes);
      expect(entry.previous).toEqual({ people: { conGai: base.data.people.conGai }, places: { unused: place } });
    } finally {
      env.db.close();
    }
  });
});

describe('members, invitations and share links', () => {
  it('joins by invitation once, and keeps at least one admin', async () => {
    const { env, admin, familyId, join, path } = await familySetup();
    const editor = await join('chi2@example.com', 'editor', ['Chi 2']);
    const members = (await admin.get(path('/members'))).body.members;
    expect(members.map((m: { email: string; role: string; branches: string[] | null }) => [m.email, m.role, m.branches]))
      .toEqual([['truong.toc@example.com', 'admin', null], ['chi2@example.com', 'editor', ['Chi 2']]]);
    expect((await editor.get('/api/families')).body.families[0].id).toBe(familyId);

    // A link without email, used once.
    const link = await admin.post(path('/invites'), { role: 'viewer' });
    const token = new URL(link.body.invite.url).searchParams.get('invite')!;
    expect((await browser(env.app).get(`/api/invites/${token}`)).body.invite).toMatchObject({ familyName: 'Họ Nguyễn', role: 'viewer', invitedBy: 'Trưởng tộc' });
    const guest = await signIn(env, 'khach@example.com');
    expect((await guest.post(`/api/invites/${token}/accept`)).status).toBe(200);
    expect((await (await signIn(env, 'khac@example.com')).post(`/api/invites/${token}/accept`)).status).toBe(404);

    expect((await editor.patch(path(`/members/${members[1].userId}`), { role: 'admin' })).status).toBe(403);
    const self = members[0].userId;
    expect((await admin.patch(path(`/members/${self}`), { role: 'viewer' })).status).toBe(400);
    expect((await admin.del(path(`/members/${self}`))).status).toBe(400);
    // Anyone may leave.
    expect((await editor.del(path(`/members/${members[1].userId}`))).status).toBe(200);
    expect((await editor.get(path())).status).toBe(404);
  });

  it('shows a share link without private details of the living, until revoked', async () => {
    const { env, admin, path } = await familySetup();
    const created = await admin.post(path('/shares'), { label: 'Nhóm Zalo họ' });
    const share = created.body.shares[0];
    const token = new URL(share.url).searchParams.get('share')!;
    const anyone = browser(env.app);
    const view = await anyone.get(`/api/share/${token}`);
    expect(view.status).toBe(200);
    expect(view.body.family.name).toBe('Họ Nguyễn');
    expect(view.body.data.people.con.contact).toBeUndefined();
    expect(view.body.data.people.con.birthDate).toBe('1960');
    expect(view.body.data.people.ong.birthDate).toBe('1900-01-01');
    await admin.del(path(`/shares/${share.id}`));
    expect((await anyone.get(`/api/share/${token}`)).status).toBe(404);
  });
});

describe('joining without an invitation', () => {
  it('joins by code once an admin approves, with the role the admin picks', async () => {
    const { env, admin, familyId, path } = await familySetup();
    const outsider = await signIn(env, 'chau@example.com', 'Cháu xa');

    // No code until an admin turns it on; non-admins cannot see the settings.
    expect((await admin.get(path('/joining'))).body.settings).toEqual({ joinCode: null, listed: false, description: '' });
    expect((await outsider.get(path('/joining'))).status).toBe(404);
    const code: string = (await admin.patch(path('/joining'), { code: 'new' })).body.settings.joinCode;
    expect(code).toMatch(/^[A-Z2-9]{8}$/);

    // Typed loosely: lower case, with a dash.
    const typed = `${code.slice(0, 4).toLowerCase()}-${code.slice(4)}`;
    const found = await outsider.get(`/api/join/${typed}`);
    expect(found.body.family).toMatchObject({ id: familyId, name: 'Họ Nguyễn', isMember: false, requestId: null, members: 1 });
    expect(found.body.data).toBeUndefined();
    expect((await outsider.get('/api/join/AAAABBBB')).status).toBe(404);
    expect((await browser(env.app).get(`/api/join/${code}`)).status).toBe(401);

    const asked = await outsider.post('/api/join-requests', { code: typed, message: 'Cháu nội ông Hai' });
    expect(asked.status).toBe(201);
    expect(env.lastMail('truong.toc@example.com').text).toContain('Cháu nội ông Hai');
    // Asking again keeps one request.
    expect((await outsider.post('/api/join-requests', { code, message: 'Cháu nội ông Hai, chi 2' })).status).toBe(200);
    const pending = (await admin.get(path('/joining'))).body.requests;
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ email: 'chau@example.com', name: 'Cháu xa', message: 'Cháu nội ông Hai, chi 2', via: 'code' });
    expect((await admin.get('/api/families')).body.families[0].pendingJoinRequests).toBe(1);
    // Still outside until approved.
    expect((await outsider.get(path())).status).toBe(404);

    const approved = await admin.post(path(`/join-requests/${pending[0].id}/approve`), { role: 'editor', branches: ['Chi 2'] });
    expect(approved.status).toBe(200);
    expect(approved.body.requests).toEqual([]);
    expect(env.lastMail('chau@example.com').subject).toContain('Họ Nguyễn');
    const mine = (await outsider.get('/api/families')).body.families;
    expect(mine[0]).toMatchObject({ id: familyId, membership: { role: 'editor', branches: ['Chi 2'] } });
    expect((await outsider.get('/api/join-requests')).body.requests[0].status).toBe('approved');
    expect((await outsider.post('/api/join-requests', { code })).status).toBe(400);
    expect((await admin.post(path(`/join-requests/${pending[0].id}/reject`))).status).toBe(400);

    // A new code replaces the old one; turning it off stops both.
    const next = (await admin.patch(path('/joining'), { code: 'new' })).body.settings.joinCode;
    expect(next).not.toBe(code);
    expect((await outsider.get(`/api/join/${code}`)).status).toBe(404);
    await admin.patch(path('/joining'), { code: 'off' });
    expect((await outsider.get(`/api/join/${next}`)).status).toBe(404);
  });

  it('finds listed families by name without accents, and handles reject and withdraw', async () => {
    const { env, admin, familyId, path } = await familySetup();
    const outsider = await signIn(env, 'ho-hang@example.com');
    expect((await outsider.get('/api/directory?q=nguyen')).body.families).toEqual([]);
    await admin.patch(path('/joining'), { listed: true, description: 'Làng Đông Ngạc, Hà Nội' });
    expect((await outsider.get('/api/directory?q=nguyen')).body.families.map((f: { id: string }) => f.id)).toEqual([familyId]);
    expect((await outsider.get('/api/directory?q=ho%20nguyen%20dong%20ngac')).body.families).toHaveLength(1);
    expect((await outsider.get('/api/directory?q=tran')).body.families).toEqual([]);
    expect((await outsider.get('/api/directory?q=')).body.families).toEqual([]);

    const first = await outsider.post('/api/join-requests', { familyId });
    expect(first.status).toBe(201);
    expect((await outsider.get('/api/directory?q=nguyen')).body.families[0].requestId).toBe(first.body.requestId);
    expect((await outsider.del(`/api/join-requests/${first.body.requestId}`)).status).toBe(200);
    expect((await admin.get(path('/joining'))).body.requests).toEqual([]);

    const second = await outsider.post('/api/join-requests', { familyId });
    expect((await admin.post(path(`/join-requests/${second.body.requestId}/reject`))).status).toBe(200);
    expect((await outsider.get('/api/join-requests')).body.requests.map((r: { status: string }) => r.status)).toEqual(['rejected']);
    expect((await outsider.get(path())).status).toBe(404);

    // Unlisted again: no longer found or requestable by id.
    await admin.patch(path('/joining'), { listed: false });
    expect((await outsider.get('/api/directory?q=nguyen')).body.families).toEqual([]);
    expect((await outsider.post('/api/join-requests', { familyId })).status).toBe(404);
  });
});
