import { describe, it, expect } from 'vitest';
import servedHtml from '../html.js';
import worker from '../index.js';

function directiveTokens(csp, name) {
  const part = csp
    .split(';')
    .map((s) => s.trim())
    .find((s) => s.startsWith(name + ' '));
  return part ? part.split(/\s+/).slice(1) : [];
}

describe('Cipher Radio Live Lo-Fi station integration', () => {
  it('embeds the Cipher Lo-Fi station button, outgoing cleanup, buffer cap, and in-flight guard', () => {
    expect(servedHtml).toContain('data-station="cipher-radio"');
    expect(servedHtml).toContain('toggleCipherRadio(this)');
    expect(servedHtml).toContain('https://api.groov.nexus/station/cipher-radio/now');
    expect(servedHtml).toContain('CIPHER_RADIO_MAX_BUFFERS = 2');
    expect(servedHtml).toContain('stopCipherNode(cipherRadioState.outgoing)');
    expect(servedHtml).toContain('cipherRadioState.syncing');
    expect(servedHtml).toContain('cipherRadioState.failedTrackIds');
  });

  it('pins exact https://api.groov.nexus token in APP_SHELL_CSP connect-src and media-src with zero wildcards', async () => {
    const res = await worker.fetch(new Request('https://focusbro.net/'), {}, { waitUntil() {} });
    const csp = res.headers.get('content-security-policy') || '';
    const media = directiveTokens(csp, 'media-src');
    const connect = directiveTokens(csp, 'connect-src');
    expect(media).toContain('https://api.groov.nexus');
    expect(connect).toContain('https://api.groov.nexus');
    expect([...media, ...connect].some((t) => t.includes('*'))).toBe(false);
  });
});
