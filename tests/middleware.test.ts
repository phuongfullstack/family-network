import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app';
import { loadConfig } from '../server/config';
import { openDatabase } from '../server/nodeDb';

describe('API middleware on unknown paths', () => {
  let db: ReturnType<typeof openDatabase> | undefined;
  afterEach(() => { db?.close(); });

  it.each(['missing', 'missing%0Apath', 'missing%0Dpath', 'missing%E2%80%A8path', 'missing%E2%80%A9path'])(
    'keeps headers and JSON errors for %s',
    async (path) => {
      db = openDatabase(':memory:');
      const app = createApp({
        db,
        config: { ...loadConfig({}), appUrl: 'http://app.test' },
        mailer: { send: async () => {} },
      });
      const response = await app.request(`/api/${path}`);
      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      expect(await response.json()).toMatchObject({ code: 'not_found' });
    },
  );
});
