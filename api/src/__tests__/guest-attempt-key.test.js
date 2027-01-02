/**
 * POST /auth/guest with the same attempt_key returns the SAME guest (a retry after a lost reply
 * makes no second account); another key, no key, or an expired key makes a new one.
 */
import { describe, it, expect } from 'vitest';
import worker from '../index.js';
import { DatabaseSync, makeMigratedD1, makeKV } from './helpers/real-d1.js';

const suite = DatabaseSync ? describe : describe.skip;
const ctx = { waitUntil() {}, passThroughOnException() {} };
const env = () => ({ DB: makeMigratedD1(), KV_CACHE: makeKV(), JWT_SECRET: 'test-secret-that-is-long-enough-for-hs256-0123456789', BUILD_SHA: 'abc1234' });
const guest = async (e, body) => {
  const res = await worker.fetch(new Request('https://focusbro.net/auth/guest', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }), e, ctx);
  expect(res.status).toBe(201);
  return (await res.json()).user_id;
};
const guests = (e) => e.DB.sqlite.prepare('SELECT COUNT(*) AS c FROM users WHERE is_guest = 1').get().c;

suite('guest start is idempotent per attempt key', () => {
  it('the same key twice is one guest; a different key is another', async () => {
    const e = env();
    const a = await guest(e, { attempt_key: 'attempt-key-0123456789' });
    const b = await guest(e, { attempt_key: 'attempt-key-0123456789' });
    const c = await guest(e, { attempt_key: 'attempt-key-other-987654' });
    expect(b).toBe(a);
    expect(c).not.toBe(a);
    expect(guests(e)).toBe(2);
  });
  it('without a key every call makes a guest, as before', async () => {
    const e = env();
    await guest(e, {});
    await guest(e, {});
    expect(guests(e)).toBe(2);
  });
  it('an expired key (over 10 minutes) makes a new guest', async () => {
    const e = env();
    const a = await guest(e, { attempt_key: 'attempt-key-0123456789' });
    e.DB.sqlite.prepare("UPDATE guest_attempts SET created_at = datetime('now', '-11 minutes')").run();
    const b = await guest(e, { attempt_key: 'attempt-key-0123456789' });
    expect(b).not.toBe(a);
  });
  it('a key whose guest was claimed cannot reopen that account', async () => {
    const e = env();
    const a = await guest(e, { attempt_key: 'attempt-key-0123456789' });
    e.DB.sqlite.prepare('UPDATE users SET is_guest = 0 WHERE id = ?').run(a);
    const b = await guest(e, { attempt_key: 'attempt-key-0123456789' });
    expect(b).not.toBe(a);
  });
  it('the loser of a race gets the winner\'s guest and creates no orphan user', async () => {
    const e = env();
    const winner = await guest(e, { attempt_key: 'attempt-key-0123456789' });
    // The loser read "no guest yet" before the winner committed: hide the fast-path lookup once.
    const real = e.DB;
    e.DB = {
      sqlite: real.sqlite,
      batch: (stmts) => real.batch(stmts),
      prepare(sql) {
        if (sql.includes('guest_attempts g JOIN users')) return { bind: () => ({ first: async () => null }) };
        return real.prepare(sql);
      },
    };
    const before = guests(e);
    const loser = await guest(e, { attempt_key: 'attempt-key-0123456789' });
    expect(loser).toBe(winner);
    expect(guests(e)).toBe(before);
  });
});
