import { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { compress } from 'hono/compress';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { secureHeaders } from 'hono/secure-headers';
import { z } from 'zod';
import { diffTrees } from '../utils/changes';
import { describeMembership, Membership, redactForPublic } from '../utils/permissions';
import type { ServerConfig } from './config';
import { hashPassword, verifyPassword } from './crypto';
import { Db, transaction } from './db';
import { ApiError, notFound } from './errors';
import * as families from './families';
import * as joining from './joining';
import { GoogleProfile } from './google';
import { emails, Mail, Mailer } from './mailer';
import { RateLimiter } from './rateLimit';
import * as users from './users';

export interface AppDeps {
  config: ServerConfig;
  db: Db;
  mailer: Mailer;
  /** Checks a Google ID token; present when Google sign-in is configured. */
  verifyGoogle?: (credential: string) => Promise<GoogleProfile>;
  now?: () => Date;
  /** The address a request came from, for rate limits (the socket's, or a header set by the host). */
  clientIp?: (c: Context) => string | undefined;
  /** Gzip responses here; off where the host compresses (Cloudflare). Default on. */
  compress?: boolean;
}

type Env = { Variables: { user: users.UserRow | null } };

export const SESSION_COOKIE = 'gp_session';
/** Every request that changes something carries this header, which other sites cannot send without CORS. */
export const CSRF_HEADER = 'x-gia-pha';

const MINUTE = 60_000;

// --- Request bodies ---

const email = z.string({ required_error: 'Hãy nhập email.' }).trim().toLowerCase().email('Email không hợp lệ.').max(254);
const password = z.string({ required_error: 'Hãy nhập mật khẩu.' }).min(8, 'Mật khẩu cần ít nhất 8 ký tự.').max(200, 'Mật khẩu quá dài.');
const name = z.string().trim().max(100, 'Tên quá dài.');
const code = z.string().trim().regex(/^\d{6}$/, 'Mã gồm 6 chữ số.');
const token = z.string().min(16).max(200);
const role = z.enum(['admin', 'editor', 'viewer'], { message: 'Vai trò không hợp lệ.' });
const branches = z.array(z.string().trim().min(1).max(100)).max(50).nullish();
const version = z.number().int().min(0);
const pageInteger = z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional();
/** Either the email and the typed code, or the token from the link in the same email. */
const codeOrLink = z.object({ email: email.optional(), code: code.optional(), token: token.optional() });
const hasCodeOrLink = [(b: z.infer<typeof codeOrLink>) => !!b.token || !!(b.email && b.code), 'Hãy nhập email và mã gồm 6 chữ số.'] as const;

const parseBody = async <T extends z.ZodTypeAny>(c: Context, schema: T): Promise<z.infer<T>> => {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new ApiError(400, 'bad_request', 'Dữ liệu gửi lên không hợp lệ.');
  }
  const result = schema.safeParse(raw);
  if (!result.success) throw new ApiError(400, 'bad_request', result.error.issues[0]?.message ?? 'Dữ liệu gửi lên không hợp lệ.');
  return result.data;
};

export const createApp = (deps: AppDeps) => {
  const { config, db, mailer } = deps;
  const now = deps.now ?? (() => new Date());
  const limiter = new RateLimiter(() => now().getTime());
  const app = new Hono<Env>();
  const appOrigin = new URL(config.appUrl).origin;
  const link = (param: string, value: string) => `${config.appUrl}/?${param}=${encodeURIComponent(value)}`;

  const clientIp = (c: Context) => {
    if (config.trustProxy) {
      const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
      if (forwarded) return forwarded;
    }
    try {
      return deps.clientIp?.(c) ?? 'unknown';
    } catch {
      return 'unknown'; // requests made in tests have no socket
    }
  };

  /** Throws 429 once `key` was used `limit` times in the window. */
  const limit = (key: string, max: number, windowMs: number) => {
    if (!limiter.take(key, max, windowMs)) throw new ApiError(429, 'rate_limited', 'Bạn thao tác quá nhiều lần. Hãy đợi vài phút rồi thử lại.');
  };

  const startSession = (c: Context, userId: string) => {
    const value = users.createSession(db, userId, now(), c.req.header('user-agent'));
    setCookie(c, SESSION_COOKIE, value, {
      httpOnly: true, sameSite: 'Lax', secure: config.cookieSecure, path: '/', maxAge: users.SESSION_DAYS * 86_400,
    });
    return value;
  };

  const requireUser = (c: Context<Env>) => {
    const user = c.get('user');
    if (!user) throw new ApiError(401, 'unauthenticated', 'Hãy đăng nhập để tiếp tục.');
    return user;
  };

  /** The signed-in member of a family; 404 for anyone else, so outsiders cannot tell it exists. */
  const requireMember = (c: Context<Env>, familyId: string, adminOnly = false) => {
    const user = requireUser(c);
    const membership = families.membershipOf(db, familyId, user.id);
    if (!membership) throw notFound();
    if (adminOnly && membership.role !== 'admin') throw new ApiError(403, 'forbidden', 'Chỉ quản trị viên mới làm được việc này.');
    return { user, membership };
  };

  const send = async (mail: Mail) => {
    try {
      await mailer.send(mail);
    } catch (error) {
      console.error('Không gửi được email:', error);
      throw new ApiError(502, 'mail_failed', 'Không gửi được email. Hãy thử lại sau.');
    }
  };

  app.use('*', secureHeaders({
    referrerPolicy: 'strict-origin-when-cross-origin',
    xFrameOptions: 'DENY',
    // Google sign-in opens a popup that must be able to answer this page.
    crossOriginOpenerPolicy: 'same-origin-allow-popups',
    crossOriginEmbedderPolicy: false,
    strictTransportSecurity: config.cookieSecure ? 'max-age=15552000' : false,
  }));
  if (deps.compress !== false) app.use('*', compress());
  app.use('/api/*', bodyLimit({
    maxSize: 30 * 1024 * 1024,
    onError: (c) => c.json({ error: 'Dữ liệu quá lớn (tối đa 30 MB). Hãy giảm kích thước ảnh.', code: 'too_large' }, 413),
  }));

  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
      if (c.req.header(CSRF_HEADER) !== '1') throw new ApiError(403, 'csrf', 'Yêu cầu không hợp lệ.');
      const origin = c.req.header('origin');
      if (origin && origin !== appOrigin) {
        let sameHost = false;
        try { sameHost = new URL(origin).host === c.req.header('host'); } catch { /* malformed origin */ }
        if (!sameHost) throw new ApiError(403, 'csrf', 'Yêu cầu không hợp lệ.');
      }
    }
    const value = getCookie(c, SESSION_COOKIE);
    const session = value ? users.userBySession(db, value, now()) : null;
    if (value && !session) deleteCookie(c, SESSION_COOKIE, { path: '/' });
    if (value && session?.renewed) {
      setCookie(c, SESSION_COOKIE, value, { httpOnly: true, sameSite: 'Lax', secure: config.cookieSecure, path: '/', maxAge: users.SESSION_DAYS * 86_400 });
    }
    c.set('user', session?.user ?? null);
    await next();
  });

  // --- Accounts ---

  app.get('/api/config', (c) => c.json({
    server: true,
    googleClientId: deps.verifyGoogle ? config.googleClientId : null,
    devMailbox: !!mailer.outbox,
  }));

  app.get('/api/auth/me', (c) => {
    const user = c.get('user');
    return c.json({ user: user ? users.publicUser(user) : null });
  });

  app.patch('/api/auth/me', async (c) => {
    const user = requireUser(c);
    const body = await parseBody(c, z.object({ name: name.min(1, 'Hãy nhập tên.') }));
    db.prepare('UPDATE users SET name = ? WHERE id = ?').run(body.name, user.id);
    return c.json({ user: users.publicUser(users.userById(db, user.id)!) });
  });

  /** Sends a login code and link; the account is created when it is used. */
  app.post('/api/auth/email/start', async (c) => {
    const body = await parseBody(c, z.object({ email }));
    limit(`mail-ip:${clientIp(c)}`, 20, 15 * MINUTE);
    limit(`mail:${body.email}`, 5, 60 * MINUTE);
    const issued = users.issueCode(db, body.email, 'login', now());
    await send(emails.login(body.email, issued.code, link('login', issued.token)));
    return c.json({ ok: true });
  });

  /** Registration with a password: the account exists once the code from the email is entered. */
  app.post('/api/auth/register', async (c) => {
    const body = await parseBody(c, z.object({ email, password, name: name.optional() }));
    limit(`mail-ip:${clientIp(c)}`, 20, 15 * MINUTE);
    limit(`mail:${body.email}`, 5, 60 * MINUTE);
    const issued = users.issueCode(db, body.email, 'register', now(), { passwordHash: await hashPassword(body.password), name: body.name });
    await send(emails.register(body.email, issued.code, link('login', issued.token)));
    return c.json({ ok: true });
  });

  /** Signs in with the code or link from a login or registration email. */
  app.post('/api/auth/email/verify', async (c) => {
    const body = await parseBody(c, codeOrLink.extend({ name: name.optional() }).refine(...hasCodeOrLink));
    limit(`verify-ip:${clientIp(c)}`, 30, 15 * MINUTE);
    const result = body.token
      ? users.checkLink(db, body.token, 'login', now())
      : users.checkCode(db, body.email!, 'login', body.code!, now());
    if (!result.ok) throw new ApiError(400, 'invalid_code', result.message);
    const { used } = result;
    const payload = used.payload as { passwordHash?: string; name?: string } | null;
    const user = transaction(db, () => {
      const account = users.ensureUser(db, used.email, payload?.name ?? body.name, now());
      if (payload?.passwordHash) {
        users.setPassword(db, account.id, payload.passwordHash);
        users.deleteOtherSessions(db, account.id);
      }
      return users.userById(db, account.id)!;
    });
    startSession(c, user.id);
    return c.json({ user: users.publicUser(user) });
  });

  app.post('/api/auth/login', async (c) => {
    const body = await parseBody(c, z.object({ email, password: z.string().min(1, 'Hãy nhập mật khẩu.').max(200) }));
    limit(`login-ip:${clientIp(c)}`, 30, 15 * MINUTE);
    limit(`login:${body.email}`, 10, 15 * MINUTE);
    const user = users.userByEmail(db, body.email);
    const ok = await verifyPassword(body.password, user?.password_hash);
    if (!user || !ok) {
      throw new ApiError(401, 'bad_credentials', user && !user.password_hash
        ? 'Tài khoản này chưa đặt mật khẩu. Hãy đăng nhập bằng mã gửi qua email (hoặc Google).'
        : 'Email hoặc mật khẩu không đúng.');
    }
    startSession(c, user.id);
    return c.json({ user: users.publicUser(user) });
  });

  app.post('/api/auth/password/forgot', async (c) => {
    const body = await parseBody(c, z.object({ email }));
    limit(`mail-ip:${clientIp(c)}`, 20, 15 * MINUTE);
    limit(`mail:${body.email}`, 5, 60 * MINUTE);
    // Same answer whether or not the email has an account.
    if (users.userByEmail(db, body.email)) {
      const issued = users.issueCode(db, body.email, 'reset', now());
      await send(emails.reset(body.email, issued.code, link('reset', issued.token)));
    }
    return c.json({ ok: true });
  });

  app.post('/api/auth/password/reset', async (c) => {
    const body = await parseBody(c, codeOrLink.extend({ password }).refine(...hasCodeOrLink));
    limit(`verify-ip:${clientIp(c)}`, 30, 15 * MINUTE);
    const result = body.token
      ? users.checkLink(db, body.token, 'reset', now())
      : users.checkCode(db, body.email!, 'reset', body.code!, now());
    if (!result.ok) throw new ApiError(400, 'invalid_code', result.message);
    const user = users.userByEmail(db, result.used.email);
    if (!user) throw notFound('tài khoản');
    users.setPassword(db, user.id, await hashPassword(body.password));
    users.deleteOtherSessions(db, user.id);
    startSession(c, user.id);
    return c.json({ user: users.publicUser(users.userById(db, user.id)!) });
  });

  /** Sets or changes the password of the signed-in user; the current one is needed to change it. */
  app.post('/api/auth/password', async (c) => {
    const user = requireUser(c);
    const body = await parseBody(c, z.object({ currentPassword: z.string().max(200).optional(), password }));
    limit(`login:${user.email}`, 10, 15 * MINUTE);
    if (user.password_hash && !(await verifyPassword(body.currentPassword ?? '', user.password_hash))) {
      throw new ApiError(400, 'bad_credentials', 'Mật khẩu hiện tại không đúng.');
    }
    users.setPassword(db, user.id, await hashPassword(body.password));
    users.deleteOtherSessions(db, user.id, getCookie(c, SESSION_COOKIE));
    return c.json({ user: users.publicUser(users.userById(db, user.id)!) });
  });

  app.post('/api/auth/google', async (c) => {
    if (!deps.verifyGoogle) throw new ApiError(404, 'not_configured', 'Máy chủ chưa bật đăng nhập bằng Google.');
    const body = await parseBody(c, z.object({ credential: z.string().min(1).max(5000) }));
    limit(`login-ip:${clientIp(c)}`, 30, 15 * MINUTE);
    let profile: GoogleProfile;
    try {
      profile = await deps.verifyGoogle(body.credential);
    } catch {
      throw new ApiError(401, 'bad_credentials', 'Không xác thực được tài khoản Google. Hãy thử lại.');
    }
    if (!profile.email || !profile.emailVerified) throw new ApiError(401, 'bad_credentials', 'Tài khoản Google chưa xác minh email.');
    const user = transaction(db, () => {
      const found = users.userByGoogle(db, profile.sub);
      if (found) return found;
      const account = users.ensureUser(db, users.normalizeEmail(profile.email), profile.name, now());
      db.prepare('UPDATE users SET google_sub = ? WHERE id = ?').run(profile.sub, account.id);
      return users.userById(db, account.id)!;
    });
    startSession(c, user.id);
    return c.json({ user: users.publicUser(user) });
  });

  app.post('/api/auth/logout', (c) => {
    const value = getCookie(c, SESSION_COOKIE);
    if (value) users.deleteSession(db, value);
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  // --- Families ---

  const familyInfo = (family: families.Family, membership: Membership) => ({
    id: family.row.id, name: family.row.name, version: family.row.version, updatedAt: family.row.updated_at,
    membership, pendingProposals: families.pendingProposals(db, family.row.id),
  });

  app.get('/api/families', (c) => c.json({ families: families.listFamilies(db, requireUser(c).id) }));

  app.post('/api/families', async (c) => {
    const user = requireUser(c);
    const body = await parseBody(c, z.object({ name: name.min(1, 'Hãy đặt tên cho gia phả.'), data: z.unknown() }));
    limit(`create:${user.id}`, 20, 60 * MINUTE);
    const data = families.parseTree(body.data);
    const id = transaction(db, () => families.createFamily(db, { name: body.name, data, userId: user.id, now: now() }));
    const family = families.getFamily(db, id)!;
    return c.json({ family: familyInfo(family, { role: 'admin', branches: null }), data: family.data }, 201);
  });

  app.get('/api/families/:id', (c) => {
    const { membership } = requireMember(c, c.req.param('id'));
    const family = families.getFamily(db, c.req.param('id'))!;
    return c.json({ family: familyInfo(family, membership), data: family.data });
  });

  app.patch('/api/families/:id', async (c) => {
    requireMember(c, c.req.param('id'), true);
    const body = await parseBody(c, z.object({ name: name.min(1, 'Hãy đặt tên cho gia phả.') }));
    families.renameFamily(db, c.req.param('id'), body.name);
    return c.json({ ok: true });
  });

  app.delete('/api/families/:id', (c) => {
    requireMember(c, c.req.param('id'), true);
    families.deleteFamily(db, c.req.param('id'));
    return c.json({ ok: true });
  });

  /** Changes since a version the app holds; `reload` when it should fetch the whole tree again. */
  app.get('/api/families/:id/changes', (c) => {
    const familyId = c.req.param('id');
    const { membership } = requireMember(c, familyId);
    const since = Number(c.req.query('since'));
    const family = families.getFamily(db, familyId)!;
    if (!Number.isInteger(since)) throw new ApiError(400, 'bad_request', 'Thiếu phiên bản.');
    const result = since >= family.row.version ? { changes: [] } : families.changesSince(db, familyId, since);
    return c.json({ version: family.row.version, name: family.row.name, membership, pendingProposals: families.pendingProposals(db, familyId), ...result });
  });

  app.post('/api/families/:id/changes', async (c) => {
    const familyId = c.req.param('id');
    const { user, membership } = requireMember(c, familyId);
    const body = await parseBody(c, z.object({ baseVersion: version, changes: z.unknown() }));
    const changes = families.parseChanges(body.changes);
    const result = transaction(db, () => families.commitChanges(db, {
      familyId, userId: user.id, changes, baseVersion: body.baseVersion, membership, kind: 'edit', now: now(),
    }));
    return c.json(result);
  });

  /** Replaces the whole tree (restoring a backup); admins only. */
  app.put('/api/families/:id/data', async (c) => {
    const familyId = c.req.param('id');
    const { user } = requireMember(c, familyId, true);
    const body = await parseBody(c, z.object({ data: z.unknown() }));
    const data = families.parseTree(body.data);
    const result = transaction(db, () => families.commitChanges(db, {
      familyId, userId: user.id, baseVersion: null, kind: 'import', now: now(),
      changes: (current) => diffTrees(current, data),
      summary: `Khôi phục toàn bộ gia phả (${Object.keys(data.people).length} người)`,
    }));
    return c.json(result);
  });

  app.get('/api/families/:id/history', (c) => {
    const familyId = c.req.param('id');
    requireMember(c, familyId);
    const pagination = z.object({ before: pageInteger, limit: pageInteger }).safeParse({
      before: c.req.query('before'), limit: c.req.query('limit'),
    });
    if (!pagination.success) throw new ApiError(400, 'bad_request', 'Tham số phân trang không hợp lệ.');
    const before = pagination.data.before ?? Number.MAX_SAFE_INTEGER;
    const max = Math.min(pagination.data.limit ?? 50, 200);
    return c.json({ history: families.listHistory(db, familyId, before, max) });
  });

  app.get('/api/families/:id/history/:version', (c) => {
    const familyId = c.req.param('id');
    requireMember(c, familyId);
    const entry = families.historyEntry(db, familyId, Number(c.req.param('version')));
    if (!entry) throw notFound('thay đổi');
    return c.json({ entry });
  });

  /** Undoes one recorded change, if nothing it touched was changed again since. */
  app.post('/api/families/:id/history/:version/revert', (c) => {
    const familyId = c.req.param('id');
    const { user, membership } = requireMember(c, familyId);
    const entry = families.historyEntry(db, familyId, Number(c.req.param('version')));
    if (!entry) throw notFound('thay đổi');
    if (entry.kind === 'create') throw new ApiError(400, 'bad_request', 'Không thể hoàn tác việc tạo gia phả.');
    const result = transaction(db, () => families.commitChanges(db, {
      familyId, userId: user.id, changes: entry.previous, baseVersion: entry.version, membership, kind: 'revert',
      summary: `Hoàn tác: ${entry.summary}`, now: now(),
    }));
    return c.json(result);
  });

  // --- Members, invitations, share links ---

  app.get('/api/families/:id/members', (c) => {
    requireMember(c, c.req.param('id'));
    return c.json({ members: families.listMembers(db, c.req.param('id')) });
  });

  app.patch('/api/families/:id/members/:userId', async (c) => {
    const familyId = c.req.param('id');
    requireMember(c, familyId, true);
    const body = await parseBody(c, z.object({ role, branches }));
    families.setMembership(db, familyId, c.req.param('userId'), families.normalizeMembership(body.role, body.branches));
    return c.json({ members: families.listMembers(db, familyId) });
  });

  /** Admins remove members; anyone may leave. */
  app.delete('/api/families/:id/members/:userId', (c) => {
    const familyId = c.req.param('id');
    const { user } = requireMember(c, familyId, c.get('user')?.id !== c.req.param('userId'));
    families.removeMember(db, familyId, c.req.param('userId'));
    return c.json({ members: user.id === c.req.param('userId') ? [] : families.listMembers(db, familyId) });
  });

  app.get('/api/families/:id/invites', (c) => {
    requireMember(c, c.req.param('id'), true);
    return c.json({ invites: families.listInvites(db, c.req.param('id'), now()) });
  });

  /** Creates an invitation link, emailed when an address is given. */
  app.post('/api/families/:id/invites', async (c) => {
    const familyId = c.req.param('id');
    const { user } = requireMember(c, familyId, true);
    const body = await parseBody(c, z.object({ email: email.nullish().or(z.literal('')), role, branches }));
    limit(`invite:${user.id}`, 50, 60 * MINUTE);
    const membership = families.normalizeMembership(body.role, body.branches);
    const invite = families.createInvite(db, { familyId, email: body.email || null, membership, createdBy: user.id, now: now() });
    const url = link('invite', invite.token);
    if (body.email) {
      const family = families.getFamily(db, familyId)!;
      await send(emails.invite(body.email, family.row.name, user.name || user.email, describeMembership(membership), url));
    }
    return c.json({ invite: { id: invite.id, url, expiresAt: invite.expiresAt }, invites: families.listInvites(db, familyId, now()) }, 201);
  });

  app.delete('/api/families/:id/invites/:inviteId', (c) => {
    const familyId = c.req.param('id');
    requireMember(c, familyId, true);
    families.revokeInvite(db, familyId, c.req.param('inviteId'), now());
    return c.json({ invites: families.listInvites(db, familyId, now()) });
  });

  app.get('/api/invites/:token', (c) => {
    limit(`invite-ip:${clientIp(c)}`, 60, 15 * MINUTE);
    const invite = families.describeInvite(db, c.req.param('token'), now());
    if (!invite) throw new ApiError(404, 'not_found', 'Lời mời đã hết hạn, đã được dùng hoặc đã bị huỷ.');
    return c.json({ invite });
  });

  app.post('/api/invites/:token/accept', (c) => {
    const user = requireUser(c);
    limit(`invite-ip:${clientIp(c)}`, 60, 15 * MINUTE);
    const familyId = transaction(db, () => families.acceptInvite(db, c.req.param('token'), user.id, now()));
    return c.json({ familyId });
  });

  // --- Joining without an invitation: join codes, the family search, and requests admins review ---

  const joinMessage = z.string().trim().max(500, 'Lời nhắn quá dài (tối đa 500 ký tự).').default('');

  app.get('/api/families/:id/joining', (c) => {
    const familyId = c.req.param('id');
    requireMember(c, familyId, true);
    return c.json({ settings: joining.joinSettings(db, familyId), requests: joining.listJoinRequests(db, familyId) });
  });

  app.patch('/api/families/:id/joining', async (c) => {
    const familyId = c.req.param('id');
    requireMember(c, familyId, true);
    const body = await parseBody(c, z.object({
      code: z.enum(['new', 'off']).optional(),
      listed: z.boolean().optional(),
      description: z.string().trim().max(300, 'Mô tả quá dài (tối đa 300 ký tự).').optional(),
    }));
    return c.json({ settings: joining.updateJoinSettings(db, familyId, body) });
  });

  app.post('/api/families/:id/join-requests/:requestId/approve', async (c) => {
    const familyId = c.req.param('id');
    const { user } = requireMember(c, familyId, true);
    const body = await parseBody(c, z.object({ role, branches }));
    const membership = families.normalizeMembership(body.role, body.branches);
    const userId = transaction(db, () => joining.approveJoinRequest(db, { familyId, requestId: c.req.param('requestId'), membership, reviewerId: user.id, now: now() }));
    const member = users.userById(db, userId);
    const family = families.getFamily(db, familyId)!;
    if (member) {
      // The person is in either way; a lost email should not undo the approval.
      try {
        await mailer.send(emails.joinApproved(member.email, family.row.name, describeMembership(membership), link('family', familyId)));
      } catch (error) { console.error('Không gửi được email:', error); }
    }
    return c.json({ requests: joining.listJoinRequests(db, familyId), members: families.listMembers(db, familyId) });
  });

  app.post('/api/families/:id/join-requests/:requestId/reject', (c) => {
    const familyId = c.req.param('id');
    const { user } = requireMember(c, familyId, true);
    joining.rejectJoinRequest(db, { familyId, requestId: c.req.param('requestId'), reviewerId: user.id, now: now() });
    return c.json({ requests: joining.listJoinRequests(db, familyId) });
  });

  /** A family by its join code, so the person sees which one before asking. */
  app.get('/api/join/:code', (c) => {
    const user = requireUser(c);
    limit(`join-code:${user.id}`, 30, 15 * MINUTE);
    limit(`join-code-ip:${clientIp(c)}`, 60, 15 * MINUTE);
    const family = joining.familyByJoinCode(db, c.req.param('code'), user.id);
    if (!family) throw new ApiError(404, 'not_found', 'Mã tham gia không đúng hoặc đã bị đổi.');
    return c.json({ family });
  });

  app.get('/api/directory', (c) => {
    const user = requireUser(c);
    limit(`search:${user.id}`, 60, 15 * MINUTE);
    return c.json({ families: joining.searchFamilies(db, c.req.query('q') ?? '', user.id) });
  });

  app.get('/api/join-requests', (c) => c.json({ requests: joining.myJoinRequests(db, requireUser(c).id, now()) }));

  app.post('/api/join-requests', async (c) => {
    const user = requireUser(c);
    const body = await parseBody(c, z.object({ familyId: z.string().max(100).optional(), code: z.string().max(20).optional(), message: joinMessage })
      .refine((b) => !!b.familyId || !!b.code, 'Hãy nhập mã tham gia hoặc chọn một gia phả.'));
    limit(`join-request:${user.id}`, 20, 60 * MINUTE);
    if (body.code) limit(`join-code:${user.id}`, 30, 15 * MINUTE);
    const result = transaction(db, () => joining.requestToJoin(db, { familyId: body.familyId, code: body.code, userId: user.id, message: body.message, now: now() }));
    if (result.created) {
      const family = families.getFamily(db, result.familyId)!;
      const who = user.name ? `${user.name} (${user.email})` : user.email;
      for (const to of families.adminEmails(db, result.familyId, user.id)) {
        try {
          await mailer.send(emails.joinRequest(to, family.row.name, who, body.message, link('family', result.familyId)));
        } catch (error) { console.error('Không gửi được email:', error); }
      }
    }
    return c.json({ requestId: result.id, requests: joining.myJoinRequests(db, user.id, now()) }, result.created ? 201 : 200);
  });

  app.delete('/api/join-requests/:requestId', (c) => {
    const user = requireUser(c);
    joining.withdrawJoinRequest(db, c.req.param('requestId'), user.id, now());
    return c.json({ requests: joining.myJoinRequests(db, user.id, now()) });
  });

  const shareUrl = (value: string) => link('share', value);

  app.get('/api/families/:id/shares', (c) => {
    requireMember(c, c.req.param('id'), true);
    return c.json({ shares: families.listShares(db, c.req.param('id'), now()).map((s) => ({ ...s, url: shareUrl(s.token) })) });
  });

  app.post('/api/families/:id/shares', async (c) => {
    const familyId = c.req.param('id');
    const { user } = requireMember(c, familyId, true);
    const body = await parseBody(c, z.object({ label: z.string().trim().max(100).default(''), expiresInDays: z.number().int().min(1).max(3650).nullish() }));
    const expiresAt = body.expiresInDays ? new Date(now().getTime() + body.expiresInDays * 86_400_000).toISOString() : null;
    families.createShare(db, { familyId, label: body.label, expiresAt, createdBy: user.id, now: now() });
    return c.json({ shares: families.listShares(db, familyId, now()).map((s) => ({ ...s, url: shareUrl(s.token) })) }, 201);
  });

  app.delete('/api/families/:id/shares/:shareId', (c) => {
    const familyId = c.req.param('id');
    requireMember(c, familyId, true);
    families.revokeShare(db, familyId, c.req.param('shareId'), now());
    return c.json({ shares: families.listShares(db, familyId, now()).map((s) => ({ ...s, url: shareUrl(s.token) })) });
  });

  /** The tree behind a share link, without phone numbers, addresses or birth dates of the living. */
  app.get('/api/share/:token', (c) => {
    limit(`share-ip:${clientIp(c)}`, 120, MINUTE);
    const family = families.familyByShare(db, c.req.param('token'), now());
    if (!family) throw new ApiError(404, 'not_found', 'Link chia sẻ đã hết hạn hoặc đã bị thu hồi.');
    return c.json({
      family: { name: family.row.name, version: family.row.version, updatedAt: family.row.updated_at },
      data: redactForPublic(family.data, now()),
    });
  });

  // --- Proposals ---

  app.get('/api/families/:id/proposals', (c) => {
    const familyId = c.req.param('id');
    const { user, membership } = requireMember(c, familyId);
    const status = c.req.query('status') || null;
    return c.json({ proposals: families.listProposals(db, familyId, { userId: user.id, membership }, status) });
  });

  app.post('/api/families/:id/proposals', async (c) => {
    const familyId = c.req.param('id');
    const { user } = requireMember(c, familyId);
    const body = await parseBody(c, z.object({ baseVersion: version, changes: z.unknown(), message: z.string().max(1000).optional() }));
    limit(`propose:${user.id}`, 60, 60 * MINUTE);
    const changes = families.parseChanges(body.changes);
    const proposal = families.createProposal(db, { familyId, authorId: user.id, baseVersion: body.baseVersion, changes, message: body.message, now: now() });
    const family = families.getFamily(db, familyId)!;
    // Tell the admins; a failed email must not lose the proposal.
    const url = `${config.appUrl}/?family=${encodeURIComponent(familyId)}&proposals=1`;
    await Promise.all(families.adminEmails(db, familyId, user.id).map((to) =>
      mailer.send(emails.proposal(to, family.row.name, user.name || user.email, proposal.summary, url)).catch((error) => console.error('Không gửi được email:', error))));
    return c.json({ proposal }, 201);
  });

  app.post('/api/families/:id/proposals/:proposalId/approve', async (c) => {
    const familyId = c.req.param('id');
    const { user, membership } = requireMember(c, familyId);
    const body = await parseBody(c, z.object({ force: z.boolean().default(false) }));
    const result = transaction(db, () => families.approveProposal(db, {
      familyId, proposalId: c.req.param('proposalId'), reviewerId: user.id, membership, force: body.force, now: now(),
    }));
    return c.json(result);
  });

  app.post('/api/families/:id/proposals/:proposalId/reject', async (c) => {
    const familyId = c.req.param('id');
    const { user, membership } = requireMember(c, familyId);
    const body = await parseBody(c, z.object({ note: z.string().max(1000).optional() }));
    families.rejectProposal(db, { familyId, proposalId: c.req.param('proposalId'), reviewerId: user.id, membership, note: body.note, now: now() });
    return c.json({ ok: true });
  });

  app.delete('/api/families/:id/proposals/:proposalId', (c) => {
    const familyId = c.req.param('id');
    const { user } = requireMember(c, familyId);
    families.withdrawProposal(db, familyId, c.req.param('proposalId'), user.id, now());
    return c.json({ ok: true });
  });

  // --- Development mailbox, so codes and links can be read without a mail server ---

  if (mailer.outbox) {
    const outbox = mailer.outbox;
    app.get('/api/dev/outbox', (c) => c.json({ emails: outbox }));
  }

  app.all('/api/*', () => { throw new ApiError(404, 'not_found', 'Không có địa chỉ này.'); });

  app.onError((error, c) => {
    if (error instanceof ApiError) return c.json({ error: error.message, code: error.code, ...error.extra }, error.status);
    console.error(error);
    return c.json({ error: 'Máy chủ gặp lỗi. Hãy thử lại sau.', code: 'internal' }, 500);
  });

  return app;
};
