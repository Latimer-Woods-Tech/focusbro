/**
 * POST /api/commitments with the same idempotency_key twice from one person saves one word.
 */
import { describe, it, expect } from 'vitest';
import { Router } from 'itty-router';
import { registerAccountabilityRoutes } from '../accountability.js';
import { generateUUID } from '../middleware.js';

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const ctx = {
  getAuthToken: (r) => { const h = r.headers.get('Authorization'); return h && h.startsWith('Bearer ') ? h.slice(7) : null; },
  verifyToken: async (t) => (t === 'u1' ? { sub: 'u1' } : t === 'u2' ? { sub: 'u2' } : null),
  jsonResponse,
  generateUUID,
};

function makeDB() {
  const rows = [];
  const checkins = [];
  const state = { active: 0, failCheckin: false, slotTaken: false };
  return {
    rows, checkins, state,
    async batch(stmts) {
      const snapR = rows.length, snapC = checkins.length;
      const out = [];
      try { for (const st of stmts) out.push(await st.run()); } catch (e) { rows.length = snapR; checkins.length = snapC; throw e; }
      return out;
    },
    prepare(sql) {
      let p = [];
      const st = {
        bind(...a) { p = a; return st; },
        async first() {
          if (/COUNT\(\*\)/i.test(sql)) return { c: state.active };
          if (/FROM commitments\s+WHERE user_id = \? AND idempotency_key = \?/i.test(sql)) {
            return rows.find((r) => r.user_id === p[0] && r.idempotency_key === p[1]) || null;
          }
          return null;
        },
        async all() { return { results: [] }; },
        async run() {
          if (/INSERT INTO commitments/i.test(sql)) {
            if (state.slotTaken) return { success: true, meta: { changes: 0 } };
            const key = /idempotency_key/i.test(sql) ? p[11] : null;
            rows.push({ id: p[0], user_id: p[1], title: p[2], details: p[3], start_at: p[4], checkin_at: p[5],
              channel: p[6], persona: p[7], timezone: p[8], recurrence: p[9], local_time: p[10], status: 'active', idempotency_key: key });
          }
          if (/INSERT INTO commitment_checkins/i.test(sql)) {
            if (state.failCheckin) throw new Error('D1 checkin insert failed');
            if (!rows.some((r) => r.id === p[5])) return { success: true, meta: { changes: 0 } };
            checkins.push({ id: p[0], commitment_id: p[1] });
          }
          return { success: true, meta: { changes: 1 } };
        },
      };
      return st;
    },
  };
}

function setup() {
  const router = Router();
  registerAccountabilityRoutes(router, ctx);
  const db = makeDB();
  const post = (token, body) => router.handle(new Request('https://x/api/commitments', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }), { DB: db, JWT_SECRET: 't' });
  return { db, post };
}
const body = (extra = {}) => ({
  title: 'Call the dentist', start_at: new Date(Date.now() + 3600e3).toISOString(),
  persona: 'ally', channel: 'push', recurrence: 'none', timezone: 'UTC', ...extra,
});

describe('commitment create idempotency', () => {
  it('two POSTs with the same key make one commitment and return the same id', async () => {
    const { db, post } = setup();
    const a = await post('u1', body({ idempotency_key: 'key-abcdef-123456' }));
    const b = await post('u1', body({ idempotency_key: 'key-abcdef-123456' }));
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(db.rows).toHaveLength(1);
    expect((await b.json()).commitment.id).toBe(db.rows[0].id);
  });
  it('another person with the same key gets their own word', async () => {
    const { db, post } = setup();
    await post('u1', body({ idempotency_key: 'key-abcdef-123456' }));
    await post('u2', body({ idempotency_key: 'key-abcdef-123456' }));
    expect(db.rows).toHaveLength(2);
  });
  it('without a key every POST still saves', async () => {
    const { db, post } = setup();
    await post('u1', body());
    await post('u1', body());
    expect(db.rows).toHaveLength(2);
  });
  it('retrying a saved word at the 50-word ceiling returns it, not 409', async () => {
    const { db, post } = setup();
    const a = await post('u1', body({ idempotency_key: 'key-abcdef-123456' }));
    expect(a.status).toBe(201);
    db.state.active = 50;
    const b = await post('u1', body({ idempotency_key: 'key-abcdef-123456' }));
    expect(b.status).toBe(200);
    expect((await b.json()).already_saved).toBe(true);
    const c = await post('u1', body({ idempotency_key: 'key-other-7654321' }));
    expect(c.status).toBe(409);
  });
  it('a failed check-in insert leaves no commitment, so the retry saves both', async () => {
    const { db, post } = setup();
    db.state.failCheckin = true;
    const a = await post('u1', body({ idempotency_key: 'key-abcdef-123456' }));
    expect(a.status).toBe(500);
    expect(db.rows).toHaveLength(0);
    db.state.failCheckin = false;
    const b = await post('u1', body({ idempotency_key: 'key-abcdef-123456' }));
    expect(b.status).toBe(201);
    expect(db.rows).toHaveLength(1);
    expect(db.checkins).toHaveLength(1);
    expect(db.checkins[0].commitment_id).toBe(db.rows[0].id);
  });
  it('a zero-change insert (slot taken between check and insert) returns 409 and leaves no check-in', async () => {
    const { db, post } = setup();
    db.state.slotTaken = true;
    const a = await post('u1', body({ idempotency_key: 'key-abcdef-123456' }));
    expect(a.status).toBe(409);
    expect((await a.json()).code).toBe('active_limit');
    expect(db.rows).toHaveLength(0);
    expect(db.checkins).toHaveLength(0);
  });
  it('the commitment insert carries the ceiling inside the statement', async () => {
    const { db, post } = setup();
    const seen = [];
    const orig = db.prepare.bind(db);
    db.prepare = (sql) => { seen.push(sql); return orig(sql); };
    await post('u1', body());
    const ins = seen.find((q) => /INSERT INTO commitments/i.test(q));
    expect(ins).toMatch(/WHERE \(SELECT COUNT\(\*\) FROM commitments WHERE user_id = \? AND status = 'active'\) < \?/);
    expect(seen.find((q) => /INSERT INTO commitment_checkins/i.test(q))).toMatch(/WHERE EXISTS/);
  });
});
