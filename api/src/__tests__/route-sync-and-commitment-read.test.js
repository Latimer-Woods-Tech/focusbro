/**
 * FBQ-24 R2 — the /sync/* routes and GET /api/commitments/:id, over a REAL
 * migrated SQLite D1 through the Worker's own fetch().
 *
 * Note: /sync/data (cloud snapshot upload + download) is documented latent — no
 * shipped client calls it — but the route is mounted and Pro-gated, so it must
 * not leak across accounts or accept junk. /sync/events is the live analytics
 * ingest the timer bridge posts to.
 */
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from './helpers/real-d1.js';
import { call, count, makeEnv, register, row, rows } from './helpers/route-kit.js';

const suite = DatabaseSync ? describe : describe.skip;
const pro = (env, user) => env.DB.sqlite.prepare("UPDATE users SET subscription_tier = 'pro' WHERE id = ?").run(user.id);
const FORGED = { cookie: '__Host-focusbro_session=forged.token.value' };
const upload = (env, user, body, headers = {}) => call(env, '/sync/data', { method: 'POST', cookie: user?.cookie, body, headers });
const download = (env, user) => call(env, '/sync/data', { cookie: user?.cookie });

suite('retired /sync/data, /sync/devices, and /sync/history (#470, real D1)', () => {
  it('returns 410 Gone with Cache-Control: no-store and writes nothing to D1 or KV even for a signed-in Pro session', async () => {
    const env = makeEnv();
    const me = await register(env, 'pro-retired-sync@example.com');
    pro(env, me);

    for (const res of [
      await download(env, null),
      await download(env, me),
      await upload(env, me, { data: { notes: 'x' }, base_revision: null }),
      await call(env, '/sync/devices', { method: 'POST', cookie: me.cookie, body: { id: 'laptop-1', name: 'Work' } }),
      await call(env, '/sync/devices', { cookie: me.cookie }),
      await call(env, '/sync/history?limit=5', { cookie: me.cookie }),
    ]) {
      expect(res.status).toBe(410);
      expect(res.headers.get('Cache-Control')).toMatch(/\bno-store\b/);
      expect(await res.json()).toEqual({ error: 'Gone' });
    }

    expect(count(env, 'SELECT COUNT(*) AS n FROM user_data_snapshots')).toBe(0);
    expect(count(env, 'SELECT COUNT(*) AS n FROM devices')).toBe(0);
    expect(await env.KV_CACHE.get(`user:${me.id}:latest`)).toBeNull();
  });
});

suite('/sync/events (real D1)', () => {
  const send = (env, user, events) => call(env, '/sync/events', { method: 'POST', cookie: user?.cookie, body: { events } });
  const stored = (env) => rows(env, 'SELECT user_id, event_type, client_event_id FROM analytics_events WHERE event_type != ?', 'registered');

  it('is 401 without a session and with a forged one, and records nothing', async () => {
    const env = makeEnv();
    expect((await send(env, null, [{ type: 'session_complete', id: 'e1' }])).status).toBe(401);
    expect((await send(env, FORGED, [{ type: 'session_complete', id: 'e1' }])).status).toBe(401);
    expect(count(env, "SELECT COUNT(*) AS n FROM analytics_events WHERE event_type = 'session_complete'")).toBe(0);
  });

  it('stores allowlisted events against the SESSION user (never a user_id in the payload), dedups by client id, and counts refusals', async () => {
    const env = makeEnv();
    const me = await register(env, 'events@example.com');
    const victim = await register(env, 'events-victim@example.com');
    const at = new Date().toISOString();
    const res = await send(env, me, [
      { id: 'e1', type: 'session_complete', at, tool: 'pomodoro', user_id: victim.id },
      { id: 'e1', type: 'session_complete', at, tool: 'pomodoro' }, // in-batch duplicate
      { id: 'e2', type: 'a_type_invented_tomorrow', at },
    ]);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, synced: 1, rejected: 1 });
    expect(stored(env)).toEqual([{ user_id: me.id, event_type: 'session_complete', client_event_id: 'e1' }]);
    expect(count(env, "SELECT COUNT(*) AS n FROM analytics_events WHERE user_id = ? AND event_type = 'session_complete'", victim.id)).toBe(0);

    // replay of the same client id from a later request does not double-count
    await send(env, me, [{ id: 'e1', type: 'session_complete', at, tool: 'pomodoro' }]);
    expect(count(env, "SELECT COUNT(*) AS n FROM analytics_events WHERE event_type = 'session_complete'")).toBe(1);
  });

  it('refuses events dated far in the past or the future', async () => {
    const env = makeEnv();
    const me = await register(env, 'events-time@example.com');
    const res = await send(env, me, [
      { id: 'old', type: 'session_complete', at: '2020-01-01T00:00:00.000Z' },
      { id: 'future', type: 'session_complete', at: '2099-01-01T00:00:00.000Z' },
    ]);
    expect((await res.json())).toMatchObject({ synced: 0, rejected: 2 });
    expect(count(env, "SELECT COUNT(*) AS n FROM analytics_events WHERE event_type = 'session_complete'")).toBe(0);
  });

  it('treats an empty batch as a no-op success', async () => {
    const env = makeEnv();
    const me = await register(env, 'events-empty@example.com');
    expect(await (await send(env, me, [])).json()).toMatchObject({ success: true, synced: 0 });
  });

  it('rejects a body that is not JSON with 400 (not a 500), nothing recorded', async () => {
    const env = makeEnv();
    const me = await register(env, 'events-junk@example.com');
    const res = await call(env, '/sync/events', { method: 'POST', cookie: me.cookie, body: 'nope', headers: { 'Content-Type': 'application/json' } });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON in request body' });
    expect(count(env, "SELECT COUNT(*) AS n FROM analytics_events WHERE event_type = 'session_complete'")).toBe(0);
  });
});



suite('GET /api/commitments/:id (real D1)', () => {
  async function withWord() {
    const env = makeEnv();
    const owner = await register(env, 'owner@example.com');
    const other = await register(env, 'intruder@example.com');
    const made = await call(env, '/api/commitments', {
      method: 'POST', cookie: owner.cookie,
      body: { title: 'start the taxes', details: 'just the folder', start_at: '2099-01-01T15:00:00.000Z', persona: 'ally', channel: 'push' },
    });
    expect(made.status).toBe(201);
    return { env, owner, other, id: (await made.json()).commitment.id };
  }
  const read = (env, who, id) => call(env, `/api/commitments/${id}`, { cookie: who?.cookie });

  it('is 401 without a session and with a forged one', async () => {
    const { env, id } = await withWord();
    expect((await read(env, null, id)).status).toBe(401);
    expect((await read(env, FORGED, id)).status).toBe(401);
  });

  it('returns the owner\'s word as stored, with its check-ins', async () => {
    const { env, owner, id } = await withWord();
    const res = await read(env, owner, id);
    expect(res.status).toBe(200);
    const body = await res.json();
    const stored = row(env, 'SELECT title, details, start_at, status, persona, channel FROM commitments WHERE id = ?', id);
    expect(body.commitment).toMatchObject({ id, ...stored, title: 'start the taxes', status: 'active' });
    const checkins = rows(env, 'SELECT id, status FROM commitment_checkins WHERE commitment_id = ? ORDER BY scheduled_for', id);
    expect(body.checkins.map((c) => ({ id: c.id, status: c.status }))).toEqual(checkins);
    expect(checkins.length).toBeGreaterThan(0);
  });

  it('AUTHZ: another account gets 404 — the same answer as an id that does not exist — and no data', async () => {
    const { env, other, id } = await withWord();
    const cross = await read(env, other, id);
    const missing = await read(env, other, 'no-such-commitment');
    expect(cross.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await cross.json()).toEqual(await missing.json());
    expect(JSON.stringify(await (await read(env, other, id)).json())).not.toContain('taxes');
  });
});
