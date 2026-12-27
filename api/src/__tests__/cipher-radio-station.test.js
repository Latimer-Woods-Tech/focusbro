import { describe, it, expect } from 'vitest';
import servedHtml from '../html.js';
import worker from '../index.js';

describe('Cipher Radio Live Lo-Fi station integration', () => {
  it('embeds the Cipher Lo-Fi station button and groov.nexus station feed URL in served HTML', () => {
    expect(servedHtml).toContain('data-station="cipher-radio"');
    expect(servedHtml).toContain('toggleCipherRadio(this)');
    expect(servedHtml).toContain('https://api.groov.nexus/station/cipher-radio/now');
  });

  it('allows https://api.groov.nexus in APP_SHELL_CSP connect-src and media-src without wildcards', async () => {
    const res = await worker.fetch(new Request('https://focusbro.net/'), {}, { waitUntil() {} });
    const csp = res.headers.get('content-security-policy') || '';
    expect(csp).toMatch(/media-src[^;]*https:\/\/api\.groov\.nexus/);
    expect(csp).toMatch(/connect-src[^;]*https:\/\/api\.groov\.nexus/);
    expect(csp).not.toContain('*.groov.nexus');
  });
});
