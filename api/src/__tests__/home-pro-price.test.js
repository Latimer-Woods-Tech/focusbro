/**
 * Finding R5 #1: the public home page must show the Pro price and a one-line
 * list of what Pro unlocks, linking to /pro/ — from the ONE source in pro.js.
 * The native app (Google Play + Apple 3.1.1) must see no price and no buy link.
 */
import { describe, it, expect } from 'vitest';
import worker from '../index.js';
import { PRO_PRICE_LABEL } from '../pro.js';

const stmt = { bind() { return stmt; }, first: async () => null, all: async () => ({ results: [] }), run: async () => ({ success: true }) };
const env = { JWT_SECRET: 'test-secret', BUILD_SHA: 'test', KV_CACHE: { get: async () => null, put: async () => {} }, DB: { prepare: () => stmt } };
const PRO_ENV = { ...env, STRIPE_SECRET_KEY: 'sk_test_x', PRO_PRICE_ID: 'price_x' };
const get = (path, ua, e = PRO_ENV) => worker.fetch(
  new Request(`https://focusbro.net${path}`, ua ? { headers: { 'User-Agent': ua } } : {}), e, { waitUntil() {} });
const WEB_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1';
const APP_UA = `${WEB_UA} FocusBroApp/1.0`;

describe('home page Pro price', () => {
  it('web: / shows the pro.js price and links to /pro/', async () => {
    const html = await (await get('/', WEB_UA)).text();
    expect(html).toContain(PRO_PRICE_LABEL);
    expect(html).toMatch(/<a[^>]+href="\/pro\/"[^>]*>/);
    expect(html).toMatch(/weekly report/i);
    expect(html).toMatch(/saved mixes/i);
    expect(html).not.toContain('<!--PRO_HOME_LINE-->');
  });

  it('web: the price line is a .pro-buy control (hidden by the native CSS rule)', async () => {
    const html = await (await get('/', WEB_UA)).text();
    expect(html).toMatch(/<p class="[^"]*pro-buy[^"]*" data-pro-home>[^<]*\$/);
  });

  it('native app: / carries no Pro price and no Pro home block at all', async () => {
    const html = await (await get('/', APP_UA)).text();
    expect(html).toMatch(/<html[^>]*data-native-app/);
    expect(html).not.toContain(PRO_PRICE_LABEL);
    expect(html).not.toContain('data-pro-home');
  });

  it('web: when Pro is not purchasable (no STRIPE_SECRET_KEY / PRO_PRICE_ID) / omits the Pro line entirely', async () => {
    for (const e of [env, { ...env, PRO_PRICE_ID: 'price_x' }, { ...env, STRIPE_SECRET_KEY: 'sk_test_x' }]) {
      const html = await (await get('/', WEB_UA, e)).text();
      expect(html).not.toContain(PRO_PRICE_LABEL);
      expect(html).not.toContain('data-pro-home');
      expect(html).not.toContain('<!--PRO_HOME_LINE-->');
    }
  });
});
