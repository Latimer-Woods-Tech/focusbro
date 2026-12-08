import { describe, expect, it } from 'vitest';
import worker, { generateToken } from '../index.js';

const JWT_SECRET = 'sync-validation-test-secret';

function makeEnv() {
  const state = { dbCalls: 0, kvWrites: 0, kvDeletes: [] };
  return {
    state,
    env: {
      JWT_SECRET,
      DB: {
        prepare() {
          state.dbCalls += 1;
          throw new Error('Retired sync/privacy routes must not access D1');
        },
      },
      KV_CACHE: {
        get: async () => null,
        put: async () => { state.kvWrites += 1; },
        delete: async (key) => { state.kvDeletes.push(key); },
      },
    },
  };
}

describe('retired /sync/data and POST /privacy/delete routes (#470)', () => {
  it('POST and GET /sync/data return 410 Gone without touching D1 or KV', async () => {
    const { env, state } = makeEnv();
    const token = await generateToken('sync-user', JWT_SECRET);

    for (const init of [
      { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ data: { sessionCount: 1 } }) },
      { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
    ]) {
      const response = await worker.fetch(new Request('https://focusbro.net/sync/data', init), env, {});
      expect(response.status).toBe(410);
      expect(await response.json()).toEqual({ error: 'Gone' });
    }

    expect(state).toEqual({ dbCalls: 0, kvWrites: 0, kvDeletes: [] });
  });

  it('POST /privacy/delete returns 410 Gone without touching D1 or KV', async () => {
    const { env, state } = makeEnv();
    const token = await generateToken('sync-user', JWT_SECRET);
    const response = await worker.fetch(new Request('https://focusbro.net/privacy/delete', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }), env, {});

    expect(response.status).toBe(410);
    expect(await response.json()).toEqual({ error: 'Gone' });
    expect(state).toEqual({ dbCalls: 0, kvWrites: 0, kvDeletes: [] });
  });
});
