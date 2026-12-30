import { describe, expect, it } from 'vitest';
import { call, makeEnv } from './helpers/route-kit.js';
import { DatabaseSync } from './helpers/real-d1.js';

const suite = DatabaseSync ? describe : describe.skip;

suite('/support page', () => {
  it.each(['/support', '/support.html'])('%s answers 200 HTML with the support address', async (path) => {
    const res = await call(makeEnv(), path, { origin: null });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toMatch(/^text\/html/);
    const body = await res.text();
    expect(body).toMatch(/<title>[^<]+<\/title>/);
    expect(body).toContain('support@focusbro.net');
    expect(body).not.toContain('workers.dev');
  });
});
