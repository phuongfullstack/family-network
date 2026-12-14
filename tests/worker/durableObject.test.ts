/**
 * The Cloudflare deployment on a real local runtime (workerd): the Worker, its Durable Object and
 * the object's SQLite storage, configured by wrangler.jsonc. Needs the built app in dist/ and no
 * Cloudflare account; run with `npm run build && npm run test:worker`.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestHarness } from 'wrangler';
import { CSRF_HEADER } from '../../server/app';
import type { FamilyTreeData } from '../../types';
import { familyData } from '../fixtures';

const harness = createTestHarness({
  workers: [{
    configPath: new URL('../../wrangler.jsonc', import.meta.url),
    // Never a real email, whatever a local .dev.vars holds: codes go to the logs.
    secrets: { RESEND_API_KEY: '' },
    vars: { APP_URL: '', GOOGLE_CLIENT_ID: '' },
  }],
});

beforeEach(async () => {
  await harness.listen();
  await harness.reset(); // empty storage for every test
  harness.clearLogs();
});
afterAll(() => harness.close());

const object = { name: 'main' };
const sql = async (query: string, ...params: (string | number)[]) =>
  (await harness.getWorker().getDurableObjectStorage('GIA_PHA', object)).exec(query, ...params);
/** Drops the running object, keeping its storage: the next request constructs it again. */
const restart = () => harness.getWorker().evictDurableObject('GIA_PHA', object);

/** A browser: keeps the session cookie between requests. */
const browser = () => {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await harness.fetch(path, {
      method,
      headers: { 'content-type': 'application/json', [CSRF_HEADER]: '1', ...(cookie ? { cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie')?.match(/gp_session=([^;]*)/);
    if (set) cookie = set[1] ? `gp_session=${set[1]}` : '';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, body: (await res.json()) as any };
  };
  return {
    get: (path: string) => call('GET', path),
    post: (path: string, body: unknown = {}) => call('POST', path, body),
    del: (path: string) => call('DELETE', path),
  };
};

const signIn = async (email: string) => {
  const user = browser();
  harness.clearLogs();
  expect((await user.post('/api/auth/email/start', { email })).status).toBe(200);
  const code = await vi.waitFor(() => {
    const found = harness.getLogs().map((log) => log.message).join('\n').match(/Mã đăng nhập của bạn là: (\d{6})/);
    if (!found) throw new Error('no code in the logs yet');
    return found[1];
  });
  expect((await user.post('/api/auth/email/verify', { email, code })).status).toBe(200);
  return user;
};

const createFamily = async (data: FamilyTreeData = familyData()) => {
  const admin = await signIn('admin@example.com');
  const created = await admin.post('/api/families', { name: 'Họ thử nghiệm', data });
  expect(created.status).toBe(201);
  const path = `/api/families/${created.body.family.id}`;
  const rename = (baseVersion: number, name: string) =>
    admin.post(`${path}/changes`, { baseVersion, changes: { people: { con: { ...data.people.con, name } }, places: {} } });
  return { admin, path, rename };
};

describe('Cloudflare Worker and Durable Object', () => {
  it('creates the schema once and keeps everything when the object restarts', async () => {
    const { admin, path, rename } = await createFamily();
    expect((await rename(1, 'Tên mới')).status).toBe(200);
    const migrations = await sql('SELECT version, applied_at FROM schema_migrations ORDER BY version');
    expect(migrations.map((row) => row.version)).toEqual([1, 2, 3]);
    const tree = await admin.get(path);
    const history = await admin.get(`${path}/history`);

    await restart();

    expect((await admin.get(path)).body).toEqual(tree.body);
    expect((await admin.get(`${path}/history`)).body).toEqual(history.body);
    expect(await sql('SELECT version, applied_at FROM schema_migrations ORDER BY version')).toEqual(migrations);
  });

  it('rolls back every write of a change that fails part way', async () => {
    const { admin, path, rename } = await createFamily();
    // Take the history slot of the next version, so the change fails after the tree was written.
    await sql(`INSERT INTO changes (family_id, version, kind, summary, keys, diff, created_at)
      SELECT id, version + 1, 'edit', 'taken', '[]', '{}', updated_at FROM families`);
    const families = await sql('SELECT * FROM families');
    const tree = await admin.get(path);

    expect((await rename(1, 'Không được lưu')).status).toBe(500);

    expect(await sql('SELECT * FROM families')).toEqual(families);
    await restart();
    expect((await admin.get(path)).body).toEqual(tree.body);
  });

  it('keeps a tree larger than one stored value can hold', async () => {
    const data = familyData();
    // About 2.4 MB in UTF-8; a Durable Object keeps at most 2 MB in one value.
    data.people.con = { ...data.people.con, bio: 'ệ'.repeat(800_000) };
    const { admin, path, rename } = await createFamily(data);
    const parts = async () => Number((await sql('SELECT COUNT(*) AS n FROM blobs'))[0].n);
    expect(await parts()).toBeGreaterThan(1);

    await restart();
    expect((await admin.get(path)).body.data).toEqual(data);

    // Replacing the tree drops its old parts: every part left belongs to the tree or the history.
    expect((await rename(1, 'Tên mới')).status).toBe(200);
    expect((await admin.get(path)).body.data.people.con).toMatchObject({ name: 'Tên mới', bio: data.people.con.bio });
    expect(await sql('SELECT COUNT(*) AS n FROM blobs WHERE id NOT IN (SELECT substr(data, 7) FROM families) AND id NOT IN (SELECT substr(diff, 7) FROM changes)'))
      .toEqual([{ n: 0 }]);
  });

  it('tells whether an update matched a row', async () => {
    const { admin, path } = await createFamily();
    const created = await admin.post(`${path}/shares`, { label: 'Thử' });
    expect(created.status).toBe(201);
    const share = `${path}/shares/${created.body.shares[0].id}`;
    expect((await admin.del(`${path}/shares/unknown`)).status).toBe(404);
    expect((await admin.del(share)).status).toBe(200);
    expect((await admin.del(share)).status).toBe(404);
  });

  it('removes expired sessions on the cron trigger', async () => {
    const expired = await signIn('expired@example.com');
    const current = await signIn('current@example.com');
    await sql(`UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z'
      WHERE user_id = (SELECT id FROM users WHERE email = ?)`, 'expired@example.com');
    expect(await sql('SELECT COUNT(*) AS n FROM sessions')).toEqual([{ n: 2 }]);

    await harness.getWorker().scheduled({ cron: '17 * * * *', scheduledTime: new Date() });

    await vi.waitFor(async () => expect(await sql('SELECT COUNT(*) AS n FROM sessions')).toEqual([{ n: 1 }]));
    expect((await current.get('/api/families')).status).toBe(200);
    expect((await expired.get('/api/families')).status).toBe(401);
  });

  it('sends /api to the object and every other path to the built app', async () => {
    for (const path of ['/', '/danh-sach']) {
      const page = await harness.fetch(path);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('<div id="root">');
    }
    const unknown = await browser().get('/api/nope');
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('not_found');
  });
});
