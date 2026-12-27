import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runDueCheckins, runEscalations, runReturnNudges, SEND_LEASE_MIN, MAX_ATTEMPTS } from '../checkins-cron.js';
import { parseWhenReply, rependCheckin, registerAccountabilityRoutes } from '../accountability.js';
import { evaluateContactGate, registerConsentRoutes, sendSms, sendOtpSms, CONSENT_VERSION, consentLanguage } from '../consent.js';
import { signReplyTicket } from '../checkin-reply.js';
import { deleteAccount, registerAccountDeleteRoutes } from '../account-delete.js';
import { bytesToB64url, b64ToBytes } from '../webpush.js';
import { nextRevokedAtISO, hashSmsScopeKey, isSmsOutboundEnabled, measureSmsSegments, fitSingleSegmentSms, reserveSmsSegments, checkAndRecordReplyLoopGuard } from '../sms-gate.js';
import { DatabaseSync, makeMigratedD1, makeKV } from './helpers/real-d1.js';

const realSuite = DatabaseSync ? describe : describe.skip;
const DAYTIME = '2026-07-06T16:00:00.000Z';
const TELNYX_BASE = { TELNYX_API_KEY: 'k', TELNYX_FROM_NUMBER: '+15550001111', TELNYX_PUBLIC_KEY: 'pub' };
const telnyxCalls = (spy) => spy.mock.calls.filter(([u]) => String(u).includes('telnyx.com'));

function makeInboundPoster() {
  const handlers = {};
  const router = { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } };
  registerConsentRoutes(router, { getAuthToken: () => null, verifyToken: async () => null, jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }), generateUUID: () => crypto.randomUUID(), verifyInboundSignature: async () => true });
  let seqOffsetMs = 0;
  return (env, id, text, fromPhone = '+15557650001', opts = {}) => {
    const nowFn = (env && typeof env.__smsClockMs === 'function') ? env.__smsClockMs : () => Date.now();
    seqOffsetMs += 10;
    const defaultOccurredAt = new Date(nowFn() + seqOffsetMs).toISOString();
    const occurredAt = Object.prototype.hasOwnProperty.call(opts, 'occurredAt') ? opts.occurredAt : defaultOccurredAt;
    const payload = { from: { phone_number: fromPhone }, text, ...(opts.payloadExtra || {}) };
    const data = { id, event_type: 'message.received', payload };
    if (occurredAt !== undefined) data.occurred_at = occurredAt;
    return handlers['POST /api/webhooks/telnyx/inbound'](new Request('https://focusbro.net/api/webhooks/telnyx/inbound', {
      method: 'POST', headers: { 'telnyx-timestamp': '123', 'telnyx-signature-ed25519': 'sig' },
      body: JSON.stringify({ data }),
    }), env);
  };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function realPushKeys() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const [pubRaw, jwk] = [new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)), await crypto.subtle.exportKey('jwk', kp.privateKey)];
  const ua = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  return { env: { VAPID_PUBLIC_KEY: bytesToB64url(pubRaw), VAPID_PRIVATE_KEY: bytesToB64url(b64ToBytes(jwk.d)), JWT_SECRET: 's'.repeat(40) }, sub: { p256dh: bytesToB64url(new Uint8Array(await crypto.subtle.exportKey('raw', ua.publicKey))), auth: bytesToB64url(crypto.getRandomValues(new Uint8Array(16))) } };
}

function stepTomlQuoteMode(text, i, mode) {
  const ch = text[i];
  if (mode === '"""') {
    if (ch === '\\') return { mode, nextIndex: Math.min(text.length - 1, i + 1) };
    if (ch === '"') {
      let run = 1;
      while (i + run < text.length && text[i + run] === '"') run++;
      if (run >= 3) return { mode: null, nextIndex: i + Math.min(run, 5) - 1 };
      return { mode, nextIndex: i + run - 1 };
    }
    return { mode, nextIndex: i };
  }
  if (mode === "'''") {
    if (ch === "'") {
      let run = 1;
      while (i + run < text.length && text[i + run] === "'") run++;
      if (run >= 3) return { mode: null, nextIndex: i + Math.min(run, 5) - 1 };
      return { mode, nextIndex: i + run - 1 };
    }
    return { mode, nextIndex: i };
  }
  if (mode === '"') {
    if (ch === '\\') return { mode, nextIndex: Math.min(text.length - 1, i + 1) };
    return { mode: ch === '"' ? null : mode, nextIndex: i };
  }
  if (mode === "'") {
    return { mode: ch === "'" ? null : mode, nextIndex: i };
  }
  if (text.startsWith('"""', i)) return { mode: '"""', nextIndex: i + 2 };
  if (text.startsWith("'''", i)) return { mode: "'''", nextIndex: i + 2 };
  if (ch === '"') return { mode: '"', nextIndex: i };
  if (ch === "'") return { mode: "'", nextIndex: i };
  return { mode: null, nextIndex: i };
}

function scanUnclosedTripleQuote(text, activeDelim = null) {
  let mode = activeDelim;
  for (let i = 0; i < text.length; i++) {
    if (!mode && text[i] === '#') break;
    const step = stepTomlQuoteMode(text, i, mode);
    mode = step.mode;
    i = step.nextIndex;
  }
  return mode === '"""' || mode === "'''" ? mode : null;
}

function parseTomlSections(toml) {
  const sections = new Map([['<root>', []]]);
  let current = '<root>';
  let pendingLines = [];
  let openTriple = null;
  for (const rawLine of toml.split(/\r?\n/)) {
    if (openTriple) {
      pendingLines.push(rawLine);
      openTriple = scanUnclosedTripleQuote(rawLine, openTriple);
      if (!openTriple) {
        sections.get(current).push(stripTomlComment(pendingLines.join('\n')).trim());
        pendingLines = [];
      }
      continue;
    }
    const triple = scanUnclosedTripleQuote(rawLine, null);
    if (triple) {
      pendingLines = [rawLine];
      openTriple = triple;
      continue;
    }
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      const innerHdr = (line.startsWith('[[') && line.endsWith(']]') && line.length >= 4)
        ? line.slice(2, -2).trim()
        : line.slice(1, -1).trim();
      if (innerHdr) {
        current = innerHdr;
        if (!sections.has(current)) sections.set(current, []);
        continue;
      }
    }
    sections.get(current).push(line);
  }
  if (pendingLines.length) sections.get(current).push(pendingLines.join('\n').trim());
  return sections;
}

function decodeTomlBasicString(inner, { multiline = false } = {}) {
  const pattern = multiline
    ? /\\(?:([ \t]*\r?\n[ \t\r\n]*)|u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|(["\\/bfnrt]))/g
    : /\\(?:u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|(["\\/bfnrt]))/g;
  return inner.replace(pattern, (...args) => {
    const [, lineTrim, u4, u8, esc] = multiline ? args : [args[0], null, args[1], args[2], args[3]];
    if (lineTrim !== null && lineTrim !== undefined) return '';
    if (u4) return String.fromCodePoint(parseInt(u4, 16));
    if (u8) return String.fromCodePoint(parseInt(u8, 16));
    const map = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
    return map[esc] ?? esc;
  });
}

function stripTomlComment(rawLine) {
  let mode = null;
  for (let i = 0; i < rawLine.length; i++) {
    if (!mode && rawLine[i] === '#') return rawLine.slice(0, i);
    const step = stepTomlQuoteMode(rawLine, i, mode);
    mode = step.mode;
    i = step.nextIndex;
  }
  return rawLine;
}

function decodeTomlToken(tok) {
  const t = tok.trim();
  if (t.startsWith('"""') && t.endsWith('"""') && t.length >= 6) {
    return { isString: true, value: decodeTomlBasicString(t.slice(3, -3).replace(/^\r?\n/, ''), { multiline: true }) };
  }
  if (t.startsWith("'''") && t.endsWith("'''") && t.length >= 6) {
    return { isString: true, value: t.slice(3, -3).replace(/^\r?\n/, '') };
  }
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    return { isString: true, value: decodeTomlBasicString(t.slice(1, -1)) };
  }
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) {
    return { isString: true, value: t.slice(1, -1) };
  }
  return { isString: false, value: t };
}

function splitInlineAssignments(body) {
  const parts = [];
  let cur = '';
  let mode = null;
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (!mode && (ch === '{' || ch === '[')) {
      depth++; cur += ch; continue;
    }
    if (!mode && (ch === '}' || ch === ']')) {
      depth--; cur += ch; continue;
    }
    if (!mode && ch === ',' && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
      continue;
    }
    const step = stepTomlQuoteMode(body, i, mode);
    cur += body.slice(i, step.nextIndex + 1);
    mode = step.mode;
    i = step.nextIndex;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function splitTomlDottedKey(rawKey) {
  const segs = [];
  let cur = '';
  let inDouble = false;
  let inSingle = false;
  for (let i = 0; i < rawKey.length; i++) {
    const ch = rawKey[i];
    if (inDouble) {
      cur += ch;
      if (ch === '\\' && i + 1 < rawKey.length) cur += rawKey[++i];
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true; cur += ch;
    } else if (ch === "'") {
      inSingle = true; cur += ch;
    } else if (ch === '.') {
      segs.push(decodeTomlToken(cur).value);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) segs.push(decodeTomlToken(cur).value);
  return segs;
}

function parseAssignmentPair(expr) {
  let mode = null;
  for (let i = 0; i < expr.length; i++) {
    if (!mode && expr[i] === '=') {
      const keyPath = splitTomlDottedKey(expr.slice(0, i).trim());
      if (!keyPath.length) return null;
      return { keyPath, rhs: expr.slice(i + 1).trim() };
    }
    const step = stepTomlQuoteMode(expr, i, mode);
    mode = step.mode;
    i = step.nextIndex;
  }
  return null;
}

function formatTomlTableSegs(segs) {
  if (!segs.length) return '<root>';
  return segs
    .map((s) => (/^[A-Za-z0-9_-]+$/.test(s) ? s : JSON.stringify(s)))
    .join('.');
}

function tomlPathEquals(segs, target) {
  return Array.isArray(segs) && segs.length === target.length && segs.every((s, idx) => s === target[idx]);
}

function tomlPathStartsWith(segs, prefix) {
  return Array.isArray(segs) && segs.length >= prefix.length && prefix.every((s, idx) => s === segs[idx]);
}

function collectBindingsFromExpr(baseSegments, expr, bindings) {
  const pair = parseAssignmentPair(expr);
  if (!pair) return;
  const prefix = pair.keyPath.slice(0, -1);
  const leaf = pair.keyPath[pair.keyPath.length - 1];
  const tableSegs = [...baseSegments, ...prefix];
  if (pair.rhs.startsWith('{') && pair.rhs.endsWith('}')) {
    const nextBase = [...tableSegs, leaf];
    for (const item of splitInlineAssignments(pair.rhs.slice(1, -1))) {
      collectBindingsFromExpr(nextBase, item, bindings);
    }
  } else if (leaf === 'SMS_OUTBOUND_ENABLED') {
    const fullTable = formatTomlTableSegs(tableSegs);
    bindings.push({
      tableSegs,
      section: fullTable,
      fullTable,
      inVarsTable: tableSegs.length > 0 && tableSegs[tableSegs.length - 1] === 'vars',
      ...decodeTomlToken(pair.rhs),
    });
  }
}

function extractSmsOutboundBindings(toml) {
  const bindings = [];
  for (const [section, lines] of parseTomlSections(toml).entries()) {
    const baseSegments = section === '<root>' ? [] : splitTomlDottedKey(section);
    for (const raw of lines) {
      const cleaned = stripTomlComment(raw).trim();
      if (!cleaned) continue;
      collectBindingsFromExpr(baseSegments, cleaned, bindings);
    }
  }
  return bindings;
}

function findEnabledSmsSections(toml) {
  const enabled = new Set();
  for (const b of extractSmsOutboundBindings(toml)) {
    if (/^(?:1|true)$/i.test(String(b.value).trim())) enabled.add(b.fullTable);
  }
  return [...enabled];
}

function isProductionOnlySmsToml(toml) {
  const bindings = extractSmsOutboundBindings(toml);
  const prodBindings = bindings.filter((b) => tomlPathStartsWith(b.tableSegs, ['env', 'production']));
  if (prodBindings.length === 0) return false;
  if (!prodBindings.every((b) => tomlPathEquals(b.tableSegs, ['env', 'production', 'vars']) && b.isString && b.value === '1')) return false;
  const nonProdBindings = bindings.filter((b) => !tomlPathStartsWith(b.tableSegs, ['env', 'production']));
  return nonProdBindings.every((b) => !/^(?:1|true)$/i.test(String(b.value).trim()));
}

describe('wrangler.toml production SMS_OUTBOUND_ENABLED pin (FOCUSBRO-SMS-LIVE1 / #443 MNO_PROVISIONED)', () => {
  it('pins exact string SMS_OUTBOUND_ENABLED = "1" inside [env.production] vars only and decodes TOML unicode escapes', () => {
    const toml = readFileSync(fileURLToPath(new URL('../../../wrangler.toml', import.meta.url)), 'utf8');
    const cleanSections = new Map();
    for (const rawLine of toml.split(/\r?\n/)) {
      const clean = stripTomlComment(rawLine).trim();
      if (!clean) continue;
      const hdr = clean.match(/^\[\[?([^\]]+?)\]\]?$/);
      if (hdr) {
        if (!cleanSections.has(hdr[1].trim())) cleanSections.set(hdr[1].trim(), []);
      }
    }
    expect(cleanSections.has('env.production')).toBe(true);
    expect(isProductionOnlySmsToml(toml)).toBe(true);
    expect(findEnabledSmsSections('[vars]\nSMS_OUTBOUND_ENABLED = "1"\n[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "1" }')).toEqual(['vars', 'env.production.vars']);
    expect(findEnabledSmsSections('[env.development]\n"SMS_OUTBOUND_ENABLED" = "\\u0031"')).toEqual(['env.development']);
    // Rejects dotted key paths in non-production sections and top-level scope
    expect(isProductionOnlySmsToml('[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "1" }\n[env.development]\nvars.SMS_OUTBOUND_ENABLED = "1"')).toBe(false);
    expect(isProductionOnlySmsToml('env.development.vars.SMS_OUTBOUND_ENABLED = "1"\n[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "1" }')).toBe(false);
    expect(isProductionOnlySmsToml('env.development."vars"."SMS_OUTBOUND_ENABLED" = "\\u0031"\n[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "1" }')).toBe(false);
    // Rejects TOML triple-quoted literal and basic strings in non-production sections
    expect(isProductionOnlySmsToml("[env.production]\nvars = { SMS_OUTBOUND_ENABLED = \"1\" }\n[env.development.vars]\nSMS_OUTBOUND_ENABLED = '''1'''")).toBe(false);
    expect(isProductionOnlySmsToml('[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "1" }\n[env.development.vars]\nSMS_OUTBOUND_ENABLED = """1"""')).toBe(false);
    expect(isProductionOnlySmsToml('[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "1" }\n[env.development.vars]\nSMS_OUTBOUND_ENABLED = """\n\\u0031"""')).toBe(false);
    // TOML v1.0 4-5 closing quote runs followed by comments containing quotes must not swallow subsequent assignments
    expect(isProductionOnlySmsToml('[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "1" }\n[env.development.vars]\nNOTE = """ends with quote"""" # """"\nSMS_OUTBOUND_ENABLED = "1"')).toBe(false);
    expect(isProductionOnlySmsToml('[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "1" }\n[env.development.vars]\nNOTE = """two quotes""""" # """""\nSMS_OUTBOUND_ENABLED = "1"')).toBe(false);
    expect(isProductionOnlySmsToml('[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "1" }\n[env.development.vars]\nNOTE = """\nline 1\nends with quote"""" # """"\nSMS_OUTBOUND_ENABLED = "1"')).toBe(false);
    expect(isProductionOnlySmsToml("[env.production]\nvars = { SMS_OUTBOUND_ENABLED = \"1\" }\n[env.development.vars]\nNOTE = '''ends with apos'''' # ''''\nSMS_OUTBOUND_ENABLED = \"1\"")).toBe(false);
    // TOML v1.0 multiline basic string line-ending backslash followed by horizontal whitespace before newline trims to "1"
    expect(isProductionOnlySmsToml('[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "1" }\n[vars]\nSMS_OUTBOUND_ENABLED = """\\   \n  1"""')).toBe(false);
    expect(isProductionOnlySmsToml('[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "1" }\n[vars]\nSMS_OUTBOUND_ENABLED = """\\\t \r\n\t 1"""')).toBe(false);
    // Escaped literal backslash \\\\ before spaces + newline is NOT a line-ending trim (value is "\\   \n  1", not "1")
    expect(isProductionOnlySmsToml('[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "1" }\n[vars]\nSMS_OUTBOUND_ENABLED = """\\\\   \n  1"""')).toBe(true);
    // Rejects top-level SMS_OUTBOUND_ENABLED = "1" placed directly under [env.production] outside vars
    expect(isProductionOnlySmsToml('[env.production]\nSMS_OUTBOUND_ENABLED = "1"')).toBe(false);
    expect(isProductionOnlySmsToml('[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "1" }\nSMS_OUTBOUND_ENABLED = "1"')).toBe(false);
    // Accepts [env.production.vars] table form as well as [env.production] vars = { ... }
    expect(isProductionOnlySmsToml('[env.production.vars]\nSMS_OUTBOUND_ENABLED = "1"')).toBe(true);
    // Rejects quoted ["env.production".vars] / [env."production.vars"] table headers (TOML treats quoted dotted string as one segment!)
    expect(isProductionOnlySmsToml('[env.production]\nname = "focusbro"\n["env.production".vars]\nSMS_OUTBOUND_ENABLED = "1"')).toBe(false);
    expect(isProductionOnlySmsToml('[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "1" }\n["env.production".vars]\nSMS_OUTBOUND_ENABLED = "1"')).toBe(false);
    expect(isProductionOnlySmsToml('[env."production.vars"]\nSMS_OUTBOUND_ENABLED = "1"')).toBe(false);
    expect(isProductionOnlySmsToml('"env.production".vars.SMS_OUTBOUND_ENABLED = "1"\n[env.production]\nname = "focusbro"')).toBe(false);
    // Rejects non-string 1 or true in [env.production] (isSmsOutboundEnabled requires === "1")
    expect(isProductionOnlySmsToml('[env.production]\nvars = { SMS_OUTBOUND_ENABLED = true }')).toBe(false);
    expect(isProductionOnlySmsToml('[env.production]\nvars = { SMS_OUTBOUND_ENABLED = 1 }')).toBe(false);
    // Rejects unicode-escaped "\u0031" / "\U00000031", quoted keys, and boolean/int in non-production sections
    expect(isProductionOnlySmsToml('[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "1" }\n[env.development]\n"SMS_OUTBOUND_ENABLED" = "\\u0031"')).toBe(false);
    expect(isProductionOnlySmsToml('[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "1" }\n[env.development]\nvars = { "\\u0053MS_OUTBOUND_ENABLED" = "\\U00000031" }')).toBe(false);
    expect(isProductionOnlySmsToml('[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "1" }\n[env.development]\nvars = { \'SMS_OUTBOUND_ENABLED\' = \'1\' }')).toBe(false);
    expect(isProductionOnlySmsToml('[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "1" }\n[env.development]\nvars = { SMS_OUTBOUND_ENABLED = true }')).toBe(false);
    expect(isProductionOnlySmsToml('[vars]\n"SMS_OUTBOUND_ENABLED" = "1"\n[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "1" }')).toBe(false);
    expect(isProductionOnlySmsToml('[env.production]\nvars = { SMS_OUTBOUND_ENABLED = "0" }')).toBe(false);
  });

  it('isSmsOutboundEnabled requires exact string "1"', () => {
    for (const v of [undefined, '0', 'true', true, 1]) expect(isSmsOutboundEnabled({ SMS_OUTBOUND_ENABLED: v })).toBe(false);
    expect(isSmsOutboundEnabled({})).toBe(false);
    expect(isSmsOutboundEnabled({ SMS_OUTBOUND_ENABLED: '1' })).toBe(true);
  });

  (DatabaseSync ? it : it.skip)('sendOtpSms works when off AND enforces global 1000/day & 15000/mo segment caps', async () => {
    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    const db = makeMigratedD1();
    db.sqlite.exec(`INSERT INTO users (id, email, password_hash) VALUES ('u-otp', 'otp@example.com', 'h'), ('g999', 'g999@example.com', 'h'), ('g998', 'g998@example.com', 'h')`);
    const env = { ...TELNYX_BASE, DB: db, SMS_OUTBOUND_ENABLED: '0' };
    expect(await sendOtpSms(env, '+15557650001', 'FocusBro: Your code is 123456.', undefined, { scopeKey: 'u-otp', nowISO: DAYTIME })).toBe(true);
    expect(telnyxCalls(spy)).toHaveLength(1);
    db.sqlite.exec(`UPDATE sms_send_counters SET segments = 1000 WHERE scope = 'global' AND bucket_date = '2026-07-06'`);
    expect(await sendOtpSms(env, '+15557650999', 'FocusBro: Your code is 654321.', undefined, { scopeKey: 'g999', nowISO: DAYTIME })).toBe(false);
    expect(telnyxCalls(spy)).toHaveLength(1);
    db.sqlite.exec(`UPDATE sms_send_counters SET segments = 1 WHERE scope = 'global' AND bucket_date = '2026-07-06'; UPDATE sms_send_counters SET segments = 15000 WHERE scope = 'global' AND bucket_date = '2026-07'`);
    expect(await sendOtpSms(env, '+15557650998', 'FocusBro: Your code is 111222.', undefined, { scopeKey: 'g998', nowISO: DAYTIME })).toBe(false);
    expect(telnyxCalls(spy)).toHaveLength(1);
  });
});

describe('1-segment encoding-aware measurement & truncation', () => {
  it('counts GSM-7 basic as 1 septet, extension as 2 septets (limit 160), and UCS-2 as 70 units', () => {
    expect(measureSmsSegments('Hello world')).toEqual({ encoding: 'gsm7', units: 11, limit: 160, segments: 1 });
    expect(measureSmsSegments('^{}\\[~]|€')).toEqual({ encoding: 'gsm7', units: 18, limit: 160, segments: 1 });
    expect(measureSmsSegments('a'.repeat(160))).toMatchObject({ encoding: 'gsm7', units: 160, segments: 1 });
    expect(measureSmsSegments('a'.repeat(161))).toMatchObject({ encoding: 'gsm7', units: 161, segments: 2 });
    expect(measureSmsSegments('€'.repeat(80))).toMatchObject({ encoding: 'gsm7', units: 160, segments: 1 });
    expect(measureSmsSegments('€'.repeat(81))).toMatchObject({ encoding: 'gsm7', units: 162, segments: 2 });
    expect(measureSmsSegments('Yo 🔥')).toEqual({ encoding: 'ucs2', units: 5, limit: 70, segments: 1 });
    expect(measureSmsSegments('a'.repeat(68) + '🔥')).toMatchObject({ encoding: 'ucs2', units: 70, segments: 1 });
    expect(measureSmsSegments('a'.repeat(69) + '🔥')).toMatchObject({ encoding: 'ucs2', units: 71, segments: 2 });
  });

  it('truncates variable prefix before appending reply/STOP suffix into <=1 segment', () => {
    const suffix = 'Reply DONE or LATER. STOP to opt out.';
    const outGsm = fitSingleSegmentSms('You said you would finish filing all quarterly state and federal taxes plus bookkeeping receipts today at 2pm sharp without delay', suffix);
    expect(measureSmsSegments(outGsm).segments).toBe(1);
    expect(outGsm.endsWith(suffix)).toBe(true);
    const outExt = fitSingleSegmentSms('Budget €500 [Q1|Q2] ~ ' + '€'.repeat(80), suffix);
    expect(measureSmsSegments(outExt).segments).toBe(1);
    expect(outExt.endsWith(suffix)).toBe(true);
    const emojiSuffix = 'Reply DONE/LATER. STOP=end';
    const outUcs2 = fitSingleSegmentSms('🔥 '.repeat(35) + 'Write the full annual plan', emojiSuffix);
    expect(measureSmsSegments(outUcs2).segments).toBe(1);
    expect(outUcs2.length).toBeLessThanOrEqual(70);
    expect(outUcs2.endsWith(emojiSuffix)).toBe(true);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(outUcs2)).toBe(false);
  });
});

function seedCm(db, { title = 'open the tax folder', ch = 'text', status = 'pending', delivered = null, id = 'ci1', start = '2026-07-06T15:59:00.000Z', sched = start } = {}) {
  db.sqlite.prepare(`INSERT INTO commitments (id, user_id, title, start_at, channel, timezone, status) VALUES ('cm1', 'u1', ?, ?, ?, 'UTC', 'active')`).run(title, start, ch);
  db.sqlite.prepare(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at) VALUES (?, 'cm1', 'u1', ?, ?, ?, ?)`).run(id, sched, ch, status, delivered);
}

realSuite('SMS_OUTBOUND_ENABLED gate, Push fallback, STOP/HELP & D1 caps', () => {
  let db;
  beforeEach(() => {
    db = makeMigratedD1();
    db.sqlite.exec(`INSERT INTO users (id, email, password_hash, phone, phone_verified_at) VALUES ('u1', 'u1@example.com', 'x', '+15557650001', datetime('now'));
      INSERT INTO pro_purchases (id, user_id, stripe_session_id, status, paid_at) VALUES ('pp1', 'u1', 'cs_1', 'paid', '2026-07-01T00:00:00Z');`);
    db.sqlite.prepare(
      `INSERT INTO contact_consent (id, user_id, channel, status, consent_version, consent_text, phone, timezone, granted_at)
       VALUES ('cc1', 'u1', 'text', 'granted', ?, ?, '+15557650001', 'UTC', '2026-07-01T00:00:00Z')`
    ).run(CONSENT_VERSION, consentLanguage('text'));
  });

  it('cron check-in with SMS_OUTBOUND_ENABLED !== "1" makes ZERO Telnyx calls and falls back to Push', async () => {
    const keys = await realPushKeys();
    seedCm(db);
    db.sqlite.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ('ps1', 'u1', 'https://fcm.googleapis.com/fcm/send/sub1', ?, ?)`).run(keys.sub.p256dh, keys.sub.auth);
    for (const badFlag of [undefined, '0', 'true', false]) {
      for (const telnyxCfg of [TELNYX_BASE, {}]) {
        db.sqlite.exec(`UPDATE commitment_checkins SET status = 'pending', delivered_at = NULL, attempts = 0`);
        const spy = vi.fn(async () => ({ ok: true, status: 201 }));
        vi.stubGlobal('fetch', spy);
        const summary = await runDueCheckins({ DB: db, ...telnyxCfg, ...keys.env, SMS_OUTBOUND_ENABLED: badFlag }, { now: DAYTIME });
        expect(telnyxCalls(spy)).toHaveLength(0);
        expect(spy.mock.calls.filter(([u]) => String(u).includes('fcm.googleapis.com'))).toHaveLength(1);
        expect(summary.sent).toBe(1);
      }
    }
  });

  it('escalations and return nudges make ZERO Telnyx calls when off', async () => {
    seedCm(db, { title: 'stretch', ch: 'push', status: 'sent', start: '2026-06-20T15:00:00.000Z', sched: '2026-07-06T15:30:00.000Z', delivered: '2026-07-06T15:30:00.000Z' });
    db.sqlite.exec(`INSERT INTO analytics_events (user_id, event_type, created_at) VALUES ('u1', 'commitment_created', '2026-06-20 15:00:00')`);
    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    expect((await runEscalations({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '0' }, { now: DAYTIME })).escalated).toBe(0);
    expect(telnyxCalls(spy)).toHaveLength(0);
    db.sqlite.exec(`UPDATE commitment_checkins SET status = 'kept', responded_at = datetime('now')`);
    expect((await runReturnNudges({ DB: db, KV_CACHE: makeKV(), ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '0' }, { now: DAYTIME })).nudged).toBe(0);
    expect(telnyxCalls(spy)).toHaveLength(0);
  });

  it('inbound webhook: non-STOP/HELP replies update D1 with ZERO Telnyx calls when off; STOP & HELP send 1-segment confirmation', async () => {
    const postInbound = makeInboundPoster();
    seedCm(db, { title: 'file taxes', status: 'sent', start: '2026-07-06T15:00:00.000Z', delivered: '2026-07-06T15:00:00.000Z' });
    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    const envOff = { DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '0' };
    const rKept = await postInbound(envOff, 'evt_kept', 'DONE');
    expect(rKept.status).toBe(200);
    expect(await rKept.json()).toMatchObject({ ok: true, action: 'checkin_kept' });
    expect(db.sqlite.prepare('SELECT status FROM commitment_checkins WHERE id = ?').get('ci1').status).toBe('kept');
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect((await postInbound(envOff, 'evt_help', 'HELP')).status).toBe(200);
    expect(telnyxCalls(spy)).toHaveLength(1);
    expect(measureSmsSegments(JSON.parse(telnyxCalls(spy)[0][1].body).text).segments).toBe(1);
    expect((await postInbound(envOff, 'evt_stop', 'STOP')).status).toBe(200);
    expect(telnyxCalls(spy)).toHaveLength(2);
    expect(measureSmsSegments(JSON.parse(telnyxCalls(spy)[1][1].body).text).segments).toBe(1);
    expect(db.sqlite.prepare('SELECT status FROM contact_consent WHERE id = ?').get('cc1').status).toBe('revoked');
    const rStart = await postInbound(envOff, 'evt_start', 'START');
    expect(rStart.status).toBe(200);
    expect(await rStart.json()).toMatchObject({ ok: true, action: 'opted_in' });
    expect(db.sqlite.prepare('SELECT status FROM contact_consent WHERE id = ?').get('cc1').status).toBe('granted');
    expect(telnyxCalls(spy)).toHaveLength(2);
  });

  it('suppresses >=2nd unclear reply per checkin_id and >3 replies per phone per rolling 60m', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const postInbound = makeInboundPoster();
    seedCm(db, { title: 'file taxes', status: 'sent', start: '2026-07-06T15:00:00.000Z', delivered: '2026-07-06T15:00:00.000Z' });

    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    const envOn = { DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' };
    const post = (id, text) => postInbound(envOn, id, text);

    expect((await post('e1', 'blargle')).status).toBe(200);
    expect(telnyxCalls(spy)).toHaveLength(1);
    expect((await post('e2', 'wibble')).status).toBe(200);
    expect(telnyxCalls(spy)).toHaveLength(1);
    await post('e3', 'HELP');
    await post('e4', 'HELP');
    expect(telnyxCalls(spy)).toHaveLength(3);
    expect((await post('e5', 'HELP')).status).toBe(200);
    expect(telnyxCalls(spy)).toHaveLength(3);

    const allLogs = [...warnSpy.mock.calls, ...logSpy.mock.calls].flat().join(' ');
    expect(allLogs).toContain('sms_loop_guard_suppressed');

    for (const [ts, want] of [['2026-07-06T22:59:00.000Z', true], ['2026-07-06T23:58:00.000Z', true], ['2026-07-06T23:58:30.000Z', true], ['2026-07-07T00:00:01.000Z', true], ['2026-07-07T00:00:02.000Z', false], ['2026-07-07T00:00:03.000Z', false], ['2026-07-07T00:58:31.000Z', true]]) {
      expect((await checkAndRecordReplyLoopGuard({ DB: db }, { phone: '+15557650099', nowISO: ts })).allowed, ts).toBe(want);
    }
  });

  it('enforces 5/user/day, 60/user/30d, 1000/global/day, 15000/global/month and logs cap_warning at 12000/mo', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const env = { DB: db };
    for (let i = 0; i < 5; i++) expect((await reserveSmsSegments(env, { scopeKey: 'u1', segments: 1, nowISO: DAYTIME })).allowed).toBe(true);
    expect(await reserveSmsSegments(env, { scopeKey: 'u1', segments: 1, nowISO: DAYTIME })).toMatchObject({ allowed: false, cap: 'user_daily' });
    db.sqlite.exec(`DELETE FROM sms_send_counters`);
    for (let d = 1; d <= 12; d++) {
      const iso = `2026-07-${String(d).padStart(2, '0')}T12:00:00.000Z`;
      for (let i = 0; i < 5; i++) expect((await reserveSmsSegments(env, { scopeKey: 'u1', segments: 1, nowISO: iso })).allowed).toBe(true);
    }
    expect(await reserveSmsSegments(env, { scopeKey: 'u1', segments: 1, nowISO: '2026-07-13T12:00:00.000Z' })).toMatchObject({ allowed: false, cap: 'user_30d' });
    db.sqlite.exec(`DELETE FROM sms_send_counters; INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments) VALUES ('global', 'all', '2026-07-06', 1000)`);
    expect(await reserveSmsSegments(env, { scopeKey: 'u2', segments: 1, nowISO: DAYTIME })).toMatchObject({ allowed: false, cap: 'global_daily' });
    db.sqlite.exec(`DELETE FROM sms_send_counters; INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments) VALUES ('global', 'all', '2026-07', 11999)`);
    expect((await reserveSmsSegments(env, { scopeKey: 'u2', segments: 1, nowISO: DAYTIME })).allowed).toBe(true);
    db.sqlite.exec(`UPDATE sms_send_counters SET segments = 15000 WHERE scope = 'global' AND bucket_date = '2026-07'`);
    expect(await reserveSmsSegments(env, { scopeKey: 'u3', segments: 1, nowISO: DAYTIME })).toMatchObject({ allowed: false, cap: 'global_monthly' });
    const logs = [...warnSpy.mock.calls, ...logSpy.mock.calls].flat().join(' ');
    expect(logs).toContain('cap_warning');
    expect(logs).toContain('cap_exhausted');
  });

  it('fails CLOSED with refused_db_error and ZERO Telnyx fetches when DB throws, and emits sms_meter', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    const deadDb = { prepare: () => ({ bind() { return this; } }), batch: async () => { throw new Error('d1_down'); } };
    expect((await reserveSmsSegments({}, { scopeKey: 'u1', nowISO: DAYTIME })).reason).toBe('refused_db_error');
    expect((await reserveSmsSegments({ DB: { prepare: () => ({}) } }, { scopeKey: 'u1', nowISO: DAYTIME })).reason).toBe('refused_db_error');
    expect((await reserveSmsSegments({ DB: deadDb }, { scopeKey: 'u1', nowISO: DAYTIME })).reason).toBe('refused_db_error');
    expect(await sendSms({ ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1', DB: deadDb }, '+15557650001', 'hi')).toBe(false);
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect(errSpy.mock.calls.flat().join(' ')).toContain('refused_db_error');
    seedCm(db, { title: 'Complete all 2026 Q1 Q2 Q3 Q4 federal and state estimated tax worksheets and reconcile every bank statement line item' });
    expect((await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME })).sent).toBe(1);
    expect(telnyxCalls(spy)).toHaveLength(1);
    const bodyText = JSON.parse(telnyxCalls(spy)[0][1].body).text;
    expect(measureSmsSegments(bodyText).segments).toBe(1);
    expect(bodyText).toMatch(/Reply DONE/i);
    expect(logSpy.mock.calls.flat().join(' ')).toContain('sms_meter');
  });

  it('falls back to Web Push when scheduled text check-in hits user daily SMS cap', async () => {
    const keys = await realPushKeys();
    db.sqlite.prepare(`INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments) VALUES ('user', ?, '2026-07-06', 5)`).run(await hashSmsScopeKey('u1', keys.env));
    db.sqlite.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ('ps1', 'u1', 'https://fcm.googleapis.com/fcm/send/sub1', ?, ?)`).run(keys.sub.p256dh, keys.sub.auth);
    seedCm(db);
    const spy = vi.fn(async () => ({ ok: true, status: 201 }));
    vi.stubGlobal('fetch', spy);
    const s = await runDueCheckins({ DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect(spy.mock.calls.filter(([u]) => String(u).includes('fcm.googleapis.com'))).toHaveLength(1);
    expect(s.sent).toBe(1);
  });

  it('shares one 5/day cap across scheduled check-ins and STOP/HELP replies (5 + 3 HELP => 5 total) and 0020 carries -- ROLLBACK:', async () => {
    expect(readFileSync(fileURLToPath(new URL('../../../migrations/0020_sms_send_counters.sql', import.meta.url)), 'utf8')).toMatch(/^-- ROLLBACK:/m);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(DAYTIME));
      const postInbound = makeInboundPoster();
      db.sqlite.exec(`INSERT INTO commitments (id, user_id, title, start_at, channel, timezone, status) VALUES ('cm1', 'u1', 'open the tax folder', '2026-07-06T15:59:00.000Z', 'text', 'UTC', 'active')`);
      for (let i = 1; i <= 5; i++) db.sqlite.prepare(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status) VALUES (?, 'cm1', 'u1', ?, 'text', 'pending')`).run(`ci_cap_${i}`, `2026-07-06T15:5${i}:00.000Z`);
      const spy = vi.fn(async () => ({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', spy);
      const envOn = { DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' };
      expect((await runDueCheckins(envOn, { now: DAYTIME })).sent).toBe(5);
      expect(telnyxCalls(spy)).toHaveLength(5);
      for (let h = 1; h <= 3; h++) expect((await postInbound(envOn, `evt_h_${h}`, 'HELP')).status).toBe(200);
      expect(telnyxCalls(spy)).toHaveLength(5);
      expect((await postInbound(envOn, 'evt_stop_after_5', 'STOP')).status).toBe(200);
      expect(db.sqlite.prepare('SELECT status FROM contact_consent WHERE id = ?').get('cc1').status).toBe('revoked');
      expect(telnyxCalls(spy)).toHaveLength(5);
    } finally { vi.useRealTimers(); }
  });

  it('uses HMAC-keyed hashes, keeps unclear guard on open check-ins >48h, sweeps closed/stale rows, and fails closed + erases on account deletion', async () => {
    const env = { DB: db, JWT_SECRET: 'secret-pepper-for-hmac-0123456789' };
    expect(await hashSmsScopeKey('+15557650001', env)).not.toBe(await hashSmsScopeKey('+15557650001'));
    expect(await hashSmsScopeKey('+15557650001', env)).not.toBe(await hashSmsScopeKey('+15557650001', { JWT_SECRET: 'other-secret' }));
    db.sqlite.exec(`INSERT INTO sms_reply_guard (guard_key, count, window_start, updated_at) VALUES ('unclear:deadbeef', 1, '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'), ('phone:deadbeef:old', 1, '2026-07-06T10:00:00.000Z', '2026-07-06T10:00:00.000Z');
      INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments) VALUES ('user', 'stale_key', '2026-05-01', 3);`);
    seedCm(db, { title: 't', status: 'sent', id: 'ci_del_1', start: '2026-07-06T15:00:00.000Z' });

    expect((await reserveSmsSegments(env, { scopeKey: 'u1', secondaryScopeKey: '+15557650001', segments: 1, nowISO: DAYTIME })).allowed).toBe(true);
    expect((await reserveSmsSegments(env, { scopeKey: 'u_other', secondaryScopeKey: '+15559998888', segments: 1, nowISO: DAYTIME })).allowed).toBe(true);
    expect((await checkAndRecordReplyLoopGuard(env, { phone: '+15557650001', checkinId: 'ci_del_1', isUnclear: true, nowISO: DAYTIME })).allowed).toBe(true);
    // 49 hours later, ci_del_1 is STILL open (responded_at IS NULL, commitment active): 2nd unclear reply MUST still be blocked
    expect(await checkAndRecordReplyLoopGuard(env, { phone: '+15557650001', checkinId: 'ci_del_1', isUnclear: true, nowISO: '2026-07-08T17:30:00.000Z' })).toMatchObject({ allowed: false, reason: 'unclear_checkin_limit' });
    expect((await checkAndRecordReplyLoopGuard(env, { phone: '+15559998888', nowISO: '2026-07-08T17:30:00.000Z' })).allowed).toBe(true);

    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_reply_guard WHERE guard_key IN ('unclear:deadbeef', 'phone:deadbeef:old')`).get().n).toBe(0);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_send_counters WHERE scope_key = 'stale_key'`).get().n).toBe(0);

    // Lookup failure during deleteAccount MUST throw (never report deleted:true while leaving guard rows)
    const brokenDb = {
      prepare: (sql) => {
        if (/SELECT id FROM commitment_checkins/i.test(sql)) return { bind: () => ({ all: async () => { throw new Error('d1_lookup_boom'); } }) };
        return db.prepare(sql);
      },
      batch: (s) => db.batch(s),
    };
    await expect(deleteAccount({ ...env, DB: brokenDb }, 'u1')).rejects.toThrow('d1_lookup_boom');
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_reply_guard WHERE guard_key = 'unclear:ci_del_1'`).get().n).toBe(1);

    await deleteAccount(env, 'u1');
    const [uHash, pHash] = await Promise.all(['u1', '+15557650001'].map((v) => hashSmsScopeKey(v, env)));
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_send_counters WHERE scope_key IN (?, ?)`).get(uHash, pHash).n).toBe(0);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_reply_guard WHERE guard_key LIKE ? OR guard_key = 'unclear:ci_del_1'`).get(`phone:${pHash}:%`).n).toBe(0);
    expect(db.sqlite.prepare(`SELECT segments FROM sms_send_counters WHERE scope = 'global' AND bucket_date = '2026-07-06'`).get().segments).toBe(2);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_reply_guard`).get().n).toBe(1);
  });

  it('P1: verifying a different phone B does NOT carry over phone A SMS opt-in; falls back to Push until B explicitly opts in', async () => {
    const keys = await realPushKeys();
    db.sqlite.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ('ps1', 'u1', 'https://fcm.googleapis.com/fcm/send/sub1', ?, ?)`).run(keys.sub.p256dh, keys.sub.auth);
    const handlers = {};
    let lastOtp = null;
    const router = { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } };
    registerConsentRoutes(router, {
      getAuthToken: () => 'tok',
      verifyToken: async () => ({ sub: 'u1' }),
      jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
      generateUUID: () => crypto.randomUUID(),
      sendVerificationSms: async (_env, _phone, msg) => {
        const m = String(msg).match(/\b(\d{6})\b/);
        lastOtp = m ? m[1] : null;
        return true;
      },
    });
    const envOn = { DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' };

    // User previously opted in & verified +15557650001. Now verifies a DIFFERENT phone +15557650002 without submitting /api/consent for +15557650002.
    const rCode = await handlers['POST /api/consent/phone/code'](new Request('https://focusbro.net/api/consent/phone/code', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '+15557650002' }),
    }), envOn);
    expect(rCode.status).toBe(200);
    expect(lastOtp).toMatch(/^\d{6}$/);
    const rVer = await handlers['POST /api/consent/phone/verify'](new Request('https://focusbro.net/api/consent/phone/verify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: lastOtp }),
    }), envOn);
    expect(rVer.status).toBe(200);

    seedCm(db, { id: 'ci_new_phone' });
    const spy = vi.fn(async () => ({ ok: true, status: 201 }));
    vi.stubGlobal('fetch', spy);
    const s1 = await runDueCheckins(envOn, { now: DAYTIME });
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect(spy.mock.calls.filter(([u]) => String(u).includes('fcm.googleapis.com'))).toHaveLength(1);
    expect(s1.sent).toBe(1);

    // Escalation on a push check-in also sends ZERO SMS to +15557650002 without fresh consent.
    db.sqlite.exec(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at) VALUES ('ci_esc_np', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z')`);
    const esc1 = await runEscalations(envOn, { now: DAYTIME });
    expect(esc1.escalated).toBe(0);
    expect(telnyxCalls(spy)).toHaveLength(0);

    // Once user explicitly submits SMS opt-in for +15557650002, SMS check-ins go to +15557650002.
    const revAfterPhoneChange = db.sqlite.prepare(`SELECT revoked_at FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().revoked_at;
    const rOptIn = await handlers['POST /api/consent'](new Request('https://focusbro.net/api/consent', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: 'text',
        phone: '+15557650002',
        agree: true,
        fresh_assent: true,
        assent_nonce: 'asnt_phone_change_regrant_1',
        expected_revoked_at: revAfterPhoneChange,
        timezone: 'UTC',
      }),
    }), envOn);
    expect(rOptIn.status).toBe(200);
    expect(await rOptIn.json()).toMatchObject({ ok: true, phone_verified: true, status: 'granted' });

    db.sqlite.exec(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status) VALUES ('ci_after_optin', 'cm1', 'u1', '2026-07-06T15:59:00.000Z', 'text', 'pending')`);
    const spy2 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy2);
    const s2 = await runDueCheckins(envOn, { now: DAYTIME });
    expect(s2.sent).toBe(1);
    expect(telnyxCalls(spy2)).toHaveLength(1);
    expect(JSON.parse(telnyxCalls(spy2)[0][1].body).to).toBe('+15557650002');

    // Consent-first-then-verify on a third phone +15557650003 preserves consent on +15557650003.
    await handlers['POST /api/consent'](new Request('https://focusbro.net/api/consent', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'text', phone: '+15557650003', agree: true, timezone: 'UTC' }),
    }), envOn);
    await handlers['POST /api/consent/phone/code'](new Request('https://focusbro.net/api/consent/phone/code', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '+15557650003' }),
    }), envOn);
    await handlers['POST /api/consent/phone/verify'](new Request('https://focusbro.net/api/consent/phone/verify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: lastOtp }),
    }), envOn);
    expect(db.sqlite.prepare(`SELECT status, phone FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get()).toEqual({
      status: 'granted', phone: '+15557650003',
    });
  });

  it('P1: eliminates TOCTOU when users.phone changes to unverified after evaluateContactGate passes', async () => {
    const keys = await realPushKeys();
    db.sqlite.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ('ps1', 'u1', 'https://fcm.googleapis.com/fcm/send/sub1', ?, ?)`).run(keys.sub.p256dh, keys.sub.auth);
    seedCm(db, { id: 'ci_race' });

    let gatePhoneReads = 0;
    const racingDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/SELECT phone.*FROM users WHERE id = \?/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async first() {
                  const res = await bound.first();
                  gatePhoneReads++;
                  if (gatePhoneReads === 1) {
                    // Concurrent request mutates users.phone to unverified right after evaluateContactGate succeeds!
                    db.sqlite.exec(`UPDATE users SET phone = '+15557659999', phone_verified_at = NULL WHERE id = 'u1'`);
                  }
                  return res;
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };

    const spy = vi.fn(async () => ({ ok: true, status: 201 }));
    vi.stubGlobal('fetch', spy);
    const summary = await runDueCheckins({ DB: racingDb, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect(spy.mock.calls.filter(([u]) => String(u).includes('fcm.googleapis.com'))).toHaveLength(1);
    expect(summary.sent).toBe(1);

    // Same TOCTOU protection on runEscalations: zero Telnyx calls when phone becomes unverified mid-pass.
    db.sqlite.exec(`UPDATE users SET phone = '+15557650001', phone_verified_at = datetime('now') WHERE id = 'u1';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at) VALUES ('ci_esc_race', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z');`);
    gatePhoneReads = 0;
    const escSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', escSpy);
    const esc = await runEscalations({ DB: racingDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(escSpy)).toHaveLength(0);
    expect(esc.escalated).toBe(0);
    expect(esc.skipped).toBe(1);
  });

  it('P1: dormant runReturnNudges is Push-only and sends ZERO Telnyx SMS even when SMS_OUTBOUND_ENABLED === "1"', async () => {
    seedCm(db, { title: 'stretch', ch: 'push', status: 'kept', start: '2026-06-20T15:00:00.000Z', sched: '2026-06-20T15:30:00.000Z', delivered: '2026-06-20T15:30:00.000Z' });
    db.sqlite.exec(`UPDATE commitment_checkins SET responded_at = '2026-06-20T15:35:00.000Z';
      INSERT INTO analytics_events (user_id, event_type, created_at) VALUES ('u1', 'commitment_created', '2026-06-20 15:00:00');`);
    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    const noPush = await runReturnNudges({ DB: db, KV_CACHE: makeKV(), ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect(noPush).toMatchObject({ scanned: 1, nudged: 0, skipped: 1 });
  });

  it('P1: A/B interleaving verify race cannot relabel phone B consent to phone A (SQL-inline DB.batch reset)', async () => {
    const keys = await realPushKeys();
    db.sqlite.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ('ps1', 'u1', 'https://fcm.googleapis.com/fcm/send/sub1', ?, ?)`).run(keys.sub.p256dh, keys.sub.auth);
    // Start with phone A unverified so /phone/code issues a pending verification code for A while A holds granted consent.
    db.sqlite.exec(`UPDATE users SET phone = '+15557650001', phone_verified_at = NULL WHERE id = 'u1';
      UPDATE contact_consent SET status = 'granted', phone = '+15557650001' WHERE user_id = 'u1' AND channel = 'text';`);

    const handlers = {};
    let lastOtp = null;
    const router = { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } };
    registerConsentRoutes(router, {
      getAuthToken: () => 'tok',
      verifyToken: async () => ({ sub: 'u1' }),
      jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
      generateUUID: () => crypto.randomUUID(),
      sendVerificationSms: async (_env, _phone, msg) => {
        const m = String(msg).match(/\b(\d{6})\b/);
        lastOtp = m ? m[1] : null;
        return true;
      },
    });
    const baseEnv = { DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' };

    const rCodeA = await handlers['POST /api/consent/phone/code'](new Request('https://focusbro.net/api/consent/phone/code', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '+15557650001' }),
    }), baseEnv);
    expect(rCodeA.status).toBe(200);
    const codeA = lastOtp;

    // Intercept A's DB.batch: right before A's batch executes in SQLite, concurrent flow opts in & verifies phone B (+15557650002).
    let intercepted = false;
    const interleavingDb = {
      prepare: (sql) => db.prepare(sql),
      async batch(stmts) {
        if (!intercepted) {
          intercepted = true;
          db.sqlite.exec(`UPDATE users SET phone = '+15557650002', phone_verified_at = CURRENT_TIMESTAMP WHERE id = 'u1';
            UPDATE contact_consent SET status = 'granted', phone = '+15557650002', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text';`);
        }
        return db.batch(stmts);
      },
    };

    const rVerA = await handlers['POST /api/consent/phone/verify'](new Request('https://focusbro.net/api/consent/phone/verify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: codeA }),
    }), { ...baseEnv, DB: interleavingDb });
    expect(rVerA.status).toBe(200);
    expect(intercepted).toBe(true);

    const consentAfter = db.sqlite.prepare(`SELECT status, phone, revoke_source FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get();
    expect(consentAfter).toEqual({ status: 'revoked', phone: null, revoke_source: 'phone_changed' });
    expect(await evaluateContactGate(baseEnv, { userId: 'u1', channel: 'text', nowISO: DAYTIME })).toEqual({
      skip: 'no_consent', fallbackToPush: true,
    });

    seedCm(db, { id: 'ci_ab_race' });
    const spy = vi.fn(async () => ({ ok: true, status: 201 }));
    vi.stubGlobal('fetch', spy);
    const s = await runDueCheckins(baseEnv, { now: DAYTIME });
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect(spy.mock.calls.filter(([u]) => String(u).includes('fcm.googleapis.com'))).toHaveLength(1);
    expect(s.sent).toBe(1);
  });

  it('P1: STOP then START from un-consented phone B cannot bypass phone_changed, and evaluateContactGate rejects phone mismatch directly', async () => {
    // Direct standalone Law 1 unit test on evaluateContactGate phone-mismatch guard
    db.sqlite.exec(`UPDATE users SET phone = '+15557650002', phone_verified_at = CURRENT_TIMESTAMP WHERE id = 'u1';
      UPDATE contact_consent SET status = 'granted', phone = '+15557650001' WHERE user_id = 'u1' AND channel = 'text';`);
    expect(await evaluateContactGate({ DB: db }, { userId: 'u1', channel: 'text', nowISO: DAYTIME })).toEqual({
      skip: 'no_consent', fallbackToPush: true,
    });

    // Reset to verified + consented A (+15557650001), then verify B (+15557650002) WITHOUT web opt-in
    db.sqlite.exec(`UPDATE users SET phone = '+15557650001', phone_verified_at = CURRENT_TIMESTAMP WHERE id = 'u1';
      UPDATE contact_consent SET status = 'granted', phone = '+15557650001', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text';`);
    const keys = await realPushKeys();
    db.sqlite.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ('ps1', 'u1', 'https://fcm.googleapis.com/fcm/send/sub1', ?, ?)`).run(keys.sub.p256dh, keys.sub.auth);

    const handlers = {};
    let lastOtp = null;
    const router = { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } };
    registerConsentRoutes(router, {
      getAuthToken: () => 'tok',
      verifyToken: async () => ({ sub: 'u1' }),
      jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
      generateUUID: () => crypto.randomUUID(),
      verifyInboundSignature: async () => true,
      sendVerificationSms: async (_env, _phone, msg) => {
        const m = String(msg).match(/\b(\d{6})\b/);
        lastOtp = m ? m[1] : null;
        return true;
      },
    });
    const envOn = { DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' };

    await handlers['POST /api/consent/phone/code'](new Request('https://focusbro.net/api/consent/phone/code', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '+15557650002' }),
    }), envOn);
    await handlers['POST /api/consent/phone/verify'](new Request('https://focusbro.net/api/consent/phone/verify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: lastOtp }),
    }), envOn);

    const postInbound = makeInboundPoster();
    const stopSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', stopSpy);
    const rStop = await postInbound(envOn, 'evt_b_stop', 'STOP', '+15557650002');
    expect(rStop.status).toBe(200);
    const rStart = await postInbound(envOn, 'evt_b_start', 'START', '+15557650002');
    expect(rStart.status).toBe(200);
    const startBody = await rStart.json();
    expect(startBody.action).not.toBe('opted_in');

    const consentRow = db.sqlite.prepare(`SELECT status, phone, revoke_source FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get();
    expect(consentRow).toEqual({ status: 'revoked', phone: null, revoke_source: 'phone_changed' });
    expect(await evaluateContactGate(envOn, { userId: 'u1', channel: 'text', nowISO: DAYTIME })).toEqual({
      skip: 'no_consent', fallbackToPush: true,
    });

    seedCm(db, { id: 'ci_stop_start_b' });
    const cronSpy = vi.fn(async () => ({ ok: true, status: 201 }));
    vi.stubGlobal('fetch', cronSpy);
    const s = await runDueCheckins(envOn, { now: DAYTIME });
    expect(telnyxCalls(cronSpy)).toHaveLength(0);
    expect(cronSpy.mock.calls.filter(([u]) => String(u).includes('fcm.googleapis.com'))).toHaveLength(1);
    expect(s.sent).toBe(1);
  });

  it('P1: closes post-meter window when STOP or phone edit commits during reserveSmsSegments right before Telnyx fetch', async () => {
    const keys = await realPushKeys();
    db.sqlite.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ('ps1', 'u1', 'https://fcm.googleapis.com/fcm/send/sub1', ?, ?)`).run(keys.sub.p256dh, keys.sub.auth);
    seedCm(db, { id: 'ci_meter_stop' });

    let mutationMode = 'stop';
    const meterRaceDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /sms_send_counters/i.test(String((st && st._sql) || '')))) {
          if (mutationMode === 'stop') {
            db.sqlite.exec(`UPDATE contact_consent SET status = 'revoked', revoke_source = 'sms', revoked_at = CURRENT_TIMESTAMP WHERE user_id = 'u1' AND channel = 'text'`);
          } else if (mutationMode === 'phone_edit') {
            db.sqlite.exec(`UPDATE users SET phone = '+15557659999', phone_verified_at = NULL WHERE id = 'u1'`);
          }
        }
        return res;
      },
    };

    // Case A: STOP commits while reserveSmsSegments is executing -> 0 Telnyx calls, Push fallback on check-ins
    const spyStop = vi.fn(async () => ({ ok: true, status: 201 }));
    vi.stubGlobal('fetch', spyStop);
    const sStop = await runDueCheckins({ DB: meterRaceDb, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spyStop)).toHaveLength(0);
    expect(spyStop.mock.calls.filter(([u]) => String(u).includes('fcm.googleapis.com'))).toHaveLength(1);
    expect(sStop.sent).toBe(1);

    // Case B: users.phone changes to unverified while reserveSmsSegments is executing -> 0 Telnyx calls on both check-ins & escalations
    mutationMode = 'phone_edit';
    db.sqlite.exec(`UPDATE contact_consent SET status = 'granted', phone = '+15557650001', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status) VALUES ('ci_meter_phone', 'cm1', 'u1', '2026-07-06T15:59:00.000Z', 'text', 'pending');`);
    const spyPhone = vi.fn(async () => ({ ok: true, status: 201 }));
    vi.stubGlobal('fetch', spyPhone);
    const sPhone = await runDueCheckins({ DB: meterRaceDb, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spyPhone)).toHaveLength(0);
    expect(spyPhone.mock.calls.filter(([u]) => String(u).includes('fcm.googleapis.com'))).toHaveLength(1);
    expect(sPhone.sent).toBe(1);

    db.sqlite.exec(`UPDATE users SET phone = '+15557650001', phone_verified_at = CURRENT_TIMESTAMP WHERE id = 'u1';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at) VALUES ('ci_meter_esc', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z');`);
    const spyEsc = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyEsc);
    const esc = await runEscalations({ DB: meterRaceDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spyEsc)).toHaveLength(0);
    expect(esc.escalated).toBe(0);
    expect(esc.skipped).toBe(1);
  });

  it('P1: post-meter final read re-checks quiet hours and defers with ZERO Telnyx calls when quiet hours are saved during reserveSmsSegments', async () => {
    seedCm(db, { id: 'ci_meter_quiet' });

    const quietRaceDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /sms_send_counters/i.test(String((st && st._sql) || '')))) {
          // User saves quiet hours 09:00-20:00 UTC (covering DAYTIME = 16:00 UTC) while reserveSmsSegments is executing
          db.sqlite.exec(`UPDATE contact_consent SET quiet_start = 9, quiet_end = 20, timezone = 'UTC' WHERE user_id = 'u1' AND channel = 'text'`);
        }
        return res;
      },
    };

    const spyDue = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyDue);
    const sDue = await runDueCheckins({ DB: quietRaceDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spyDue)).toHaveLength(0);
    expect(sDue).toMatchObject({ sent: 0, deferred: 1 });
    const heldRow = db.sqlite.prepare(`SELECT status, next_attempt_at, lease_until FROM commitment_checkins WHERE id = 'ci_meter_quiet'`).get();
    expect(heldRow).toEqual({ status: 'pending', next_attempt_at: '2026-07-06T20:00:00.000Z', lease_until: null });

    // Same post-meter quiet-hours race on runEscalations: defers without latching escalated_at and makes ZERO Telnyx calls
    db.sqlite.exec(`UPDATE contact_consent SET quiet_start = NULL, quiet_end = NULL WHERE user_id = 'u1' AND channel = 'text';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at) VALUES ('ci_esc_quiet_race', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z');`);
    const spyEsc = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyEsc);
    const sEsc = await runEscalations({ DB: quietRaceDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spyEsc)).toHaveLength(0);
    expect(sEsc).toMatchObject({ escalated: 0, deferred: 1 });
    expect(db.sqlite.prepare(`SELECT escalated_at, escalation_retry_after FROM commitment_checkins WHERE id = 'ci_esc_quiet_race'`).get()).toEqual({
      escalated_at: null, escalation_retry_after: '2026-07-06T20:00:00.000Z',
    });
  });

  it('P1: sendSms re-verifies granted consent right after reserveSmsSegments so an interleaved STOP suppresses START confirmation and replies', async () => {
    const postInbound = makeInboundPoster();
    db.sqlite.exec(`UPDATE contact_consent SET status = 'revoked', revoke_source = 'sms', revoked_at = CURRENT_TIMESTAMP WHERE user_id = 'u1' AND channel = 'text'`);

    const stopDuringSendDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /sms_send_counters/i.test(String((st && st._sql) || '')))) {
          // Concurrent STOP commits while sendSms is awaiting reserveSmsSegments
          db.sqlite.exec(`UPDATE contact_consent SET status = 'revoked', revoke_source = 'sms', revoked_at = CURRENT_TIMESTAMP WHERE user_id = 'u1' AND channel = 'text'`);
        }
        return res;
      },
    };

    const spyStart = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyStart);
    const envRace = { DB: stopDuringSendDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' };
    const rStart = await postInbound(envRace, 'evt_start_stop_race', 'START', '+15557650001');
    expect(rStart.status).toBe(200);
    expect(telnyxCalls(spyStart)).toHaveLength(0);

    // Conversational reply (DONE) interleaved with STOP during reserveSmsSegments also sends ZERO Telnyx calls
    db.sqlite.exec(`UPDATE contact_consent SET status = 'granted', phone = '+15557650001', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text'`);
    seedCm(db, { id: 'ci_reply_stop_race', status: 'sent', start: '2026-07-06T15:00:00.000Z', delivered: '2026-07-06T15:00:00.000Z' });
    const spyDone = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyDone);
    const rDone = await postInbound(envRace, 'evt_done_stop_race', 'DONE', '+15557650001');
    expect(rDone.status).toBe(200);
    expect(telnyxCalls(spyDone)).toHaveLength(0);
  });

  it('P2: START requires matching non-null contact_consent.phone even when revoke_source is "sms" (not "phone_changed")', async () => {
    const postInbound = makeInboundPoster();
    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    const envOn = { DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' };

    // Case 1: revoke_source = 'sms', contact_consent.phone = '+15557650001', verified user phone = '+15557650002'
    db.sqlite.exec(`UPDATE users SET phone = '+15557650002', phone_verified_at = CURRENT_TIMESTAMP WHERE id = 'u1';
      UPDATE contact_consent SET status = 'revoked', revoke_source = 'sms', phone = '+15557650001', revoked_at = '2026-01-01T00:00:00.000000000Z' WHERE user_id = 'u1' AND channel = 'text';`);
    const r1 = await postInbound(envOn, 'evt_start_mismatch_sms', 'START', '+15557650002');
    expect(r1.status).toBe(200);
    expect((await r1.json()).action).not.toBe('opted_in');
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');
    expect(telnyxCalls(spy)).toHaveLength(0);

    // Case 2: revoke_source = 'sms', contact_consent.phone IS NULL
    db.sqlite.exec(`UPDATE contact_consent SET status = 'revoked', revoke_source = 'sms', phone = NULL, revoked_at = '2026-01-01T00:00:00.000000000Z' WHERE user_id = 'u1' AND channel = 'text'`);
    const r2 = await postInbound(envOn, 'evt_start_null_sms', 'START', '+15557650002');
    expect(r2.status).toBe(200);
    expect((await r2.json()).action).not.toBe('opted_in');
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');
    expect(telnyxCalls(spy)).toHaveLength(0);
  });

  it('P1: advances post-meter quiet-hours clock by elapsed clockMs and re-checks escalation nighttime window on fresh consent_timezone', async () => {
    // (a) Tick starts at 19:59:58Z before a 20:00-08:00 UTC quiet window; clockMs advances +5000ms during reserveSmsSegments -> 20:00:03Z -> deferred with ZERO Telnyx calls
    db.sqlite.exec(`UPDATE contact_consent SET quiet_start = 20, quiet_end = 8, timezone = 'UTC' WHERE user_id = 'u1' AND channel = 'text'`);
    const preQuietNow = '2026-07-06T19:59:58.000Z';
    seedCm(db, { id: 'ci_elapsed_quiet', start: '2026-07-06T19:59:00.000Z', sched: '2026-07-06T19:59:00.000Z' });

    let fakeClockMs = Date.parse(preQuietNow);
    const elapsedClockDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /sms_send_counters/i.test(String((st && st._sql) || '')))) {
          fakeClockMs += 5000; // crosses 20:00:00Z into 20:00:03Z quiet hours!
        }
        return res;
      },
    };

    const spyDue = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyDue);
    const sDue = await runDueCheckins(
      { DB: elapsedClockDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' },
      { now: preQuietNow, clockMs: () => fakeClockMs },
    );
    expect(telnyxCalls(spyDue)).toHaveLength(0);
    expect(sDue).toMatchObject({ sent: 0, deferred: 1 });
    expect(db.sqlite.prepare(`SELECT status, next_attempt_at FROM commitment_checkins WHERE id = 'ci_elapsed_quiet'`).get()).toEqual({
      status: 'pending', next_attempt_at: '2026-07-07T08:00:00.000Z',
    });

    // (b) Escalation starts in daytime timezone (UTC 16:00) with quiet_start/quiet_end NULL;
    // during reserveSmsSegments, contact_consent.timezone mutates to Asia/Tokyo (16:00Z = 01:00 JST, nighttime!) -> deferred with ZERO Telnyx calls
    db.sqlite.exec(`DELETE FROM commitment_checkins;
      UPDATE contact_consent SET quiet_start = NULL, quiet_end = NULL, timezone = 'UTC' WHERE user_id = 'u1' AND channel = 'text';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
        VALUES ('ci_esc_tz_race', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z');`);

    const tzRaceDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /sms_send_counters/i.test(String((st && st._sql) || '')))) {
          db.sqlite.exec(`UPDATE contact_consent SET timezone = 'Asia/Tokyo' WHERE user_id = 'u1' AND channel = 'text'`);
        }
        return res;
      },
    };

    const spyEsc = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyEsc);
    const sEsc = await runEscalations({ DB: tzRaceDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spyEsc)).toHaveLength(0);
    expect(sEsc).toMatchObject({ escalated: 0, deferred: 1 });
    expect(db.sqlite.prepare(`SELECT escalated_at, escalation_retry_after FROM commitment_checkins WHERE id = 'ci_esc_tz_race'`).get()).toEqual({
      escalated_at: null, escalation_retry_after: '2026-07-06T23:00:00.000Z',
    });
  });

  it('P1: refuses SMS when contact_consent.phone is NULL or blank even if status is granted and users.phone is verified', async () => {
    const keys = await realPushKeys();
    db.sqlite.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ('ps1', 'u1', 'https://fcm.googleapis.com/fcm/send/sub1', ?, ?)`).run(keys.sub.p256dh, keys.sub.auth);
    seedCm(db, { id: 'ci_null_consent_phone' });
    db.sqlite.exec(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
      VALUES ('ci_esc_null_phone', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z')`);

    for (const badConsentPhone of [null, '   ']) {
      db.sqlite.prepare(`UPDATE contact_consent SET status = 'granted', phone = ? WHERE user_id = 'u1' AND channel = 'text'`).run(badConsentPhone);
      db.sqlite.exec(`UPDATE commitment_checkins SET status = 'pending', delivered_at = NULL, attempts = 0 WHERE id = 'ci_null_consent_phone';
        UPDATE commitment_checkins SET escalated_at = NULL, escalation_sent_at = NULL WHERE id = 'ci_esc_null_phone';`);

      expect(await evaluateContactGate({ DB: db }, { userId: 'u1', channel: 'text', nowISO: DAYTIME })).toEqual({
        skip: 'no_consent', fallbackToPush: true,
      });

      const spy = vi.fn(async () => ({ ok: true, status: 201 }));
      vi.stubGlobal('fetch', spy);
      const envOn = { DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' };
      const sDue = await runDueCheckins(envOn, { now: DAYTIME });
      expect(telnyxCalls(spy)).toHaveLength(0);
      expect(spy.mock.calls.filter(([u]) => String(u).includes('fcm.googleapis.com'))).toHaveLength(1);
      expect(sDue.sent).toBe(1);

      const sEsc = await runEscalations(envOn, { now: DAYTIME });
      expect(telnyxCalls(spy)).toHaveLength(0);
      expect(sEsc.escalated).toBe(0);
      expect(sEsc.skipped).toBe(1);
    }
  });

  it('P1: sendSms post-meter check joins users and aborts when users.phone changes to unverified B during reserveSmsSegments', async () => {
    const postInbound = makeInboundPoster();
    seedCm(db, { id: 'ci_done_user_phone_race', status: 'sent', start: '2026-07-06T15:00:00.000Z', delivered: '2026-07-06T15:00:00.000Z' });

    const userPhoneRaceDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /sms_send_counters/i.test(String((st && st._sql) || '')))) {
          // users.phone updates to unverified B while contact_consent still says granted on A
          db.sqlite.exec(`UPDATE users SET phone = '+15557650002', phone_verified_at = NULL WHERE id = 'u1'`);
        }
        return res;
      },
    };

    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    const r = await postInbound({ DB: userPhoneRaceDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_done_uphone_race', 'DONE', '+15557650001');
    expect(r.status).toBe(200);
    expect(telnyxCalls(spy)).toHaveLength(0);
  });

  it('P1: runDueCheckins evaluates daytime scheduling intent in commitment timezone and defers when consent_timezone mutates to nighttime Asia/Tokyo during reserveSmsSegments', async () => {
    // 15:59 UTC is daytime in commitment timezone ('UTC'), but 00:59 JST in Asia/Tokyo!
    // Mutating contact_consent.timezone to 'Asia/Tokyo' (quiet_start = NULL) during reserveSmsSegments at 16:00 UTC (01:00 JST) must DEFER with ZERO Telnyx calls.
    seedCm(db, { id: 'ci_sched_tz_race', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });

    const schedTzRaceDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /sms_send_counters/i.test(String((st && st._sql) || '')))) {
          db.sqlite.exec(`UPDATE contact_consent SET quiet_start = NULL, quiet_end = NULL, timezone = 'Asia/Tokyo' WHERE user_id = 'u1' AND channel = 'text'`);
        }
        return res;
      },
    };

    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    const s = await runDueCheckins({ DB: schedTzRaceDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect(s).toMatchObject({ sent: 0, deferred: 1 });
    // 2026-07-07T08:00:00.000Z is 08:00 UTC and 17:00 JST — the first instant daytime in both recipientTz and scheduledTz.
    expect(db.sqlite.prepare(`SELECT status, next_attempt_at FROM commitment_checkins WHERE id = 'ci_sched_tz_race'`).get()).toEqual({
      status: 'pending', next_attempt_at: '2026-07-07T08:00:00.000Z',
    });
  });

  it('P1: OTP verification alone never backfills phone onto a legacy NULL-phone granted contact_consent row; revokes instead', async () => {
    const keys = await realPushKeys();
    db.sqlite.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ('ps1', 'u1', 'https://fcm.googleapis.com/fcm/send/sub1', ?, ?)`).run(keys.sub.p256dh, keys.sub.auth);
    db.sqlite.exec(`UPDATE users SET phone = NULL, phone_verified_at = NULL WHERE id = 'u1';
      UPDATE contact_consent SET status = 'granted', phone = NULL, revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text';`);

    const handlers = {};
    let lastOtp = null;
    const router = { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } };
    registerConsentRoutes(router, {
      getAuthToken: () => 'tok',
      verifyToken: async () => ({ sub: 'u1' }),
      jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
      generateUUID: () => crypto.randomUUID(),
      sendVerificationSms: async (_env, _phone, msg) => {
        const m = String(msg).match(/\b(\d{6})\b/);
        lastOtp = m ? m[1] : null;
        return true;
      },
    });
    const envOn = { DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' };

    const rCode = await handlers['POST /api/consent/phone/code'](new Request('https://focusbro.net/api/consent/phone/code', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '+15557650009' }),
    }), envOn);
    expect(rCode.status).toBe(200);
    const rVer = await handlers['POST /api/consent/phone/verify'](new Request('https://focusbro.net/api/consent/phone/verify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: lastOtp }),
    }), envOn);
    expect(rVer.status).toBe(200);

    expect(db.sqlite.prepare(`SELECT status, phone, revoke_source FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get()).toEqual({
      status: 'revoked', phone: null, revoke_source: 'phone_changed',
    });

    seedCm(db, { id: 'ci_legacy_null_backfill' });
    const spy = vi.fn(async () => ({ ok: true, status: 201 }));
    vi.stubGlobal('fetch', spy);
    const s = await runDueCheckins(envOn, { now: DAYTIME });
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect(spy.mock.calls.filter(([u]) => String(u).includes('fcm.googleapis.com'))).toHaveLength(1);
    expect(s.sent).toBe(1);
  });

  it('P1: delayed inbound STOP from old phone A does NOT revoke newly granted web consent on phone B', async () => {
    const postInbound = makeInboundPoster();
    let holderLookupDone = false;
    const stopRaceDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/SELECT id FROM users WHERE phone = \? AND phone_verified_at IS NOT NULL/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async first() {
                  const res = await bound.first();
                  if (!holderLookupDone) {
                    holderLookupDone = true;
                    // Account concurrently switches to phone B and completes explicit web opt-in on B!
                    db.sqlite.exec(`UPDATE users SET phone = '+15557650002', phone_verified_at = CURRENT_TIMESTAMP WHERE id = 'u1';
                      UPDATE contact_consent SET status = 'granted', phone = '+15557650002', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text';`);
                  }
                  return res;
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };

    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    const rStop = await postInbound({ DB: stopRaceDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_stale_stop_a', 'STOP', '+15557650001');
    expect(rStop.status).toBe(200);
    expect(holderLookupDone).toBe(true);
    expect(db.sqlite.prepare(`SELECT status, phone, revoke_source FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get()).toEqual({
      status: 'granted', phone: '+15557650002', revoke_source: null,
    });
  });

  it('P1: delayed inbound DONE/LATER reply from old phone A mutates ZERO check-in rows when account switches to phone B mid-webhook', async () => {
    const postInbound = makeInboundPoster();
    seedCm(db, { id: 'ci_inbound_switch_race', status: 'sent', start: '2026-07-06T15:00:00.000Z', delivered: '2026-07-06T15:00:00.000Z' });

    // Sub-case A: switch happens right after initial verified-user lookup (before consent check)
    let switchedAtHolder = false;
    const switchAfterHolderDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/SELECT id FROM users WHERE phone = \? AND phone_verified_at IS NOT NULL/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async first() {
                  const res = await bound.first();
                  if (!switchedAtHolder) {
                    switchedAtHolder = true;
                    db.sqlite.exec(`UPDATE users SET phone = '+15557650002', phone_verified_at = CURRENT_TIMESTAMP WHERE id = 'u1';
                      UPDATE contact_consent SET status = 'granted', phone = '+15557650002', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text';`);
                  }
                  return res;
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };

    const spy1 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy1);
    const r1 = await postInbound({ DB: switchAfterHolderDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_done_switch_1', 'DONE', '+15557650001');
    expect(r1.status).toBe(200);
    expect(db.sqlite.prepare(`SELECT status, responded_at FROM commitment_checkins WHERE id = 'ci_inbound_switch_race'`).get()).toEqual({
      status: 'sent', responded_at: null,
    });
    expect(telnyxCalls(spy1)).toHaveLength(0);

    // Sub-case B: switch happens AFTER open check-in lookup and RIGHT BEFORE the check-in UPDATE statement!
    db.sqlite.exec(`UPDATE users SET phone = '+15557650001', phone_verified_at = CURRENT_TIMESTAMP WHERE id = 'u1';
      UPDATE contact_consent SET status = 'granted', phone = '+15557650001', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text';`);
    let switchedAfterOpen = false;
    const switchBeforeUpdateDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/FROM commitment_checkins c[\s\S]*JOIN commitments m/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async first() {
                  const res = await bound.first();
                  if (!switchedAfterOpen) {
                    switchedAfterOpen = true;
                    db.sqlite.exec(`UPDATE users SET phone = '+15557650002', phone_verified_at = CURRENT_TIMESTAMP WHERE id = 'u1';
                      UPDATE contact_consent SET status = 'granted', phone = '+15557650002', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text';`);
                  }
                  return res;
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };

    const spy2 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy2);
    const r2 = await postInbound({ DB: switchBeforeUpdateDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_done_switch_2', 'DONE', '+15557650001');
    expect(r2.status).toBe(200);
    expect(switchedAfterOpen).toBe(true);
    expect(db.sqlite.prepare(`SELECT status, responded_at FROM commitment_checkins WHERE id = 'ci_inbound_switch_race'`).get()).toEqual({
      status: 'sent', responded_at: null,
    });
    expect(telnyxCalls(spy2)).toHaveLength(0);
  });

  it('P2: POST /api/consent rolls back users.phone atomically inside DB.batch when contact_consent write aborts', async () => {
    const handlers = {};
    const router = { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } };
    registerConsentRoutes(router, {
      getAuthToken: () => 'tok',
      verifyToken: async () => ({ sub: 'u1' }),
      jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
      generateUUID: () => crypto.randomUUID(),
    });

    db.sqlite.exec(`CREATE TRIGGER fail_consent_upsert_insert BEFORE INSERT ON contact_consent BEGIN SELECT RAISE(ABORT, 'simulated_consent_batch_abort'); END;
      CREATE TRIGGER fail_consent_upsert_update BEFORE UPDATE ON contact_consent BEGIN SELECT RAISE(ABORT, 'simulated_consent_batch_abort'); END;`);

    const res = await handlers['POST /api/consent'](new Request('https://focusbro.net/api/consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'text', phone: '+15557650099', agree: true, timezone: 'UTC' }),
    }), { DB: db, JWT_SECRET: 's'.repeat(40) });

    expect(res.status).toBe(500);
    const uRow = db.sqlite.prepare(`SELECT phone, phone_verified_at FROM users WHERE id = 'u1'`).get();
    expect(uRow.phone).toBe('+15557650001');
    expect(uRow.phone_verified_at).toBeTruthy();
  });

  it('P1: uses Telnyx Idempotency-Key + lease claim on escalations so post-send D1 errors or overlapping ticks transmit at most ONE follow-up SMS without pre-marking unsent rows', async () => {
    const makeIdempotentTelnyxSpy = () => {
      const seenKeys = new Map();
      let transmitted = 0;
      const spy = vi.fn(async (url, init = {}) => {
        if (!String(url).includes('telnyx.com')) return { ok: true, status: 200 };
        const hdrs = init.headers || {};
        const idemKey = hdrs['Idempotency-Key'] || hdrs['idempotency-key'] || '';
        expect(idemKey).toMatch(/^fb-(?:sched|esc)-[0-9a-f]{48}$/);
        const rawBody = String(init.body || '');
        if (seenKeys.has(idemKey)) {
          if (seenKeys.get(idemKey) !== rawBody) {
            return { ok: false, status: 422, text: async () => '{"errors":[{"code":"idempotency_key_payload_mismatch"}]}' };
          }
          return { ok: true, status: 200 };
        }
        seenKeys.set(idemKey, rawBody);
        transmitted++;
        return { ok: true, status: 200 };
      });
      return { spy, getTransmitted: () => transmitted, seenKeys };
    };

    // (a) Telnyx fetch succeeds (200 OK) with deterministic Idempotency-Key, then post-send D1 writes fail:
    // During the claim lease window (16:01Z), 0 ticks resend; once lease expires and D1 recovers, replay carries the EXACT SAME Idempotency-Key + body (0 duplicate SMS transmitted!) and converges escalated_at in D1!
    seedCm(db, { id: 'ci_esc_claim_1', ch: 'push', status: 'sent', start: '2026-07-06T15:00:00.000Z', sched: '2026-07-06T15:30:00.000Z', delivered: '2026-07-06T15:30:00.000Z' });
    let sentOccurred = false;
    const failPostSendDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (sentOccurred && /UPDATE commitment_checkins/i.test(sql)) {
          return {
            bind() {
              return {
                async run() { throw new Error('post_send_d1_write_boom'); },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };

    const gw = makeIdempotentTelnyxSpy();
    const spy1 = vi.fn(async (url, init) => {
      const r = await gw.spy(url, init);
      if (String(url).includes('telnyx.com')) sentOccurred = true;
      return r;
    });
    vi.stubGlobal('fetch', spy1);
    const envFailPost = { DB: failPostSendDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' };
    await runEscalations(envFailPost, { now: DAYTIME });
    expect(telnyxCalls(spy1)).toHaveLength(1);
    expect(gw.getTransmitted()).toBe(1);

    // 1 minute later (inside claim lease): 0 Telnyx requests
    vi.stubGlobal('fetch', gw.spy);
    const sWithinLease = await runEscalations({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-06T16:01:00.000Z' });
    expect(sWithinLease.escalated).toBe(0);
    expect(gw.getTransmitted()).toBe(1);

    // Past claim lease (16:16Z) with healthy D1: idempotent replay transmits 0 additional SMS (total transmitted === 1) and latches escalated_at in D1; subsequent tick at 16:17Z makes 0 Telnyx calls!
    await runEscalations({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-06T16:16:00.000Z' });
    expect(gw.getTransmitted()).toBe(1);
    expect(db.sqlite.prepare(`SELECT escalated_at FROM commitment_checkins WHERE id = 'ci_esc_claim_1'`).get().escalated_at).toBeTruthy();

    const spyAfterConverge = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyAfterConverge);
    const sAfterConverge = await runEscalations({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-06T16:17:00.000Z' });
    expect(telnyxCalls(spyAfterConverge)).toHaveLength(0);
    expect(sAfterConverge.escalated).toBe(0);

    // (b) Two overlapping runEscalations ticks racing on the same eligible check-in row send at most ONE escalation SMS
    db.sqlite.exec(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
      VALUES ('ci_esc_overlap', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z')`);
    let releaseScanBarrier;
    const scanBarrier = new Promise((resolve) => { releaseScanBarrier = resolve; });
    let scanHits = 0;
    const overlappingDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/FROM commitment_checkins c[\s\S]*escalated_at IS NULL/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async all() {
                  const res = await bound.all();
                  scanHits++;
                  if (scanHits >= 2) releaseScanBarrier();
                  await scanBarrier; // Both ticks finish scanning unlatched row before either claims/sends!
                  return res;
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };

    const gwOverlap = makeIdempotentTelnyxSpy();
    vi.stubGlobal('fetch', gwOverlap.spy);
    const envOverlap = { DB: overlappingDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' };
    const [rA, rB] = await Promise.all([
      runEscalations(envOverlap, { now: DAYTIME }),
      runEscalations(envOverlap, { now: DAYTIME }),
    ]);
    expect(telnyxCalls(gwOverlap.spy)).toHaveLength(1);
    expect(gwOverlap.getTransmitted()).toBe(1);
    expect(rA.escalated + rB.escalated).toBe(1);
  });

  it('P1: evaluates per-timezone night intent independently so 07:00 UTC (16:00 Tokyo) recovering at 21:00 UTC (06:00 Tokyo) and >12h next-night drift are deferred', async () => {
    // Case A (exact finding): scheduled at 07:00 UTC (scheduledTz='UTC'), recipient consent timezone='Asia/Tokyo' (16:00 JST daytime at scheduledAt, no quiet hours);
    // cron recovers at 21:00 UTC (06:00 JST next morning) -> MUST defer with ZERO Telnyx calls!
    db.sqlite.exec(`UPDATE contact_consent SET quiet_start = NULL, quiet_end = NULL, timezone = 'Asia/Tokyo' WHERE user_id = 'u1' AND channel = 'text'`);
    seedCm(db, { id: 'ci_tokyo_morning_late', start: '2026-07-06T07:00:00.000Z', sched: '2026-07-06T07:00:00.000Z' });
    const spyA = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyA);
    const sA = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-06T21:00:00.000Z' });
    expect(telnyxCalls(spyA)).toHaveLength(0);
    expect(sA).toMatchObject({ sent: 0, deferred: 1 });

    // Case B (converse at pre-claim gate): scheduled at 16:00 UTC (daytime in scheduledTz='UTC') while recipient consent is Asia/Tokyo (01:00 JST night), running at 16:01 UTC -> deferred with ZERO Telnyx calls!
    db.sqlite.exec(`DELETE FROM commitment_checkins;
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
        VALUES ('ci_converse_tokyo_night', 'cm1', 'u1', '2026-07-06T16:00:00.000Z', 'text', 'pending');`);
    const spyB = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyB);
    const sB = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-06T16:01:00.000Z' });
    expect(telnyxCalls(spyB)).toHaveLength(0);
    expect(sB).toMatchObject({ sent: 0, deferred: 1 });

    // Case C (>12h drift into a DIFFERENT night in same timezone): scheduled for 06:30 UTC (night 1), stalled 20h until 02:30 UTC the next morning (night 2) -> deferred with ZERO Telnyx calls!
    db.sqlite.exec(`DELETE FROM commitment_checkins;
      UPDATE contact_consent SET quiet_start = NULL, quiet_end = NULL, timezone = 'UTC' WHERE user_id = 'u1' AND channel = 'text';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
        VALUES ('ci_stalled_20h_next_night', 'cm1', 'u1', '2026-07-06T06:30:00.000Z', 'text', 'pending');`);
    const spyC = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyC);
    const sC = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-07T02:30:00.000Z' });
    expect(telnyxCalls(spyC)).toHaveLength(0);
    expect(sC).toMatchObject({ sent: 0, deferred: 1 });

    // Case D (isolates post-meter deliverText finalNowISO re-check):
    // scheduledAt = 2026-12-08T11:30:00.000Z (11:30 UTC daytime AND 20:30 JST daytime);
    // initial consent timezone = 'UTC', cron runs at now = 2026-12-08T12:05:00.000Z (12:05 UTC daytime -> passes pre-claim guard and reaches reserveSmsSegments!);
    // inside reserveSmsSegments, consent timezone mutates to 'Asia/Tokyo' (21:05 JST night!) -> ONLY post-meter finalNowISO night check blocks it!
    db.sqlite.exec(`DELETE FROM commitment_checkins;
      UPDATE contact_consent SET quiet_start = NULL, quiet_end = NULL, timezone = 'UTC' WHERE user_id = 'u1' AND channel = 'text';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
        VALUES ('ci_post_meter_tokyo_night', 'cm1', 'u1', '2026-12-08T11:30:00.000Z', 'text', 'pending');`);
    let meterHitD = false;
    const postMeterTzDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /sms_send_counters/i.test(String((st && st._sql) || '')))) {
          meterHitD = true;
          db.sqlite.exec(`UPDATE contact_consent SET timezone = 'Asia/Tokyo' WHERE user_id = 'u1' AND channel = 'text'`);
        }
        return res;
      },
    };
    const spyD = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyD);
    const sD = await runDueCheckins({ DB: postMeterTzDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-12-08T12:05:00.000Z' });
    expect(meterHitD).toBe(true);
    expect(telnyxCalls(spyD)).toHaveLength(0);
    expect(sD).toMatchObject({ sent: 0, deferred: 1 });
  });

  it('P2: stale-sender inbound LATER (awaiting_time, repend move, and repend open-twin merge branches) mutates neither A nor B check-in rows and sends ZERO replies', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-06T15:00:00.000Z'));
    try {
      const postInbound = makeInboundPoster();
      seedCm(db, { id: 'ci_later_race', status: 'sent', start: '2026-07-06T15:00:00.000Z', sched: '2026-07-06T15:00:00.000Z', delivered: '2026-07-06T15:00:00.000Z' });
      const twinISO = parseWhenReply('tomorrow 9am', { nowISO: '2026-07-06T15:00:00.000Z', timezone: 'UTC', defaultTime: null });
      expect(twinISO).toBe('2026-07-07T09:00:00.000Z');
      db.sqlite.exec(`INSERT INTO users (id, email, password_hash) VALUES ('u2', 'u2@example.com', 'x');
        INSERT INTO commitments (id, user_id, title, start_at, channel, timezone, status) VALUES ('cm_u2', 'u2', 'u2 word', '2026-07-06T15:00:00.000Z', 'text', 'UTC', 'active');
        INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at) VALUES ('ci_u2', 'cm_u2', 'u2', '2026-07-06T15:00:00.000Z', 'text', 'sent', '2026-07-06T15:00:00.000Z');`);

      const makeSwitchAfterOpenDb = () => {
        let switched = false;
        return {
          didSwitch: () => switched,
          db: {
            prepare(sql) {
              const stmt = db.prepare(sql);
              if (/FROM commitment_checkins c[\s\S]*JOIN commitments m/i.test(sql)) {
                return {
                  bind(...args) {
                    const bound = stmt.bind(...args);
                    return {
                      ...bound,
                      async first() {
                        const res = await bound.first();
                        if (!switched) {
                          switched = true;
                          db.sqlite.exec(`UPDATE users SET phone = '+15557650002', phone_verified_at = CURRENT_TIMESTAMP WHERE id = 'u1';
                            UPDATE contact_consent SET status = 'granted', phone = '+15557650002', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text';`);
                        }
                        return res;
                      },
                    };
                  },
                };
              }
              return stmt;
            },
            batch: (stmts) => db.batch(stmts),
          },
        };
      };

      // Branch 1: Bare "LATER" (exercises awaiting_time UPDATE guard!)
      const sw1 = makeSwitchAfterOpenDb();
      const spy1 = vi.fn(async () => ({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', spy1);
      const rLater = await postInbound({ DB: sw1.db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_stale_later_1', 'LATER', '+15557650001');
      expect(rLater.status).toBe(200);
      expect(sw1.didSwitch()).toBe(true);
      expect(db.sqlite.prepare(`SELECT status, scheduled_for FROM commitment_checkins WHERE id = 'ci_later_race'`).get()).toEqual({
        status: 'sent', scheduled_for: '2026-07-06T15:00:00.000Z',
      });
      expect(db.sqlite.prepare(`SELECT status, scheduled_for FROM commitment_checkins WHERE id = 'ci_u2'`).get()).toEqual({
        status: 'sent', scheduled_for: '2026-07-06T15:00:00.000Z',
      });
      expect(telnyxCalls(spy1)).toHaveLength(0);

      // Branch 2: Direct reschedule "tomorrow 9am" with NO open twin (exercises rependCheckin moved UPDATE guard!)
      db.sqlite.exec(`UPDATE users SET phone = '+15557650001', phone_verified_at = CURRENT_TIMESTAMP WHERE id = 'u1';
        UPDATE contact_consent SET status = 'granted', phone = '+15557650001', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text';`);
      const sw2 = makeSwitchAfterOpenDb();
      const spy2 = vi.fn(async () => ({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', spy2);
      const rRepend = await postInbound({ DB: sw2.db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_stale_later_2', 'tomorrow 9am', '+15557650001');
      expect(rRepend.status).toBe(200);
      expect(sw2.didSwitch()).toBe(true);
      expect(db.sqlite.prepare(`SELECT status, scheduled_for FROM commitment_checkins WHERE id = 'ci_later_race'`).get()).toEqual({
        status: 'sent', scheduled_for: '2026-07-06T15:00:00.000Z',
      });
      expect(telnyxCalls(spy2)).toHaveLength(0);

      // Branch 3: Open twin check-in seeded at twinISO ('2026-07-07T09:00:00.000Z') on cm1 — exercises rependCheckin's OPEN_TWIN_AT merge UPDATE guard (accountability.js:269) on BOTH 'sent' and 'awaiting_time'!
      db.sqlite.prepare(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status) VALUES ('ci_open_twin', 'cm1', 'u1', ?, 'text', 'pending')`).run(twinISO);
      for (const [idx, initialStatus] of [['3a', 'sent'], ['3b', 'awaiting_time']]) {
        db.sqlite.exec(`UPDATE users SET phone = '+15557650001', phone_verified_at = CURRENT_TIMESTAMP WHERE id = 'u1';
          UPDATE contact_consent SET status = 'granted', phone = '+15557650001', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text';
          UPDATE commitment_checkins SET status = '${initialStatus}', last_error = NULL, responded_at = NULL WHERE id = 'ci_later_race';`);
        const sw = makeSwitchAfterOpenDb();
        const spy = vi.fn(async () => ({ ok: true, status: 200 }));
        vi.stubGlobal('fetch', spy);
        const rMerge = await postInbound({ DB: sw.db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, `evt_stale_later_${idx}`, 'tomorrow 9am', '+15557650001');
        expect(rMerge.status).toBe(200);
        expect(sw.didSwitch()).toBe(true);
        expect(db.sqlite.prepare(`SELECT status, last_error, responded_at, scheduled_for FROM commitment_checkins WHERE id = 'ci_later_race'`).get()).toEqual({
          status: initialStatus, last_error: null, responded_at: null, scheduled_for: '2026-07-06T15:00:00.000Z',
        });
        expect(db.sqlite.prepare(`SELECT status, last_error, scheduled_for FROM commitment_checkins WHERE id = 'ci_open_twin'`).get()).toEqual({
          status: 'pending', last_error: null, scheduled_for: twinISO,
        });
        expect(telnyxCalls(spy)).toHaveLength(0);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('P1: sends Telnyx Idempotency-Key while keeping scheduled rows in status="sending" (delivered_at=NULL) until fetch succeeds so neither post-send D1 errors duplicate SMS nor pre-fetch failures drop one-shots', async () => {
    const seenIdemKeys = new Map();
    let transmittedSms = 0;
    const makeIdemSpy = (onTelnyx) => vi.fn(async (url, init = {}) => {
      if (!String(url).includes('telnyx.com')) return { ok: true, status: 200 };
      const hdrs = init.headers || {};
      const idemKey = hdrs['Idempotency-Key'] || hdrs['idempotency-key'] || '';
      expect(idemKey).toMatch(/^fb-(?:sched|esc)-[0-9a-f]{48}$/);
      const rawBody = String(init.body || '');
      if (onTelnyx) onTelnyx();
      if (seenIdemKeys.has(idemKey)) {
        if (seenIdemKeys.get(idemKey) !== rawBody) {
          return { ok: false, status: 422, text: async () => '{"errors":[{"code":"idempotency_key_payload_mismatch"}]}' };
        }
        return { ok: true, status: 200 };
      }
      seenIdemKeys.set(idemKey, rawBody);
      transmittedSms++;
      return { ok: true, status: 200 };
    });

    // (a) Telnyx fetch returns 200 OK and EVERY subsequent D1 write throws -> row stays 'sending' until lease expiry, then idempotent replay carries the EXACT SAME Idempotency-Key + body (transmittedSms === 1, 0 duplicate SMS!) and converges status='sent'!
    seedCm(db, { id: 'ci_sched_idem_ok', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });
    let telnyxAccepted = false;
    const failAfterTelnyxDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (telnyxAccepted && /^(?:UPDATE|INSERT|DELETE)\b/i.test(sql.trim())) {
          return {
            bind() {
              return {
                async run() { throw new Error('post_telnyx_d1_write_boom'); },
              };
            },
          };
        }
        return stmt;
      },
      async batch(stmts) {
        if (telnyxAccepted) throw new Error('post_telnyx_d1_batch_boom');
        return db.batch(stmts);
      },
    };

    const spy1 = makeIdemSpy(() => { telnyxAccepted = true; });
    vi.stubGlobal('fetch', spy1);
    await runDueCheckins({ DB: failAfterTelnyxDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spy1)).toHaveLength(1);
    expect(transmittedSms).toBe(1);

    // Advance clock past SEND_LEASE_MIN + 1 minute and run cron against healthy DB -> replays identical Idempotency-Key (transmittedSms STILL 1!) and marks status='sent', lease_until=null!
    const afterLeaseISO = new Date(Date.parse(DAYTIME) + (SEND_LEASE_MIN + 1) * 60 * 1000).toISOString();
    const spyAfter = makeIdemSpy();
    vi.stubGlobal('fetch', spyAfter);
    await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: afterLeaseISO });
    expect(transmittedSms).toBe(1);
    expect(db.sqlite.prepare(`SELECT status, lease_until FROM commitment_checkins WHERE id = 'ci_sched_idem_ok'`).get()).toEqual({
      status: 'sent', lease_until: null,
    });

    // Subsequent tick sends ZERO calls
    const spyDone = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyDone);
    await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: new Date(Date.parse(afterLeaseISO) + 60_000).toISOString() });
    expect(telnyxCalls(spyDone)).toHaveLength(0);

    // (b) If pre-Telnyx in-flight latch itself throws, abort BEFORE calling Telnyx (0 SMS sent, delivered_at remains NULL!)
    db.sqlite.exec(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
      VALUES ('ci_sched_prelatch_fail', 'cm1', 'u1', '2026-07-06T15:59:00.000Z', 'text', 'pending')`);
    const failPreLatchDb = {
      prepare(sql) {
        if (/SET last_error = \?[\s\S]*WHERE id = \? AND status = 'sending'/i.test(sql) || /SET status = 'sent'/.test(sql)) {
          return { bind() { return { async run() { throw new Error('pre_latch_d1_boom'); } }; } };
        }
        return db.prepare(sql);
      },
      batch: (stmts) => db.batch(stmts),
    };
    const spyAbort = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyAbort);
    await runDueCheckins({ DB: failPreLatchDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spyAbort)).toHaveLength(0);
    expect(db.sqlite.prepare(`SELECT status, delivered_at FROM commitment_checkins WHERE id = 'ci_sched_prelatch_fail'`).get().delivered_at).toBeNull();

    // (c) ONE-SHOT (recurrence='none') recovery when quiet hours start during preLatch AND both rollback D1 writes throw:
    // Row is NEVER marked 'sent' or stamped delivered_at before fetch; lease sweep recovers the one-shot and delivers it in daytime!
    db.sqlite.exec(`DELETE FROM sms_send_counters;
      DELETE FROM commitment_checkins;
      UPDATE commitments SET recurrence = 'none', status = 'active' WHERE id = 'cm1';
      UPDATE contact_consent SET quiet_start = 20, quiet_end = 8, timezone = 'UTC' WHERE user_id = 'u1' AND channel = 'text';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
        VALUES ('ci_oneshot_rollback_fail', 'cm1', 'u1', '2026-07-06T19:55:00.000Z', 'text', 'pending');`);
    const preQuietOneShot = '2026-07-06T19:59:58.000Z';
    let oneShotClockMs = Date.parse(preQuietOneShot);
    let oneShotRollbacks = 0;
    const failOneShotRollbackDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/UPDATE commitment_checkins[\s\S]*WHERE id = \? AND status = 'sending' AND lease_until = \? AND responded_at IS NULL[\s\S]*AND EXISTS/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async run() {
                  const res = await bound.run();
                  oneShotClockMs += 5000; // 19:59:58Z -> 20:00:03Z quiet hours!
                  return res;
                },
              };
            },
          };
        }
        if (/UPDATE commitment_checkins[\s\S]*SET status = 'pending'[\s\S]*next_attempt_at = \?/i.test(sql)) {
          return {
            bind() {
              return {
                async run() {
                  oneShotRollbacks++;
                  throw new Error('oneshot_rollback_boom');
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };
    const spyOneShotNight = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyOneShotNight);
    await runDueCheckins(
      { DB: failOneShotRollbackDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' },
      { now: preQuietOneShot, clockMs: () => oneShotClockMs },
    );
    expect(telnyxCalls(spyOneShotNight)).toHaveLength(0);
    expect(oneShotRollbacks).toBe(2);
    const unsentRow = db.sqlite.prepare(`SELECT status, delivered_at FROM commitment_checkins WHERE id = 'ci_oneshot_rollback_fail'`).get();
    expect(unsentRow.status).toBe('sending');
    expect(unsentRow.delivered_at).toBeNull();

    // Next morning at 09:00 UTC (past SEND_LEASE_MIN and in daytime) with healthy D1: lease sweep reclaims the one-shot and delivers it!
    const spyOneShotMorning = makeIdemSpy();
    vi.stubGlobal('fetch', spyOneShotMorning);
    const sMorning = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-07T09:00:00.000Z' });
    expect(telnyxCalls(spyOneShotMorning)).toHaveLength(1);
    expect(sMorning).toMatchObject({ reclaimed: 1, sent: 1 });
    expect(db.sqlite.prepare(`SELECT status, delivered_at, lease_until FROM commitment_checkins WHERE id = 'ci_oneshot_rollback_fail'`).get()).toEqual({
      status: 'sent', delivered_at: '2026-07-07T09:00:00.000Z', lease_until: null,
    });
  });

  it('P1: never sends scheduled or escalation SMS for a commitment released before claim, during reserveSmsSegments, or between post-meter SELECT and pre-fetch latch', async () => {
    const keys = await realPushKeys();
    db.sqlite.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ('ps_rel', 'u1', 'https://fcm.googleapis.com/fcm/send/sub_rel', ?, ?)`).run(keys.sub.p256dh, keys.sub.auth);

    const wrapCountMeter = (innerDb, counterRef) => ({
      prepare(sql) {
        const stmt = innerDb.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        if (stmts.some((st) => /sms_send_counters/i.test(String((st && st._sql) || '')))) {
          counterRef.calls++;
        }
        return innerDb.batch(stmts);
      },
    });

    // (a1) Pre-claim escalation release: release right AFTER runEscalations scan query -> claim EXISTS blocks BEFORE metering!
    seedCm(db, { id: 'ci_esc_rel_scan', ch: 'push', status: 'sent', start: '2026-07-06T15:00:00.000Z', sched: '2026-07-06T15:30:00.000Z', delivered: '2026-07-06T15:30:00.000Z' });
    const meterEscPreClaim = { calls: 0 };
    const releaseAfterEscScanDb = wrapCountMeter({
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/FROM commitment_checkins c[\s\S]*escalated_at IS NULL/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async all() {
                  const res = await bound.all();
                  db.sqlite.exec(`UPDATE commitments SET status = 'released' WHERE id = 'cm1'`);
                  return res;
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    }, meterEscPreClaim);
    const spyEsc1 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyEsc1);
    const sEsc1 = await runEscalations({ DB: releaseAfterEscScanDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(meterEscPreClaim.calls).toBe(0);
    expect(db.sqlite.prepare(`SELECT escalated_at FROM commitment_checkins WHERE id = 'ci_esc_rel_scan'`).get().escalated_at).toBeNull();
    expect(telnyxCalls(spyEsc1)).toHaveLength(0);
    expect(sEsc1.escalated).toBe(0);

    // (a2) Pre-claim scheduled release: release right AFTER runDueCheckins scan query -> claim EXISTS blocks BEFORE metering!
    db.sqlite.exec(`DELETE FROM commitment_checkins;
      UPDATE commitments SET status = 'active' WHERE id = 'cm1';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
        VALUES ('ci_due_rel_scan', 'cm1', 'u1', '2026-07-06T15:59:00.000Z', 'text', 'pending');`);
    const meterDuePreClaim = { calls: 0 };
    const releaseAfterDueScanDb = wrapCountMeter({
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/FROM commitment_checkins c[\s\S]*WHERE c\.status = 'pending'/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async all() {
                  const res = await bound.all();
                  db.sqlite.exec(`UPDATE commitments SET status = 'released' WHERE id = 'cm1'`);
                  return res;
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    }, meterDuePreClaim);
    const spyDue1 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyDue1);
    const sDue1 = await runDueCheckins({ DB: releaseAfterDueScanDb, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(meterDuePreClaim.calls).toBe(0);
    expect(db.sqlite.prepare(`SELECT status, lease_until FROM commitment_checkins WHERE id = 'ci_due_rel_scan'`).get()).toEqual({
      status: 'pending', lease_until: null,
    });
    expect(telnyxCalls(spyDue1)).toHaveLength(0);
    expect(sDue1.sent).toBe(0);

    // (b1) During-metering escalation release -> post-meter SELECT blocks with 0 escalation SMS
    db.sqlite.exec(`DELETE FROM commitment_checkins;
      UPDATE commitments SET status = 'active' WHERE id = 'cm1';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
        VALUES ('ci_esc_rel_meter', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z');`);
    let meterCallsDuring = 0;
    const releaseDuringMeterDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /sms_send_counters/i.test(String((st && st._sql) || '')))) {
          meterCallsDuring++;
          db.sqlite.exec(`UPDATE commitments SET status = 'released' WHERE id = 'cm1'`);
        }
        return res;
      },
    };
    const spyEsc2 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyEsc2);
    const sEsc2 = await runEscalations({ DB: releaseDuringMeterDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(meterCallsDuring).toBe(1);
    expect(telnyxCalls(spyEsc2)).toHaveLength(0);
    expect(sEsc2.escalated).toBe(0);

    // (b2) During-metering scheduled release -> post-meter SELECT blocks with 0 scheduled SMS AND 0 fallback Push!
    db.sqlite.exec(`DELETE FROM commitment_checkins;
      UPDATE commitments SET status = 'active' WHERE id = 'cm1';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
        VALUES ('ci_due_rel_meter', 'cm1', 'u1', '2026-07-06T15:59:00.000Z', 'text', 'pending');`);
    const spyDue2 = vi.fn(async () => ({ ok: true, status: 201 }));
    vi.stubGlobal('fetch', spyDue2);
    const sDue2 = await runDueCheckins({ DB: releaseDuringMeterDb, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(meterCallsDuring).toBe(2);
    expect(telnyxCalls(spyDue2)).toHaveLength(0);
    expect(spyDue2).not.toHaveBeenCalled();
    expect(sDue2.sent).toBe(0);

    // (c) Between post-meter SELECT and pre-fetch latch UPDATE: inject commitment release right after LEFT JOIN contact_consent SELECT on BOTH scheduled and escalation!
    const makeReleaseAfterPostMeterSelectDb = () => {
      let released = false;
      return {
        didRelease: () => released,
        db: {
          prepare(sql) {
            const stmt = db.prepare(sql);
            if (/LEFT JOIN contact_consent/i.test(sql)) {
              return {
                bind(...args) {
                  const bound = stmt.bind(...args);
                  return {
                    ...bound,
                    async first() {
                      const res = await bound.first();
                      if (!released) {
                        released = true;
                        db.sqlite.exec(`UPDATE commitments SET status = 'released' WHERE id = 'cm1'`);
                      }
                      return res;
                    },
                  };
                },
              };
            }
            return stmt;
          },
          batch: (stmts) => db.batch(stmts),
        },
      };
    };

    db.sqlite.exec(`DELETE FROM commitment_checkins;
      UPDATE commitments SET status = 'active' WHERE id = 'cm1';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
        VALUES ('ci_due_rel_postselect', 'cm1', 'u1', '2026-07-06T15:59:00.000Z', 'text', 'pending');`);
    const relDueLatch = makeReleaseAfterPostMeterSelectDb();
    const spyDue3 = vi.fn(async () => ({ ok: true, status: 201 }));
    vi.stubGlobal('fetch', spyDue3);
    const sDue3 = await runDueCheckins({ DB: relDueLatch.db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(relDueLatch.didRelease()).toBe(true);
    expect(telnyxCalls(spyDue3)).toHaveLength(0);
    expect(spyDue3).not.toHaveBeenCalled();
    expect(sDue3.sent).toBe(0);

    db.sqlite.exec(`DELETE FROM commitment_checkins;
      UPDATE commitments SET status = 'active' WHERE id = 'cm1';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
        VALUES ('ci_esc_rel_postselect', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z');`);
    const relEscLatch = makeReleaseAfterPostMeterSelectDb();
    const spyEsc3 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyEsc3);
    const sEsc3 = await runEscalations({ DB: relEscLatch.db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(relEscLatch.didRelease()).toBe(true);
    expect(telnyxCalls(spyEsc3)).toHaveLength(0);
    expect(sEsc3.escalated).toBe(0);
  });

  it('P1: folds verified phone, granted consent, and pinned quiet hours into pre-fetch latch AND synchronously re-checks clock after latch await', async () => {
    // (a) STOP commits AFTER post-meter SELECT while pre-fetch latch awaits D1 -> 0 Telnyx calls on BOTH scheduled check-in and escalation!
    const makeMutateAfterPostMeterSelectDb = (mutateFn) => {
      let fired = false;
      return {
        didFire: () => fired,
        db: {
          prepare(sql) {
            const stmt = db.prepare(sql);
            if (/LEFT JOIN contact_consent/i.test(sql)) {
              return {
                bind(...args) {
                  const bound = stmt.bind(...args);
                  return {
                    ...bound,
                    async first() {
                      const res = await bound.first();
                      if (!fired) {
                        fired = true;
                        mutateFn();
                      }
                      return res;
                    },
                  };
                },
              };
            }
            return stmt;
          },
          batch: (stmts) => db.batch(stmts),
        },
      };
    };

    seedCm(db, { id: 'ci_stop_before_latch', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });
    const stopSched = makeMutateAfterPostMeterSelectDb(() => {
      db.sqlite.exec(`UPDATE contact_consent SET status = 'revoked', revoke_source = 'sms', revoked_at = CURRENT_TIMESTAMP WHERE user_id = 'u1' AND channel = 'text'`);
    });
    const spyStopSched = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyStopSched);
    const sStopSched = await runDueCheckins({ DB: stopSched.db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(stopSched.didFire()).toBe(true);
    expect(telnyxCalls(spyStopSched)).toHaveLength(0);
    expect(sStopSched.sent).toBe(0);

    db.sqlite.exec(`DELETE FROM commitment_checkins;
      UPDATE contact_consent SET status = 'granted', phone = '+15557650001', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
        VALUES ('ci_esc_stop_before_latch', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z');`);
    const stopEsc = makeMutateAfterPostMeterSelectDb(() => {
      db.sqlite.exec(`UPDATE contact_consent SET status = 'revoked', revoke_source = 'sms', revoked_at = CURRENT_TIMESTAMP WHERE user_id = 'u1' AND channel = 'text'`);
    });
    const spyStopEsc = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyStopEsc);
    const sStopEsc = await runEscalations({ DB: stopEsc.db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(stopEsc.didFire()).toBe(true);
    expect(telnyxCalls(spyStopEsc)).toHaveLength(0);
    expect(sStopEsc.escalated).toBe(0);

    // (b) Quiet hours mutated AFTER post-meter SELECT before pre-fetch latch -> pinned quiet_start/quiet_end EXISTS rejects and defers with 0 Telnyx calls!
    db.sqlite.exec(`DELETE FROM commitment_checkins;
      UPDATE contact_consent SET status = 'granted', phone = '+15557650001', quiet_start = NULL, quiet_end = NULL, timezone = 'UTC', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
        VALUES ('ci_quiet_mut_before_latch', 'cm1', 'u1', '2026-07-06T15:59:00.000Z', 'text', 'pending');`);
    const quietMut = makeMutateAfterPostMeterSelectDb(() => {
      db.sqlite.exec(`UPDATE contact_consent SET quiet_start = 15, quiet_end = 20, timezone = 'UTC' WHERE user_id = 'u1' AND channel = 'text'`);
    });
    const spyQuietMut = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyQuietMut);
    const sQuietMut = await runDueCheckins({ DB: quietMut.db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(quietMut.didFire()).toBe(true);
    expect(telnyxCalls(spyQuietMut)).toHaveLength(0);
    expect(sQuietMut).toMatchObject({ sent: 0, deferred: 1 });

    // (b2) ONLY contact_consent.timezone mutates (quiet_start & quiet_end remain identical NULL) AFTER post-meter SELECT before pre-fetch latch -> isolates COALESCE(TRIM(c.timezone), '') = ? in pre-fetch latch!
    db.sqlite.exec(`DELETE FROM sms_send_counters;
      DELETE FROM commitment_checkins;
      UPDATE contact_consent SET status = 'granted', phone = '+15557650001', quiet_start = NULL, quiet_end = NULL, timezone = 'UTC', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
        VALUES ('ci_tz_only_mut_before_latch', 'cm1', 'u1', '2026-07-06T15:59:00.000Z', 'text', 'pending');`);
    const tzOnlyMutSched = makeMutateAfterPostMeterSelectDb(() => {
      db.sqlite.exec(`UPDATE contact_consent SET timezone = 'Asia/Tokyo' WHERE user_id = 'u1' AND channel = 'text'`);
    });
    const spyTzOnlySched = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyTzOnlySched);
    const sTzOnlySched = await runDueCheckins({ DB: tzOnlyMutSched.db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(tzOnlyMutSched.didFire()).toBe(true);
    expect(telnyxCalls(spyTzOnlySched)).toHaveLength(0);
    expect(sTzOnlySched).toMatchObject({ sent: 0, deferred: 1 });

    db.sqlite.exec(`DELETE FROM commitment_checkins;
      UPDATE contact_consent SET status = 'granted', phone = '+15557650001', quiet_start = NULL, quiet_end = NULL, timezone = 'UTC', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
        VALUES ('ci_esc_tz_only_mut_before_latch', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z');`);
    const tzOnlyMutEsc = makeMutateAfterPostMeterSelectDb(() => {
      db.sqlite.exec(`UPDATE contact_consent SET timezone = 'Asia/Tokyo' WHERE user_id = 'u1' AND channel = 'text'`);
    });
    const spyTzOnlyEsc = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyTzOnlyEsc);
    const sTzOnlyEsc = await runEscalations({ DB: tzOnlyMutEsc.db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(tzOnlyMutEsc.didFire()).toBe(true);
    expect(telnyxCalls(spyTzOnlyEsc)).toHaveLength(0);
    expect(sTzOnlyEsc).toMatchObject({ escalated: 0, deferred: 1 });

    // (c) Wall clock crosses 21:00 night boundary (and quiet_start) DURING the pre-fetch latch UPDATE await -> synchronous post-latch clock check defers with 0 Telnyx calls!
    const preNightNow = '2026-07-06T20:59:58.000Z';
    db.sqlite.exec(`DELETE FROM commitment_checkins;
      UPDATE contact_consent SET status = 'granted', phone = '+15557650001', quiet_start = NULL, quiet_end = NULL, timezone = 'UTC' WHERE user_id = 'u1' AND channel = 'text';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
        VALUES ('ci_clock_cross_during_latch', 'cm1', 'u1', '2026-07-06T20:55:00.000Z', 'text', 'pending');`);
    let clockSchedMs = Date.parse(preNightNow);
    let advancedDuringSchedLatch = false;
    const clockCrossSchedDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/UPDATE commitment_checkins[\s\S]*WHERE id = \? AND status = 'sending' AND lease_until = \? AND responded_at IS NULL[\s\S]*AND EXISTS/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async run() {
                  const res = await bound.run();
                  clockSchedMs += 5000; // 20:59:58Z -> 21:00:03Z while pre-fetch latch awaited D1!
                  advancedDuringSchedLatch = true;
                  return res;
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };
    const spyClockSched = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyClockSched);
    const sClockSched = await runDueCheckins(
      { DB: clockCrossSchedDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' },
      { now: preNightNow, clockMs: () => clockSchedMs },
    );
    expect(advancedDuringSchedLatch).toBe(true);
    expect(telnyxCalls(spyClockSched)).toHaveLength(0);
    expect(sClockSched).toMatchObject({ sent: 0, deferred: 1 });
    expect(db.sqlite.prepare(`SELECT status, delivered_at, attempts, lease_until, next_attempt_at FROM commitment_checkins WHERE id = 'ci_clock_cross_during_latch'`).get()).toEqual({
      status: 'pending', delivered_at: null, attempts: 0, lease_until: null, next_attempt_at: '2026-07-07T08:00:00.000Z',
    });

    // Same clock-crossing during pre-fetch latch await on runEscalations (crosses quiet_start = 20:00Z while escalation pre-fetch latch awaits D1)
    const preQuietEscNow = '2026-07-06T19:59:58.000Z';
    db.sqlite.exec(`DELETE FROM commitment_checkins;
      UPDATE contact_consent SET quiet_start = 20, quiet_end = 8, timezone = 'UTC' WHERE user_id = 'u1' AND channel = 'text';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
        VALUES ('ci_esc_clock_cross_latch', 'cm1', 'u1', '2026-07-06T19:30:00.000Z', 'push', 'sent', '2026-07-06T19:30:00.000Z');`);
    let clockEscMs = Date.parse(preQuietEscNow);
    let advancedDuringEscLatch = false;
    const clockCrossEscDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/UPDATE commitment_checkins[\s\S]*WHERE id = \? AND delivered_at IS \? AND status = 'sent' AND responded_at IS NULL[\s\S]*escalation_retry_after = \?[\s\S]*AND EXISTS/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async run() {
                  const res = await bound.run();
                  clockEscMs += 5000; // 19:59:58Z -> 20:00:03Z quiet hours while escalation pre-fetch latch awaited D1!
                  advancedDuringEscLatch = true;
                  return res;
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };
    const spyClockEsc = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyClockEsc);
    const sClockEsc = await runEscalations(
      { DB: clockCrossEscDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' },
      { now: preQuietEscNow, clockMs: () => clockEscMs },
    );
    expect(advancedDuringEscLatch).toBe(true);
    expect(telnyxCalls(spyClockEsc)).toHaveLength(0);
    expect(sClockEsc).toMatchObject({ escalated: 0, deferred: 1 });
    expect(db.sqlite.prepare(`SELECT escalated_at, escalation_retry_after FROM commitment_checkins WHERE id = 'ci_esc_clock_cross_latch'`).get()).toEqual({
      escalated_at: null, escalation_retry_after: '2026-07-07T08:00:00.000Z',
    });
  });

  it('P1: answering a recurring check-in occurrence during metering or before pre-fetch latch cancels escalation and scheduled send even though parent commitment stays active', async () => {
    db.sqlite.exec(`INSERT INTO commitments (id, user_id, title, start_at, channel, recurrence, local_time, timezone, status)
      VALUES ('cm_rec', 'u1', 'daily stretch', '2026-07-06T15:00:00.000Z', 'push', 'daily', '15:00', 'UTC', 'active')`);

    // (a) Recurring escalation answered during reserveSmsSegments (parent commitments.status remains 'active') -> 0 Telnyx calls!
    db.sqlite.exec(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
      VALUES ('ci_rec_esc_meter', 'cm_rec', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z')`);
    const answerDuringMeterDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /sms_send_counters/i.test(String((st && st._sql) || '')))) {
          // Occurrence answered while parent commitment cm_rec stays 'active'!
          db.sqlite.exec(`UPDATE commitment_checkins SET status = 'kept', responded_at = CURRENT_TIMESTAMP WHERE id = 'ci_rec_esc_meter'`);
        }
        return res;
      },
    };
    const spyRec1 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyRec1);
    const sRec1 = await runEscalations({ DB: answerDuringMeterDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(db.sqlite.prepare(`SELECT status FROM commitments WHERE id = 'cm_rec'`).get().status).toBe('active');
    expect(telnyxCalls(spyRec1)).toHaveLength(0);
    expect(sRec1.escalated).toBe(0);

    // (b) Recurring escalation answered AFTER post-meter SELECT and BEFORE pre-fetch latch UPDATE -> 0 Telnyx calls!
    db.sqlite.exec(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
      VALUES ('ci_rec_esc_latch', 'cm_rec', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z')`);
    let answeredBeforeLatch = false;
    const answerBeforeLatchDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/LEFT JOIN contact_consent/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async first() {
                  const res = await bound.first();
                  if (!answeredBeforeLatch) {
                    answeredBeforeLatch = true;
                    db.sqlite.exec(`UPDATE commitment_checkins SET status = 'kept', responded_at = CURRENT_TIMESTAMP WHERE id = 'ci_rec_esc_latch'`);
                  }
                  return res;
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };
    const spyRec2 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyRec2);
    const sRec2 = await runEscalations({ DB: answerBeforeLatchDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(answeredBeforeLatch).toBe(true);
    expect(db.sqlite.prepare(`SELECT status FROM commitments WHERE id = 'cm_rec'`).get().status).toBe('active');
    expect(telnyxCalls(spyRec2)).toHaveLength(0);
    expect(sRec2.escalated).toBe(0);

    // (c) Recurring scheduled text check-in answered during reserveSmsSegments -> 0 Telnyx calls and occurrence stays 'kept'!
    db.sqlite.exec(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
      VALUES ('ci_rec_due_meter', 'cm_rec', 'u1', '2026-07-06T15:59:00.000Z', 'text', 'pending')`);
    const answerDueMeterDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /sms_send_counters/i.test(String((st && st._sql) || '')))) {
          db.sqlite.exec(`UPDATE commitment_checkins SET status = 'kept', responded_at = CURRENT_TIMESTAMP, lease_until = NULL WHERE id = 'ci_rec_due_meter'`);
        }
        return res;
      },
    };
    const spyRec3 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyRec3);
    const sRec3 = await runDueCheckins({ DB: answerDueMeterDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spyRec3)).toHaveLength(0);
    expect(sRec3.sent).toBe(0);
    expect(db.sqlite.prepare(`SELECT status FROM commitment_checkins WHERE id = 'ci_rec_due_meter'`).get().status).toBe('kept');
  });

  it('P1: enforces escalation ceiling != "none" across claim, post-meter SELECT, and atomic pre-fetch escalation latch', async () => {
    seedCm(db, { id: 'ci_ceil_preclaim', ch: 'push', status: 'sent', start: '2026-07-06T15:00:00.000Z', sched: '2026-07-06T15:30:00.000Z', delivered: '2026-07-06T15:30:00.000Z' });

    // (a) Ceiling flipped to 'none' right after runEscalations scan query (before claim UPDATE) -> claim blocks BEFORE metering!
    let meterPreClaim = 0;
    const ceilPreClaimDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        if (/FROM commitment_checkins c[\s\S]*escalated_at IS NULL/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async all() {
                  const res = await bound.all();
                  db.sqlite.exec(`INSERT INTO escalation_prefs (user_id, ceiling) VALUES ('u1', 'none')
                    ON CONFLICT(user_id) DO UPDATE SET ceiling = 'none'`);
                  return res;
                },
              };
            },
          };
        }
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        if (stmts.some((st) => /sms_send_counters/i.test(String((st && st._sql) || '')))) meterPreClaim++;
        return db.batch(stmts);
      },
    };
    const spyCeil1 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyCeil1);
    const sCeil1 = await runEscalations({ DB: ceilPreClaimDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(meterPreClaim).toBe(0);
    expect(db.sqlite.prepare(`SELECT escalated_at FROM commitment_checkins WHERE id = 'ci_ceil_preclaim'`).get().escalated_at).toBeNull();
    expect(telnyxCalls(spyCeil1)).toHaveLength(0);
    expect(sCeil1.escalated).toBe(0);

    // (b) Ceiling flipped to 'none' during reserveSmsSegments -> post-meter SELECT blocks with 0 Telnyx calls!
    db.sqlite.exec(`DELETE FROM commitment_checkins;
      UPDATE escalation_prefs SET ceiling = 'text' WHERE user_id = 'u1';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
        VALUES ('ci_ceil_meter', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z');`);
    let meterDuring = 0;
    const ceilDuringMeterDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /sms_send_counters/i.test(String((st && st._sql) || '')))) {
          meterDuring++;
          db.sqlite.exec(`UPDATE escalation_prefs SET ceiling = 'none' WHERE user_id = 'u1'`);
        }
        return res;
      },
    };
    const spyCeil2 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyCeil2);
    const sCeil2 = await runEscalations({ DB: ceilDuringMeterDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(meterDuring).toBe(1);
    expect(telnyxCalls(spyCeil2)).toHaveLength(0);
    expect(sCeil2.escalated).toBe(0);

    // (c) Ceiling flipped to 'none' AFTER post-meter SELECT and BEFORE pre-fetch escalation latch UPDATE -> pre-fetch latch blocks with 0 Telnyx calls!
    db.sqlite.exec(`DELETE FROM commitment_checkins;
      UPDATE escalation_prefs SET ceiling = 'text' WHERE user_id = 'u1';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
        VALUES ('ci_ceil_postselect', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z');`);
    let ceilFlippedBeforeLatch = false;
    const ceilBeforeLatchDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/LEFT JOIN contact_consent/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async first() {
                  const res = await bound.first();
                  if (!ceilFlippedBeforeLatch) {
                    ceilFlippedBeforeLatch = true;
                    db.sqlite.exec(`UPDATE escalation_prefs SET ceiling = 'none' WHERE user_id = 'u1'`);
                  }
                  return res;
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };
    const spyCeil3 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyCeil3);
    const sCeil3 = await runEscalations({ DB: ceilBeforeLatchDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(ceilFlippedBeforeLatch).toBe(true);
    expect(telnyxCalls(spyCeil3)).toHaveLength(0);
    expect(sCeil3.escalated).toBe(0);
  });

  it('P1: recovers active recurring commitment series (even with an older awaiting_time occurrence) and isolates the 1x post-latch rollback retry', async () => {
    db.sqlite.exec(`INSERT INTO commitments (id, user_id, title, start_at, channel, recurrence, local_time, timezone, status)
      VALUES ('cm_rec_heal', 'u1', 'evening journal', '2026-07-05T19:55:00.000Z', 'text', 'daily', '19:55', 'UTC', 'active');
      UPDATE contact_consent SET quiet_start = 20, quiet_end = 8, timezone = 'UTC' WHERE user_id = 'u1' AND channel = 'text';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
        VALUES ('ci_rec_retry_once', 'cm_rec_heal', 'u1', '2026-07-06T19:55:00.000Z', 'text', 'pending');`);

    // (a) Isolate 1x post-latch rollback retry: fail ONLY the 1st rollback UPDATE attempt and let the 2nd succeed on the SAME tick!
    const preQuietTick = '2026-07-06T19:59:58.000Z';
    let clockRetryMs = Date.parse(preQuietTick);
    let firstRetryAttempts = 0;
    const failFirstRollbackOnlyDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/UPDATE commitment_checkins[\s\S]*WHERE id = \? AND status = 'sending' AND lease_until = \? AND responded_at IS NULL[\s\S]*AND EXISTS/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async run() {
                  const res = await bound.run();
                  clockRetryMs += 5000; // 19:59:58Z -> 20:00:03Z quiet hours!
                  return res;
                },
              };
            },
          };
        }
        if (/UPDATE commitment_checkins[\s\S]*SET status = 'pending'[\s\S]*next_attempt_at = \?/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async run() {
                  firstRetryAttempts++;
                  if (firstRetryAttempts === 1) throw new Error('transient_first_rollback_boom');
                  return bound.run();
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };

    const spyRetry = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyRetry);
    const sRetry = await runDueCheckins(
      { DB: failFirstRollbackOnlyDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' },
      { now: preQuietTick, clockMs: () => clockRetryMs },
    );
    expect(firstRetryAttempts).toBe(2);
    expect(telnyxCalls(spyRetry)).toHaveLength(0);
    expect(sRetry).toMatchObject({ sent: 0, deferred: 1 });
    expect(db.sqlite.prepare(`SELECT status, delivered_at, attempts, next_attempt_at FROM commitment_checkins WHERE id = 'ci_rec_retry_once'`).get()).toEqual({
      status: 'pending', delivered_at: null, attempts: 0, next_attempt_at: '2026-07-07T08:00:00.000Z',
    });

    // (b) Both rollback attempts throw on a recurring occurrence: because preLatch no longer pre-marks
    // status='sent', the current occurrence stays in status='sending' (delivered_at=NULL) and is reclaimed
    // and held once its 5-min lease expires (zero dropped occurrences!).
    db.sqlite.exec(`DELETE FROM sms_send_counters;
      DELETE FROM commitment_checkins WHERE commitment_id = 'cm_rec_heal';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
        VALUES ('ci_older_awaiting', 'cm_rec_heal', 'u1', '2026-07-05T19:55:00.000Z', 'text', 'awaiting_time', '2026-07-05T19:55:00.000Z');
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
        VALUES ('ci_rec_rollback_fail', 'cm_rec_heal', 'u1', '2026-07-06T19:55:00.000Z', 'text', 'pending');`);

    let clockMsVal = Date.parse(preQuietTick);
    let rollbackFailedCount = 0;
    const failRollbackDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/UPDATE commitment_checkins[\s\S]*WHERE id = \? AND status = 'sending' AND lease_until = \? AND responded_at IS NULL[\s\S]*AND EXISTS/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async run() {
                  const res = await bound.run();
                  clockMsVal += 5000; // 19:59:58Z -> 20:00:03Z quiet hours!
                  return res;
                },
              };
            },
          };
        }
        if (/UPDATE commitment_checkins[\s\S]*SET status = 'pending'[\s\S]*next_attempt_at = \?/i.test(sql)) {
          return {
            bind() {
              return {
                async run() {
                  rollbackFailedCount++;
                  throw new Error('rollback_d1_write_boom');
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };

    const spyTick1 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyTick1);
    await runDueCheckins(
      { DB: failRollbackDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' },
      { now: preQuietTick, clockMs: () => clockMsVal },
    );
    expect(rollbackFailedCount).toBe(2);
    expect(telnyxCalls(spyTick1)).toHaveLength(0);
    expect(db.sqlite.prepare(`SELECT status, delivered_at FROM commitment_checkins WHERE id = 'ci_rec_rollback_fail'`).get()).toEqual({
      status: 'sending', delivered_at: null,
    });

    // After SEND_LEASE_MIN expires (20:20:00Z, inside quiet hours), sweep reclaims & holds ci_rec_rollback_fail itself!
    const spyReclaim = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyReclaim);
    const sReclaim = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-06T20:20:00.000Z' });
    expect(telnyxCalls(spyReclaim)).toHaveLength(0);
    expect(sReclaim).toMatchObject({ reclaimed: 1, deferred: 1 });
    expect(db.sqlite.prepare(`SELECT status, next_attempt_at FROM commitment_checkins WHERE id = 'ci_rec_rollback_fail'`).get()).toEqual({
      status: 'pending', next_attempt_at: '2026-07-07T08:00:00.000Z',
    });

    // (c) And if a recurring occurrence finished ('sent') while materialization D1 write threw, leaving NO open
    // pending/sending row alongside an OLDER 'awaiting_time' row ('2026-07-05T19:55:00.000Z'), the next healthy tick
    // MUST NOT let the older 'awaiting_time' row suppress orphan recovery!
    db.sqlite.prepare(`UPDATE commitment_checkins SET status = 'sent', delivered_at = '2026-07-06T19:55:05.000Z', next_attempt_at = NULL WHERE id = 'ci_rec_rollback_fail'`).run();
    const spyTick2 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyTick2);
    const sHeal = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-06T20:21:00.000Z' });
    expect(telnyxCalls(spyTick2)).toHaveLength(0);
    expect(sHeal.materialized).toBe(1);
    expect(db.sqlite.prepare(`SELECT status FROM commitment_checkins WHERE id = 'ci_older_awaiting'`).get().status).toBe('awaiting_time');
    const openRows = db.sqlite.prepare(`SELECT status, scheduled_for FROM commitment_checkins WHERE commitment_id = 'cm_rec_heal' AND status = 'pending'`).all();
    expect(openRows).toEqual([{ status: 'pending', scheduled_for: '2026-07-07T19:55:00.000Z' }]);
  });

  it('P1: rejects invalid IANA timezones on POST /api/consent (400) and fails closed (0 Telnyx calls) on stored invalid consent or commitment timezone', async () => {
    const handlers = {};
    const router = { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } };
    registerConsentRoutes(router, {
      getAuthToken: () => 'tok',
      verifyToken: async () => ({ sub: 'u1' }),
      jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
      generateUUID: () => crypto.randomUUID(),
    });

    // (a) POST /api/consent rejects invalid IANA timezone with 400 and does NOT overwrite contact_consent.timezone
    const badRes = await handlers['POST /api/consent'](new Request('https://focusbro.net/api/consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'text', phone: '+15557650001', agree: true, quiet_start: 22, quiet_end: 8, timezone: 'Invalid/Zone' }),
    }), { DB: db, JWT_SECRET: 's'.repeat(40) });
    expect(badRes.status).toBe(400);
    expect(db.sqlite.prepare(`SELECT timezone FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().timezone).toBe('UTC');

    // (b) Pre-existing stored invalid timezone on contact_consent with 22:00-08:00 quiet hours at 16:00 UTC (01:00 Tokyo!) -> fails closed across evaluateContactGate, runDueCheckins, and runEscalations (0 Telnyx calls!)
    seedCm(db, { id: 'ci_bad_tz_due', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });
    db.sqlite.exec(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
      VALUES ('ci_bad_tz_esc', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z');
      UPDATE contact_consent SET quiet_start = 22, quiet_end = 8, timezone = 'Invalid/Zone' WHERE user_id = 'u1' AND channel = 'text';`);

    const gateOut = await evaluateContactGate({ DB: db }, { userId: 'u1', channel: 'text', nowISO: DAYTIME });
    expect(gateOut.skip).toBe('invalid_timezone');

    const spyBadConsentTz = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyBadConsentTz);
    const sBadDue = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    const sBadEsc = await runEscalations({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spyBadConsentTz)).toHaveLength(0);
    expect(sBadDue.sent).toBe(0);
    expect(sBadEsc.escalated).toBe(0);

    // (c) Pre-existing stored invalid timezone on commitments row -> fails closed on BOTH runDueCheckins and runEscalations (0 Telnyx calls!)
    db.sqlite.exec(`DELETE FROM commitment_checkins;
      UPDATE contact_consent SET quiet_start = 22, quiet_end = 8, timezone = 'UTC' WHERE user_id = 'u1' AND channel = 'text';
      UPDATE commitments SET timezone = 'Mars/Phobos' WHERE id = 'cm1';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
        VALUES ('ci_bad_cm_tz_due', 'cm1', 'u1', '2026-07-06T15:59:00.000Z', 'text', 'pending');
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
        VALUES ('ci_bad_cm_tz_esc', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z');`);
    const spyBadCmTz = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyBadCmTz);
    const sBadCmDue = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    const sBadCmEsc = await runEscalations({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spyBadCmTz)).toHaveLength(0);
    expect(sBadCmDue.sent).toBe(0);
    expect(sBadCmEsc.escalated).toBe(0);
  });

  it('P1: enforces active pro_purchases entitlement across scheduled and escalation post-meter SELECT and pre-fetch latches when Pro is refunded mid-tick', async () => {
    const keys = await realPushKeys();
    db.sqlite.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ('ps_pro_ref', 'u1', 'https://fcm.googleapis.com/fcm/send/sub_pro_ref', ?, ?)`).run(keys.sub.p256dh, keys.sub.auth);
    seedCm(db, { id: 'ci_pro_sched_meter', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });

    // (a1) Scheduled check-in: Pro purchase refunded during reserveSmsSegments -> 0 Telnyx SMS calls, falls back to Free Web Push!
    let schedMeterCalls = 0;
    const refundDuringMeterDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /sms_send_counters/i.test(String((st && st._sql) || '')))) {
          schedMeterCalls++;
          db.sqlite.exec(`UPDATE pro_purchases SET refunded_at = CURRENT_TIMESTAMP WHERE user_id = 'u1'`);
        }
        return res;
      },
    };
    const spySched1 = vi.fn(async () => ({ ok: true, status: 201 }));
    vi.stubGlobal('fetch', spySched1);
    const sSched1 = await runDueCheckins({ DB: refundDuringMeterDb, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(schedMeterCalls).toBe(1);
    expect(telnyxCalls(spySched1)).toHaveLength(0);
    expect(spySched1.mock.calls.filter(([u]) => String(u).includes('fcm.googleapis.com'))).toHaveLength(1);
    expect(sSched1.sent).toBe(1);

    // (a2) Scheduled check-in: Pro purchase refunded AFTER post-meter SELECT and BEFORE scheduled pre-fetch latch UPDATE -> 0 Telnyx SMS calls, falls back to Free Web Push!
    db.sqlite.exec(`DELETE FROM sms_send_counters;
      DELETE FROM commitment_checkins;
      UPDATE pro_purchases SET refunded_at = NULL WHERE user_id = 'u1';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
        VALUES ('ci_pro_sched_latch', 'cm1', 'u1', '2026-07-06T15:59:00.000Z', 'text', 'pending');`);
    let schedRefundedBeforeLatch = false;
    const refundBeforeLatchDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/LEFT JOIN contact_consent/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async first() {
                  const res = await bound.first();
                  if (!schedRefundedBeforeLatch) {
                    schedRefundedBeforeLatch = true;
                    db.sqlite.exec(`UPDATE pro_purchases SET refunded_at = CURRENT_TIMESTAMP WHERE user_id = 'u1'`);
                  }
                  return res;
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };
    const spySched2 = vi.fn(async () => ({ ok: true, status: 201 }));
    vi.stubGlobal('fetch', spySched2);
    const sSched2 = await runDueCheckins({ DB: refundBeforeLatchDb, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(schedRefundedBeforeLatch).toBe(true);
    expect(telnyxCalls(spySched2)).toHaveLength(0);
    expect(spySched2.mock.calls.filter(([u]) => String(u).includes('fcm.googleapis.com'))).toHaveLength(1);
    expect(sSched2.sent).toBe(1);

    // (b1) Escalation: Pro purchase refunded right after runEscalations scan query (before claim UPDATE) -> claim EXISTS blocks BEFORE metering!
    db.sqlite.exec(`DELETE FROM sms_send_counters;
      DELETE FROM commitment_checkins;
      UPDATE pro_purchases SET refunded_at = NULL WHERE user_id = 'u1';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
        VALUES ('ci_pro_esc_claim', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z');`);
    let escClaimMeter = 0;
    const refundEscPreClaimDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        if (/FROM commitment_checkins c[\s\S]*escalated_at IS NULL/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async all() {
                  const res = await bound.all();
                  db.sqlite.exec(`UPDATE pro_purchases SET refunded_at = CURRENT_TIMESTAMP WHERE user_id = 'u1'`);
                  return res;
                },
              };
            },
          };
        }
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        if (stmts.some((st) => /sms_send_counters/i.test(String((st && st._sql) || '')))) escClaimMeter++;
        return db.batch(stmts);
      },
    };
    const spyEsc1 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyEsc1);
    const sEsc1 = await runEscalations({ DB: refundEscPreClaimDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(escClaimMeter).toBe(0);
    expect(db.sqlite.prepare(`SELECT escalated_at FROM commitment_checkins WHERE id = 'ci_pro_esc_claim'`).get().escalated_at).toBeNull();
    expect(telnyxCalls(spyEsc1)).toHaveLength(0);
    expect(sEsc1.escalated).toBe(0);

    // (b2) Escalation: Pro purchase refunded during reserveSmsSegments -> post-meter SELECT blocks BEFORE pre-fetch latch UPDATE (escPreLatchCalls === 0) with 0 Telnyx calls!
    db.sqlite.exec(`DELETE FROM commitment_checkins;
      UPDATE pro_purchases SET refunded_at = NULL WHERE user_id = 'u1';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
        VALUES ('ci_pro_esc_meter', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z');`);
    let escPreLatchCalls = 0;
    const refundEscDuringMeterCountLatchDb = {
      prepare(sql) {
        if (/UPDATE commitment_checkins[\s\S]*WHERE id = \? AND delivered_at IS \? AND status = 'sent' AND responded_at IS NULL[\s\S]*escalation_retry_after = \?/i.test(sql)) {
          escPreLatchCalls++;
        }
        return refundDuringMeterDb.prepare(sql);
      },
      batch: (stmts) => refundDuringMeterDb.batch(stmts),
    };
    const spyEsc2 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyEsc2);
    const sEsc2 = await runEscalations({ DB: refundEscDuringMeterCountLatchDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(schedMeterCalls).toBe(2);
    expect(escPreLatchCalls).toBe(0);
    expect(telnyxCalls(spyEsc2)).toHaveLength(0);
    expect(sEsc2.escalated).toBe(0);

    // (b3) Escalation: Pro purchase refunded AFTER post-meter SELECT and BEFORE escalation pre-fetch latch UPDATE -> 0 Telnyx calls!
    db.sqlite.exec(`DELETE FROM commitment_checkins;
      UPDATE pro_purchases SET refunded_at = NULL WHERE user_id = 'u1';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
        VALUES ('ci_pro_esc_latch', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z');`);
    schedRefundedBeforeLatch = false;
    const spyEsc3 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyEsc3);
    const sEsc3 = await runEscalations({ DB: refundBeforeLatchDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(schedRefundedBeforeLatch).toBe(true);
    expect(telnyxCalls(spyEsc3)).toHaveLength(0);
    expect(sEsc3.escalated).toBe(0);
  });

  it('P1: classifies upstream Telnyx 10DLC 40300/40310 carrier opt-out rejection as terminal opted_out (0 retries) and revokes stale D1 consent', async () => {
    seedCm(db, { id: 'ci_carrier_40300', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });
    const spy40300 = vi.fn(async () => new Response(JSON.stringify({
      errors: [{ code: '40300', title: 'Unable to send to unsubscribed recipient', detail: 'Recipient opted out via carrier STOP.' }],
    }), { status: 400, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', spy40300);

    const sDue = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spy40300)).toHaveLength(1);
    expect(sDue).toMatchObject({ sent: 0, retry: 0, failed: 0, skipped: 1 });
    expect(db.sqlite.prepare(`SELECT status, delivered_at, last_error FROM commitment_checkins WHERE id = 'ci_carrier_40300'`).get()).toEqual({
      status: 'skipped', delivered_at: null, last_error: 'opted_out',
    });
    expect(db.sqlite.prepare(`SELECT status, revoke_source FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get()).toEqual({
      status: 'revoked', revoke_source: 'carrier_opt_out',
    });

    // Re-grant in D1 to simulate out-of-sync D1 state on sendSms (40310) -> sendSms returns false and revokes stale D1 consent!
    db.sqlite.exec(`UPDATE contact_consent SET status = 'granted', phone = '+15557650001', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text'`);
    const spy40310 = vi.fn(async () => new Response(JSON.stringify({
      errors: [{ code: '40310', title: 'Opted-out destination' }],
    }), { status: 422, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', spy40310);
    const okSend = await sendSms({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, '+15557650001', 'Checked in.', undefined, { scopeKey: 'u1', nowISO: DAYTIME });
    expect(okSend).toBe(false);
    expect(db.sqlite.prepare(`SELECT status, revoke_source FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get()).toEqual({
      status: 'revoked', revoke_source: 'carrier_opt_out',
    });
  });

  it('P1: web opt-out drain fence prevents POST /api/consent/opt-out from returning before an already-linearized in-flight Telnyx fetch completes', async () => {
    const handlers = {};
    const router = { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } };
    registerConsentRoutes(router, {
      getAuthToken: () => 'tok',
      verifyToken: async () => ({ sub: 'u1' }),
      jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
      generateUUID: () => crypto.randomUUID(),
    });

    seedCm(db, { id: 'ci_web_optout_drain', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });

    let releasePreLatchReturn;
    const preLatchReturnBarrier = new Promise((r) => { releasePreLatchReturn = r; });
    let notifyPreLatchCommitted;
    const preLatchCommitted = new Promise((r) => { notifyPreLatchCommitted = r; });

    let releaseTelnyxFetch;
    const telnyxFetchBarrier = new Promise((r) => { releaseTelnyxFetch = r; });
    let notifyTelnyxStarted;
    const telnyxStarted = new Promise((r) => { notifyTelnyxStarted = r; });

    const suspendAfterPreLatchCommitDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /'inflight_user'/i.test(String((st && st._sql) || '')))) {
          notifyPreLatchCommitted();
          await preLatchReturnBarrier; // D1 committed the batch; RPC response is still in flight back to the Worker!
        }
        return res;
      },
    };

    const telnyxEvents = [];
    const spyFetch = vi.fn(async (url) => {
      if (String(url).includes('telnyx.com')) {
        telnyxEvents.push('fetch_started');
        notifyTelnyxStarted();
        await telnyxFetchBarrier;
        telnyxEvents.push('fetch_finished');
      }
      return { ok: true, status: 200 };
    });
    vi.stubGlobal('fetch', spyFetch);

    // 1. Start cron delivery; wait until D1 has committed preLatch while Worker awaits RPC return
    const cronPromise = runDueCheckins({ DB: suspendAfterPreLatchCommitDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    await Promise.race([
      preLatchCommitted,
      new Promise((_, rej) => setTimeout(() => rej(new Error('cron preLatch never inserted inflight_user')), 400)),
    ]);

    // 2. Fire concurrent web opt-out POST /api/consent/opt-out while preLatch RPC response is in flight!
    let optOutFinished = false;
    const optOutPromise = handlers['POST /api/consent/opt-out'](new Request('https://focusbro.net/api/consent/opt-out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'text' }),
    }), { DB: db, JWT_SECRET: 's'.repeat(40) }).then((res) => {
      optOutFinished = true;
      telnyxEvents.push('opt_out_returned');
      return res;
    });

    // Give opt-out enough microtasks/ticks to commit status='revoked' in D1 and enter the drain fence
    await new Promise((r) => setTimeout(r, 40));
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');
    // Crucial linearizability invariant: opt-out MUST NOT have returned while the in-flight dispatch is unresolved!
    expect(optOutFinished).toBe(false);

    // 3. Let preLatch RPC return to the Worker; Worker calls fetch (still held on telnyxFetchBarrier) -> opt-out STILL cannot return!
    releasePreLatchReturn();
    await telnyxStarted;
    await new Promise((r) => setTimeout(r, 40));
    expect(optOutFinished).toBe(false);

    // 4. Let Telnyx fetch settle and cron clear the in-flight marker -> now opt-out unblocks and returns 200!
    releaseTelnyxFetch();
    const [, optOutRes] = await Promise.all([cronPromise, optOutPromise]);
    expect(optOutRes.status).toBe(200);
    expect(optOutFinished).toBe(true);
    expect(telnyxEvents).toEqual(['fetch_started', 'fetch_finished', 'opt_out_returned']);

    // 5. Any subsequent check-in after opt-out returned sends ZERO Telnyx calls!
    db.sqlite.exec(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
      VALUES ('ci_after_web_optout', 'cm1', 'u1', '2026-07-06T15:59:00.000Z', 'text', 'pending')`);
    const spyAfter = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyAfter);
    await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spyAfter)).toHaveLength(0);
  });

  it('P1: enforces pre-fetch dispatch-marker deadline & remaining-budget AbortSignal.timeout so a stalled D1 preLatch past marker expiry makes ZERO Telnyx calls after opt-out drains', async () => {
    const handlers = {};
    const router = { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } };
    registerConsentRoutes(router, {
      getAuthToken: () => 'tok',
      verifyToken: async () => ({ sub: 'u1' }),
      jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
      generateUUID: () => crypto.randomUUID(),
    });

    // (a) preLatch commits in D1 at simNowMs, stalls +16s past marker expiry while concurrent POST /api/consent/opt-out drains and returns 200; when preLatch finally resolves back to deliverText, deliverText aborts with 0 Telnyx calls!
    seedCm(db, { id: 'ci_stalled_prelatch_expiry', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });
    let simNowMs = Date.parse(DAYTIME);
    const clockFn = () => simNowMs;

    let releaseStalledLatch;
    const stalledLatchBarrier = new Promise((r) => { releaseStalledLatch = r; });
    let notifyLatchCommitted;
    const latchCommitted = new Promise((r) => { notifyLatchCommitted = r; });

    const stalledLatchDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /'inflight_user'/i.test(String((st && st._sql) || '')))) {
          notifyLatchCommitted();
          await stalledLatchBarrier; // D1 committed the marker; RPC response stalls!
        }
        return res;
      },
    };

    const spyExpired = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyExpired);

    const cronPromise = runDueCheckins(
      { DB: stalledLatchDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1', __smsClockMs: clockFn },
      { now: DAYTIME, clockMs: clockFn },
    );
    await Promise.race([
      latchCommitted,
      new Promise((_, rej) => setTimeout(() => rej(new Error('cron preLatch never inserted inflight_user')), 400)),
    ]);

    let optOutReturned = false;
    const optOutPromise = handlers['POST /api/consent/opt-out'](new Request('https://focusbro.net/api/consent/opt-out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'text' }),
    }), { DB: db, JWT_SECRET: 's'.repeat(40), __smsClockMs: clockFn }).then((res) => {
      optOutReturned = true;
      return res;
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(optOutReturned).toBe(false);

    // Advance clock +16s past the 15s dispatch marker expiry -> opt-out sees expired marker and returns 200!
    simNowMs += 16_000;
    const optOutRes = await optOutPromise;
    expect(optOutRes.status).toBe(200);
    expect(optOutReturned).toBe(true);

    // Now the stalled preLatch RPC finally reaches deliverText -> remainingFetchMs < 1500 -> MUST NOT call fetch (0 Telnyx calls)!
    releaseStalledLatch();
    const sExpired = await cronPromise;
    expect(telnyxCalls(spyExpired)).toHaveLength(0);
    expect(sExpired.sent).toBe(0);
    expect(db.sqlite.prepare(`SELECT status, delivered_at, last_error FROM commitment_checkins WHERE id = 'ci_stalled_prelatch_expiry'`).get()).toEqual({
      status: 'pending', delivered_at: null, last_error: 'dispatch_lease_expired',
    });

    // (b) Dynamic remaining-budget fetch timeout proof (P2):
    // Advance dispatch clock by +9,000ms during preLatch -> out of 15,000ms window minus 1,000ms safety margin,
    // remaining fetchTimeoutMs MUST equal 5,000ms (NOT 10,000ms or 14,000ms): still pending at +4,900ms, aborted at +5,100ms!
    db.sqlite.exec(`DELETE FROM sms_send_counters;
      DELETE FROM commitment_checkins;
      UPDATE contact_consent SET status = 'granted', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
        VALUES ('ci_signal_budget', 'cm1', 'u1', '2026-07-06T15:59:30.000Z', 'text', 'pending');`);
    vi.useFakeTimers();
    try {
      let budgetClockMs = Date.parse(DAYTIME);
      const dynamicBudgetDb = {
        prepare(sql) {
          const stmt = db.prepare(sql);
          Object.defineProperty(stmt, '_sql', { value: sql });
          const origBind = stmt.bind.bind(stmt);
          stmt.bind = (...args) => {
            const bound = origBind(...args);
            Object.defineProperty(bound, '_sql', { value: sql });
            return bound;
          };
          return stmt;
        },
        async batch(stmts) {
          const res = await db.batch(stmts);
          if (stmts.some((st) => /'inflight_user'/i.test(String((st && st._sql) || '')))) {
            budgetClockMs += 9_000; // 9s elapsed during preLatch -> remaining fetch budget = 15s - 9s - 1s = 5,000ms!
          }
          return res;
        },
      };

      let signalAborted = false;
      let notifyFetchEntered;
      const fetchEntered = new Promise((r) => { notifyFetchEntered = r; });
      const spySignal = vi.fn((url, init = {}) => {
        if (!String(url).includes('telnyx.com')) return Promise.resolve({ ok: true, status: 200 });
        notifyFetchEntered();
        return new Promise((_, reject) => {
          const sig = init.signal;
          if (!sig) return;
          if (sig.aborted) {
            signalAborted = true;
            reject(sig.reason || new Error('TimeoutError'));
            return;
          }
          sig.addEventListener('abort', () => {
            signalAborted = true;
            reject(sig.reason || new Error('TimeoutError'));
          }, { once: true });
        });
      });
      vi.stubGlobal('fetch', spySignal);

      const budgetCronPromise = runDueCheckins(
        { DB: dynamicBudgetDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1', __smsClockMs: () => budgetClockMs },
        { now: DAYTIME, clockMs: () => budgetClockMs },
      );
      await fetchEntered;
      expect(signalAborted).toBe(false);

      await vi.advanceTimersByTimeAsync(4_900);
      expect(signalAborted).toBe(false);

      await vi.advanceTimersByTimeAsync(200);
      expect(signalAborted).toBe(true);
      const sBudget = await budgetCronPromise;
      expect(sBudget.sent).toBe(0);
      expect(sBudget.retry).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('P1: consented conversational replies (sendSms) join the atomic inflight_user drain fence and abort without fetch if pre-fetch D1 latch stalls past expiry', async () => {
    const handlers = {};
    const router = { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } };
    registerConsentRoutes(router, {
      getAuthToken: () => 'tok',
      verifyToken: async () => ({ sub: 'u1' }),
      jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
      generateUUID: () => crypto.randomUUID(),
      verifyInboundSignature: async () => true,
    });

    // (a) Inbound DONE conversational reply commits atomic 'inflight_user' latch in sms_send_counters -> concurrent POST /api/consent/opt-out blocks until DONE fetch completes and clears 'inflight_user'!
    seedCm(db, { id: 'ci_done_drain', status: 'sent', start: '2026-07-06T15:00:00.000Z', sched: '2026-07-06T15:00:00.000Z', delivered: '2026-07-06T15:00:00.000Z' });

    let notifyInflightInserted;
    const inflightInserted = new Promise((r) => { notifyInflightInserted = r; });
    let releaseInflightReturn;
    const inflightReturnBarrier = new Promise((r) => { releaseInflightReturn = r; });

    let notifyDoneFetchStarted;
    const doneFetchStarted = new Promise((r) => { notifyDoneFetchStarted = r; });
    let releaseDoneFetch;
    const doneFetchBarrier = new Promise((r) => { releaseDoneFetch = r; });

    const suspendSendSmsLatchDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/INSERT INTO sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async run() {
                  const res = await bound.run();
                  notifyInflightInserted();
                  await inflightReturnBarrier;
                  return res;
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };

    const events = [];
    const spyDone = vi.fn(async (url) => {
      if (String(url).includes('telnyx.com')) {
        events.push('done_fetch_started');
        notifyDoneFetchStarted();
        await doneFetchBarrier;
        events.push('done_fetch_finished');
      }
      return { ok: true, status: 200 };
    });
    vi.stubGlobal('fetch', spyDone);

    const inboundDonePromise = handlers['POST /api/webhooks/telnyx/inbound'](new Request('https://focusbro.net/api/webhooks/telnyx/inbound', {
      method: 'POST',
      headers: { 'telnyx-timestamp': '123', 'telnyx-signature-ed25519': 'sig' },
      body: JSON.stringify({ data: { id: 'evt_done_drain_1', event_type: 'message.received', payload: { from: { phone_number: '+15557650001' }, text: 'DONE' } } }),
    }), { DB: suspendSendSmsLatchDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' });

    await Promise.race([
      inflightInserted,
      new Promise((_, rej) => setTimeout(() => rej(new Error('sendSms bypassed inflight_user D1 latch')), 400)),
    ]);

    let optOutDone = false;
    const optOutPromise = handlers['POST /api/consent/opt-out'](new Request('https://focusbro.net/api/consent/opt-out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'text' }),
    }), { DB: db, JWT_SECRET: 's'.repeat(40) }).then((res) => {
      optOutDone = true;
      events.push('opt_out_returned');
      return res;
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');
    expect(optOutDone).toBe(false);

    releaseInflightReturn();
    await doneFetchStarted;
    await new Promise((r) => setTimeout(r, 40));
    expect(optOutDone).toBe(false);

    releaseDoneFetch();
    const [doneRes, optOutRes] = await Promise.all([inboundDonePromise, optOutPromise]);
    expect(doneRes.status).toBe(200);
    expect(optOutRes.status).toBe(200);
    expect(events).toEqual(['done_fetch_started', 'done_fetch_finished', 'opt_out_returned']);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_send_counters WHERE scope = 'inflight_user'`).get().n).toBe(0);

    // (b) If sendSms's 'inflight_user' D1 latch response stalls +16s past dispatchUntilISO, sendSms aborts WITHOUT calling fetch (0 Telnyx calls) and cleans up 'inflight_user'!
    db.sqlite.exec(`DELETE FROM sms_send_counters;
      UPDATE contact_consent SET status = 'granted', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text';`);
    let simReplyMs = Date.parse(DAYTIME);
    const stalledSendSmsDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/INSERT INTO sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async run() {
                  const res = await bound.run();
                  simReplyMs += 16_000; // stalls past 15s dispatch lease!
                  return res;
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };
    const spyStalledReply = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyStalledReply);
    const stalledOk = await sendSms(
      { DB: stalledSendSmsDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1', __smsClockMs: () => simReplyMs },
      '+15557650001',
      'Checked in.',
      undefined,
      { scopeKey: 'u1', nowISO: DAYTIME, clockMs: () => simReplyMs },
    );
    expect(stalledOk).toBe(false);
    expect(telnyxCalls(spyStalledReply)).toHaveLength(0);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_send_counters WHERE scope = 'inflight_user'`).get().n).toBe(0);
  });

  it('P1: binds Idempotency-Key to (kind, checkinId, scheduled_for, from, to, text) across LATER reschedules & payload edits and treats Telnyx HTTP 409 as transient in-progress (not sent)', async () => {
    const postInbound = makeInboundPoster();
    const seenKeys = new Map();
    let transmitted = 0;
    const makeStrictTelnyxSpy = () => vi.fn(async (url, init = {}) => {
      if (!String(url).includes('telnyx.com')) return { ok: true, status: 200 };
      const hdrs = init.headers || {};
      const idemKey = hdrs['Idempotency-Key'] || hdrs['idempotency-key'] || '';
      if (!idemKey) {
        // Conversational replies via sendSms
        return { ok: true, status: 200 };
      }
      expect(idemKey).toMatch(/^fb-(?:sched|esc)-[0-9a-f]{48}$/);
      const rawBody = String(init.body || '');
      if (seenKeys.has(idemKey)) {
        if (seenKeys.get(idemKey) !== rawBody) {
          return { ok: false, status: 422, text: async () => '{"errors":[{"code":"idempotency_key_payload_mismatch"}]}' };
        }
        return { ok: true, status: 200 };
      }
      seenKeys.set(idemKey, rawBody);
      transmitted++;
      return { ok: true, status: 200 };
    });

    // (a) Initial reminder delivers (key K1, transmitted=1) -> user texts "tomorrow 9am" (reschedules SAME checkinId!) -> tomorrow's tick mints NEW key K2 !== K1 and transmits 2nd SMS (transmitted=2)!
    seedCm(db, { id: 'ci_resched_idem', start: '2026-07-06T15:00:00.000Z', sched: '2026-07-06T15:00:00.000Z' });
    const spyInitial = makeStrictTelnyxSpy();
    vi.stubGlobal('fetch', spyInitial);
    const s1 = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(s1.sent).toBe(1);
    expect(transmitted).toBe(1);
    const key1 = telnyxCalls(spyInitial)[0][1].headers['Idempotency-Key'];

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(DAYTIME));
    try {
      const rLater = await postInbound({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_resched_idem_1', 'tomorrow 9am', '+15557650001');
      expect(rLater.status).toBe(200);
      expect((await rLater.json()).action).toBe('rescheduled');
    } finally {
      vi.useRealTimers();
    }

    const spyRescheduled = makeStrictTelnyxSpy();
    vi.stubGlobal('fetch', spyRescheduled);
    const s2 = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-07T09:05:00.000Z' });
    expect(s2.sent).toBe(1);
    expect(transmitted).toBe(2);
    const key2 = telnyxCalls(spyRescheduled)[0][1].headers['Idempotency-Key'];
    expect(key2).not.toBe(key1);

    // Also verify rependCheckin guarantees scheduled_for strictly changes even if called with the identical ISO string!
    const beforeSameIso = db.sqlite.prepare(`SELECT scheduled_for FROM commitment_checkins WHERE id = 'ci_resched_idem'`).get().scheduled_for;
    const rependOutcome = await rependCheckin(db ? { DB: db } : null, { checkinId: 'ci_resched_idem', userId: 'u1', scheduledFor: beforeSameIso });
    expect(rependOutcome).toBe('moved');
    const afterSameIso = db.sqlite.prepare(`SELECT scheduled_for FROM commitment_checkins WHERE id = 'ci_resched_idem'`).get().scheduled_for;
    expect(afterSameIso).not.toBe(beforeSameIso);

    // (b) Changing phone (to) or commitment title (outboundText) between a 503 attempt and retry mints a fresh Idempotency-Key (never reusing old key with changed body!)
    db.sqlite.exec(`DELETE FROM sms_send_counters;
      DELETE FROM commitment_checkins;
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
        VALUES ('ci_payload_change_idem', 'cm1', 'u1', '2026-07-07T10:00:00.000Z', 'text', 'pending');`);
    const spy503 = vi.fn(async (url, init = {}) => {
      if (!String(url).includes('telnyx.com')) return { ok: true, status: 200 };
      seenKeys.set(init.headers['Idempotency-Key'], String(init.body || ''));
      return { ok: false, status: 503 };
    });
    vi.stubGlobal('fetch', spy503);
    const s503 = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-07T10:01:00.000Z' });
    expect(s503.retry).toBe(1);
    const keyBeforeEdit = telnyxCalls(spy503)[0][1].headers['Idempotency-Key'];

    // Mutate BOTH title and verified+consented phone before next retry
    db.sqlite.exec(`UPDATE commitments SET title = 'Updated afternoon walk' WHERE id = 'cm1';
      UPDATE users SET phone = '+15557650099', phone_verified_at = CURRENT_TIMESTAMP WHERE id = 'u1';
      UPDATE contact_consent SET phone = '+15557650099', status = 'granted' WHERE user_id = 'u1' AND channel = 'text';`);
    const spyAfterEdit = makeStrictTelnyxSpy();
    vi.stubGlobal('fetch', spyAfterEdit);
    const sEdited = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-07T10:02:00.000Z' });
    expect(sEdited.sent).toBe(1);
    const keyAfterEdit = telnyxCalls(spyAfterEdit)[0][1].headers['Idempotency-Key'];
    expect(keyAfterEdit).not.toBe(keyBeforeEdit);

    // (c) Telnyx HTTP 409 Conflict (duplicate request still in progress, NOT finalized) stays retryable (delivered_at=NULL, escalated_at=NULL) until a subsequent tick receives 200 OK!
    db.sqlite.exec(`DELETE FROM sms_send_counters;
      DELETE FROM commitment_checkins;
      UPDATE users SET phone = '+15557650001', phone_verified_at = CURRENT_TIMESTAMP WHERE id = 'u1';
      UPDATE contact_consent SET phone = '+15557650001', status = 'granted' WHERE user_id = 'u1' AND channel = 'text';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
        VALUES ('ci_409_sched', 'cm1', 'u1', '2026-07-07T11:00:00.000Z', 'text', 'pending');
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
        VALUES ('ci_409_esc', 'cm1', 'u1', '2026-07-07T10:30:00.000Z', 'push', 'sent', '2026-07-07T10:30:00.000Z');`);

    const spy409 = vi.fn(async () => ({ ok: false, status: 409, text: async () => '{"errors":[{"code":"idempotency_in_progress"}]}' }));
    vi.stubGlobal('fetch', spy409);
    const s409Sched = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-07T11:01:00.000Z' });
    expect(s409Sched.sent).toBe(0);
    expect(s409Sched.retry).toBe(1);
    expect(db.sqlite.prepare(`SELECT status, delivered_at FROM commitment_checkins WHERE id = 'ci_409_sched'`).get()).toEqual({
      status: 'pending', delivered_at: null,
    });

    const s409Esc = await runEscalations({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-07T11:01:00.000Z' });
    expect(s409Esc.escalated).toBe(0);
    expect(db.sqlite.prepare(`SELECT escalated_at, escalation_sent_at FROM commitment_checkins WHERE id = 'ci_409_esc'`).get()).toEqual({
      escalated_at: null, escalation_sent_at: null,
    });

    // Next tick receives finalized 200 OK -> BOTH converge to sent / escalated_at!
    const spy200 = makeStrictTelnyxSpy();
    vi.stubGlobal('fetch', spy200);
    const s200Sched = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-07T11:02:00.000Z' });
    expect(s200Sched.sent).toBe(1);
    expect(db.sqlite.prepare(`SELECT status, delivered_at FROM commitment_checkins WHERE id = 'ci_409_sched'`).get()).toEqual({
      status: 'sent', delivered_at: '2026-07-07T11:02:00.000Z',
    });

    const s200Esc = await runEscalations({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-07T11:02:00.000Z' });
    expect(s200Esc.escalated).toBe(1);
    expect(db.sqlite.prepare(`SELECT escalated_at, escalation_sent_at FROM commitment_checkins WHERE id = 'ci_409_esc'`).get()).toEqual({
      escalated_at: '2026-07-07T11:02:00.000Z', escalation_sent_at: '2026-07-07T11:02:00.000Z',
    });
  });

  it('P1: snoozing or merging a check-in while an escalation preLatch response is stalled cannot erase the inflight_user marker in sms_send_counters', async () => {
    const handlers = {};
    const router = { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } };
    registerConsentRoutes(router, {
      getAuthToken: () => 'tok',
      verifyToken: async () => ({ sub: 'u1' }),
      jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
      generateUUID: () => crypto.randomUUID(),
    });

    seedCm(db, {
      id: 'ci_esc_snooze_fence',
      ch: 'push',
      status: 'sent',
      start: '2026-07-06T15:00:00.000Z',
      sched: '2026-07-06T15:30:00.000Z',
      delivered: '2026-07-06T15:30:00.000Z',
    });
    // Also seed an open twin at 16:30Z so we can exercise BOTH snooze ('moved') AND open-twin merge ('merged') clearing commitment_checkins.last_error!
    db.sqlite.exec(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
      VALUES ('ci_esc_twin_target', 'cm1', 'u1', '2026-07-06T16:30:00.000Z', 'push', 'pending')`);

    let notifyEscLatchCommitted;
    const escLatchCommitted = new Promise((r) => { notifyEscLatchCommitted = r; });
    let releaseEscLatchReturn;
    const escLatchReturnBarrier = new Promise((r) => { releaseEscLatchReturn = r; });

    let notifyEscFetchStarted;
    const escFetchStarted = new Promise((r) => { notifyEscFetchStarted = r; });
    let releaseEscFetch;
    const escFetchBarrier = new Promise((r) => { releaseEscFetch = r; });

    const stallEscLatchDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /'inflight_user'/i.test(String((st && st._sql) || '')))) {
          notifyEscLatchCommitted();
          await escLatchReturnBarrier;
        }
        return res;
      },
    };

    const events = [];
    const spyEsc = vi.fn(async (url) => {
      if (String(url).includes('telnyx.com')) {
        events.push('esc_fetch_started');
        notifyEscFetchStarted();
        await escFetchBarrier;
        events.push('esc_fetch_finished');
      }
      return { ok: true, status: 200 };
    });
    vi.stubGlobal('fetch', spyEsc);

    const escPromise = runEscalations({ DB: stallEscLatchDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    await Promise.race([
      escLatchCommitted,
      new Promise((_, rej) => setTimeout(() => rej(new Error('escalation preLatch never wrote inflight_user')), 400)),
    ]);

    // While escalation preLatch RPC is stalled:
    // 1) Snooze ('moved') overwrites commitment_checkins.last_error = NULL
    const snoozed = await rependCheckin({ DB: db }, { checkinId: 'ci_esc_snooze_fence', userId: 'u1', scheduledFor: '2026-07-06T16:15:00.000Z' });
    expect(snoozed).toBe('moved');
    // 2) Merge onto ci_esc_twin_target ('merged') overwrites commitment_checkins.last_error = 'duplicate_occurrence'
    const merged = await rependCheckin({ DB: db }, { checkinId: 'ci_esc_snooze_fence', userId: 'u1', scheduledFor: '2026-07-06T16:30:00.000Z' });
    expect(merged).toBe('merged');
    expect(db.sqlite.prepare(`SELECT last_error FROM commitment_checkins WHERE id = 'ci_esc_snooze_fence'`).get().last_error).toBe('duplicate_occurrence');

    // Yet sms_send_counters STILL holds the live 'inflight_user' marker, so concurrent POST /api/consent/opt-out MUST block!
    let optOutFinished = false;
    const optOutPromise = handlers['POST /api/consent/opt-out'](new Request('https://focusbro.net/api/consent/opt-out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'text' }),
    }), { DB: db, JWT_SECRET: 's'.repeat(40) }).then((res) => {
      optOutFinished = true;
      events.push('opt_out_returned');
      return res;
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');
    expect(optOutFinished).toBe(false);

    // Resume stalled escalation preLatch -> fetch starts -> opt-out STILL blocked until fetch finishes and finally deletes 'inflight_user'!
    releaseEscLatchReturn();
    await escFetchStarted;
    await new Promise((r) => setTimeout(r, 40));
    expect(optOutFinished).toBe(false);

    releaseEscFetch();
    const [, optOutRes] = await Promise.all([escPromise, optOutPromise]);
    expect(optOutRes.status).toBe(200);
    expect(events).toEqual(['esc_fetch_started', 'esc_fetch_finished', 'opt_out_returned']);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_send_counters WHERE scope = 'inflight_user'`).get().n).toBe(0);
  });

  it('P1: drainInFlightSmsDispatches fails closed (HTTP 503) when D1 marker reads fail within the dispatch window and recovers cleanly on transient 1st-read error', async () => {
    const handlers = {};
    const router = { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } };
    registerConsentRoutes(router, {
      getAuthToken: () => 'tok',
      verifyToken: async () => ({ sub: 'u1' }),
      jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
      generateUUID: () => crypto.randomUUID(),
    });

    // Seed an active pre-revocation in-flight marker in sms_send_counters within its 15s window
    const simNowMs = Date.parse(DAYTIME);
    const activeUntilISO = new Date(simNowMs + 12_000).toISOString();
    db.sqlite.prepare(
      `INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
       VALUES ('inflight_user', 'u1', 'inflight:test-fail-closed', 1, ?)`
    ).run(activeUntilISO);

    // (a) Persistent D1 marker SELECT failure while revocation has committed and dispatch window is still open -> MUST return 503 (NEVER 200!), while D1 revocation stands!
    const brokenDrainReadDb = {
      prepare(sql) {
        if (/FROM sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) {
          return {
            bind() {
              return {
                async first() { throw new Error('d1_marker_read_down'); },
              };
            },
          };
        }
        return db.prepare(sql);
      },
      batch: (stmts) => db.batch(stmts),
    };

    const failClosedRes = await handlers['POST /api/consent/opt-out'](new Request('https://focusbro.net/api/consent/opt-out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'text' }),
    }), { DB: brokenDrainReadDb, JWT_SECRET: 's'.repeat(40), __smsClockMs: () => simNowMs });

    expect(failClosedRes.status).toBe(503);
    const failClosedBody = await failClosedRes.json();
    expect(failClosedBody).toMatchObject({ ok: false, error: 'opt_out_drain_unavailable' });
    // Revocation itself already committed in D1 so no new preLatch can pass!
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');

    // (b) Transient 1st marker-read error followed by healthy retry read -> waits for active marker to clear before returning 200!
    db.sqlite.exec(`UPDATE contact_consent SET status = 'granted', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text'`);
    let markerReadCalls = 0;
    const transientReadErrDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/FROM sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async first() {
                  markerReadCalls++;
                  if (markerReadCalls === 1) throw new Error('transient_d1_read_blip');
                  return bound.first();
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };

    let retryOptOutDone = false;
    const retryOptOutPromise = handlers['POST /api/consent/opt-out'](new Request('https://focusbro.net/api/consent/opt-out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'text' }),
    }), { DB: transientReadErrDb, JWT_SECRET: 's'.repeat(40), __smsClockMs: () => simNowMs }).then((res) => {
      retryOptOutDone = true;
      return res;
    });

    await new Promise((r) => setTimeout(r, 90));
    expect(markerReadCalls).toBeGreaterThanOrEqual(2);
    expect(retryOptOutDone).toBe(false); // Still blocked on the live 'inflight_user' marker!

    // Clear the in-flight marker (simulating fetch completion) -> opt-out now returns 200!
    db.sqlite.exec(`DELETE FROM sms_send_counters WHERE scope = 'inflight_user'`);
    const okAfterRetryRes = await retryOptOutPromise;
    expect(okAfterRetryRes.status).toBe(200);
  });

  it('P1: freezes { key, from, to, text } in commitment_checkins.last_error during preLatch so uncertain timeout + post-send D1 failure + title edit before retry transmits ZERO duplicate SMS (scheduled & escalation)', async () => {
    const seenKeys = new Map();
    let transmitted = 0;
    let simulateTimeoutOnCall = false;
    const spyTelnyx = vi.fn(async (url, init = {}) => {
      if (!String(url).includes('telnyx.com')) return { ok: true, status: 200 };
      const idemKey = init.headers['Idempotency-Key'];
      expect(idemKey).toMatch(/^fb-(?:sched|esc)-[0-9a-f]{48}$/);
      const rawBody = String(init.body || '');
      if (seenKeys.has(idemKey)) {
        if (seenKeys.get(idemKey) !== rawBody) {
          return { ok: false, status: 422, text: async () => '{"errors":[{"code":"idempotency_key_payload_mismatch"}]}' };
        }
      } else {
        seenKeys.set(idemKey, rawBody);
        transmitted++; // Telnyx server-side accepted & sent the message!
      }
      if (simulateTimeoutOnCall) {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }
      return { ok: true, status: 200 };
    });
    vi.stubGlobal('fetch', spyTelnyx);

    // (a) Escalation: Telnyx accepts follow-up #1 -> response times out AND post-fetch D1 latch write fails -> user edits commitment.title -> claim expires -> retry reuses frozen { key, text } so transmitted STAYS 1!
    seedCm(db, {
      id: 'ci_esc_frozen_title',
      title: 'Draft Q4 taxes',
      ch: 'push',
      status: 'sent',
      start: '2026-07-06T15:00:00.000Z',
      sched: '2026-07-06T15:30:00.000Z',
      delivered: '2026-07-06T15:30:00.000Z',
    });

    let failPostFetchWrites = false;
    const failPostFetchD1 = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (failPostFetchWrites && /UPDATE commitment_checkins/i.test(sql)) {
          return { bind() { return { async run() { throw new Error('post_timeout_d1_down'); } }; } };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };

    simulateTimeoutOnCall = true;
    const spyEscTick1 = vi.fn(async (url, init) => {
      const p = spyTelnyx(url, init);
      if (String(url).includes('telnyx.com')) failPostFetchWrites = true;
      return p;
    });
    vi.stubGlobal('fetch', spyEscTick1);

    await runEscalations({ DB: failPostFetchD1, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(transmitted).toBe(1);
    expect(db.sqlite.prepare(`SELECT escalated_at, last_error FROM commitment_checkins WHERE id = 'ci_esc_frozen_title'`).get().escalated_at).toBeNull();

    // User edits commitment.title before lease expires!
    db.sqlite.exec(`UPDATE commitments SET title = 'Completely edited tax title' WHERE id = 'cm1';
      UPDATE contact_consent SET quiet_start = 20, quiet_end = 8, timezone = 'UTC' WHERE user_id = 'u1' AND channel = 'text';`);

    // Intervening deferral #1 (quiet-hours post-latch rollback at 19:59:58Z -> 20:00:03Z): MUST NOT erase pre-existing __sms_attempt__!
    simulateTimeoutOnCall = false;
    failPostFetchWrites = false;
    let escQuietClockMs = Date.parse('2026-07-06T19:59:58.000Z');
    const escQuietRollbackDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /'inflight_user'/i.test(String((st && st._sql) || '')))) {
          escQuietClockMs += 5_000; // crosses 20:00Z quiet-hours boundary during preLatch!
        }
        return res;
      },
    };
    const spyNoCall1 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyNoCall1);
    const sEscQuiet = await runEscalations(
      { DB: escQuietRollbackDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' },
      { now: '2026-07-06T19:59:58.000Z', clockMs: () => escQuietClockMs },
    );
    expect(sEscQuiet.deferred).toBe(1);
    expect(telnyxCalls(spyNoCall1)).toHaveLength(0);
    expect(String(db.sqlite.prepare(`SELECT last_error FROM commitment_checkins WHERE id = 'ci_esc_frozen_title'`).get().last_error || '')).toMatch(/^__sms_attempt__:/);

    // Intervening abort #2 (dispatch_lease_expired at 2026-07-07T08:05:00Z when preLatch stalls +16s): MUST NOT erase pre-existing __sms_attempt__!
    let escExpiredClockMs = Date.parse('2026-07-07T08:05:00.000Z');
    const escExpiredLeaseDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /'inflight_user'/i.test(String((st && st._sql) || '')))) {
          escExpiredClockMs += 16_000; // stalls past 15s dispatch lease!
        }
        return res;
      },
    };
    const spyNoCall2 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyNoCall2);
    await runEscalations(
      { DB: escExpiredLeaseDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1', __smsClockMs: () => escExpiredClockMs },
      { now: '2026-07-07T08:05:00.000Z', clockMs: () => escExpiredClockMs },
    );
    expect(telnyxCalls(spyNoCall2)).toHaveLength(0);
    expect(String(db.sqlite.prepare(`SELECT last_error FROM commitment_checkins WHERE id = 'ci_esc_frozen_title'`).get().last_error || '')).toMatch(/^__sms_attempt__:/);

    // Next morning healthy tick (2026-07-07T08:06:00Z): reuses preserved frozen { key, text } -> transmitted STILL 1 (zero duplicate follow-up!) and escalated_at converges!
    vi.stubGlobal('fetch', spyTelnyx);
    const afterEscLeaseISO = '2026-07-07T08:06:00.000Z';
    const sEscRecover = await runEscalations({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: afterEscLeaseISO });
    expect(sEscRecover.escalated).toBe(1);
    expect(transmitted).toBe(1);
    expect(db.sqlite.prepare(`SELECT escalated_at, escalation_sent_at, last_error FROM commitment_checkins WHERE id = 'ci_esc_frozen_title'`).get()).toEqual({
      escalated_at: afterEscLeaseISO, escalation_sent_at: afterEscLeaseISO, last_error: null,
    });

    // (b) Scheduled check-in: Telnyx accepts reminder -> response times out AND post-fetch D1 status write fails -> user edits commitment.title -> BOTH quiet-hours post-latch rollback AND dispatch_lease_expired ticks intervene -> daytime recovery STILL reuses frozen { key, text } (transmitted advances by ONLY 1, to 2 total) and converges status='sent'!
    db.sqlite.exec(`DELETE FROM sms_send_counters;
      DELETE FROM commitment_checkins;
      UPDATE commitments SET title = 'Morning stretch', channel = 'text' WHERE id = 'cm1';
      UPDATE contact_consent SET quiet_start = 20, quiet_end = 8, timezone = 'UTC' WHERE user_id = 'u1' AND channel = 'text';
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
        VALUES ('ci_sched_frozen_title', 'cm1', 'u1', '2026-07-06T16:00:00.000Z', 'text', 'pending');`);

    simulateTimeoutOnCall = true;
    failPostFetchWrites = false;
    const spySchedTick1 = vi.fn(async (url, init) => {
      const p = spyTelnyx(url, init);
      if (String(url).includes('telnyx.com')) failPostFetchWrites = true;
      return p;
    });
    vi.stubGlobal('fetch', spySchedTick1);

    await runDueCheckins({ DB: failPostFetchD1, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-06T16:01:00.000Z' });
    expect(transmitted).toBe(2);
    expect(db.sqlite.prepare(`SELECT status, delivered_at FROM commitment_checkins WHERE id = 'ci_sched_frozen_title'`).get()).toEqual({
      status: 'sending', delivered_at: null,
    });

    // User edits commitment.title while row is stranded in 'sending'
    db.sqlite.exec(`UPDATE commitments SET title = 'Evening yoga instead' WHERE id = 'cm1'`);

    // Intervening deferral #1 on scheduled row (19:59:58Z -> 20:00:03Z quiet-hours rollback after lease reclaim): MUST preserve __sms_attempt__!
    simulateTimeoutOnCall = false;
    failPostFetchWrites = false;
    let schedQuietClockMs = Date.parse('2026-07-06T19:59:58.000Z');
    const schedQuietRollbackDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /'inflight_user'/i.test(String((st && st._sql) || '')))) {
          schedQuietClockMs += 5_000;
        }
        return res;
      },
    };
    const spySchedNoCall1 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spySchedNoCall1);
    const sSchedQuiet = await runDueCheckins(
      { DB: schedQuietRollbackDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' },
      { now: '2026-07-06T19:59:58.000Z', clockMs: () => schedQuietClockMs },
    );
    expect(sSchedQuiet).toMatchObject({ reclaimed: 1, deferred: 1, sent: 0 });
    expect(telnyxCalls(spySchedNoCall1)).toHaveLength(0);
    expect(String(db.sqlite.prepare(`SELECT last_error FROM commitment_checkins WHERE id = 'ci_sched_frozen_title'`).get().last_error || '')).toMatch(/^__sms_attempt__:/);

    // Intervening abort #2 on scheduled row (2026-07-07T08:05:00Z dispatch_lease_expired): MUST preserve __sms_attempt__!
    let schedExpiredClockMs = Date.parse('2026-07-07T08:05:00.000Z');
    const schedExpiredLeaseDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /'inflight_user'/i.test(String((st && st._sql) || '')))) {
          schedExpiredClockMs += 16_000;
        }
        return res;
      },
    };
    const spySchedNoCall2 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spySchedNoCall2);
    const sSchedExp = await runDueCheckins(
      { DB: schedExpiredLeaseDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1', __smsClockMs: () => schedExpiredClockMs },
      { now: '2026-07-07T08:05:00.000Z', clockMs: () => schedExpiredClockMs },
    );
    expect(sSchedExp).toMatchObject({ retry: 1, sent: 0 });
    expect(telnyxCalls(spySchedNoCall2)).toHaveLength(0);
    expect(String(db.sqlite.prepare(`SELECT last_error FROM commitment_checkins WHERE id = 'ci_sched_frozen_title'`).get().last_error || '')).toMatch(/^__sms_attempt__:/);

    // Healthy daytime recovery tick (2026-07-07T08:06:00Z): replays preserved frozen { key, text } (transmitted STAYS 2!)
    vi.stubGlobal('fetch', spyTelnyx);
    const afterSchedLeaseISO = '2026-07-07T08:06:00.000Z';
    const sSchedRecover = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: afterSchedLeaseISO });
    expect(sSchedRecover.sent).toBe(1);
    expect(transmitted).toBe(2);
    expect(db.sqlite.prepare(`SELECT status, delivered_at, last_error FROM commitment_checkins WHERE id = 'ci_sched_frozen_title'`).get()).toEqual({
      status: 'sent', delivered_at: afterSchedLeaseISO, last_error: null,
    });
  });

  it('P2: rependCheckin bumps same-slot scheduled_for atomically inside SQL UPDATE even if a concurrent write lands right before UPDATE', async () => {
    seedCm(db, { id: 'ci_atomic_repend_slot', start: '2026-07-06T15:00:00.000Z', sched: '2026-07-06T15:00:00.000Z' });
    const targetSlot = '2026-07-07T09:00:00.000Z';

    // Simulate a concurrent writer setting scheduled_for = targetSlot immediately before rependCheckin's UPDATE commitment_checkins runs
    const concurrentSlotDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/UPDATE commitment_checkins[\s\S]*SET status = 'pending', scheduled_for/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async run() {
                  db.sqlite.prepare(`UPDATE commitment_checkins SET scheduled_for = ? WHERE id = 'ci_atomic_repend_slot'`).run(targetSlot);
                  return bound.run();
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };

    const res = await rependCheckin({ DB: concurrentSlotDb }, {
      checkinId: 'ci_atomic_repend_slot',
      userId: 'u1',
      scheduledFor: targetSlot,
    });
    expect(res).toBe('moved');
    const updated = db.sqlite.prepare(`SELECT scheduled_for, last_error FROM commitment_checkins WHERE id = 'ci_atomic_repend_slot'`).get();
    expect(updated.scheduled_for).toBe('2026-07-07T09:00:00.001Z');
    expect(updated.last_error).toBeNull();
  });

  it('P1: commitment release (POST /api/commitments/:id/release) drains active inflight_user dispatches before returning 200 and fails closed (503) on marker read failure', async () => {
    const accHandlers = {};
    const accRouter = {
      get: (p, h) => { accHandlers['GET ' + p] = h; },
      post: (p, h) => { accHandlers['POST ' + p] = h; },
    };
    registerAccountabilityRoutes(accRouter, {
      getAuthToken: () => 'tok',
      verifyToken: async () => ({ sub: 'u1' }),
      jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
      generateUUID: () => crypto.randomUUID(),
    });
    const callRelease = (envArg, commitmentId = 'cm1') => {
      const req = new Request(`https://focusbro.net/api/commitments/${commitmentId}/release`, { method: 'POST' });
      req.params = { id: commitmentId };
      return accHandlers['POST /api/commitments/:id/release'](req, envArg);
    };

    seedCm(db, { id: 'ci_release_drain', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });

    let notifyPreLatchCommitted;
    const preLatchCommitted = new Promise((r) => { notifyPreLatchCommitted = r; });
    let releasePreLatchReturn;
    const preLatchReturnBarrier = new Promise((r) => { releasePreLatchReturn = r; });

    let notifyFetchStarted;
    const fetchStarted = new Promise((r) => { notifyFetchStarted = r; });
    let releaseFetch;
    const fetchBarrier = new Promise((r) => { releaseFetch = r; });

    const stallCronLatchDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /'inflight_user'/i.test(String((st && st._sql) || '')))) {
          notifyPreLatchCommitted();
          await preLatchReturnBarrier;
        }
        return res;
      },
    };

    const events = [];
    const spyFetch = vi.fn(async (url) => {
      if (String(url).includes('telnyx.com')) {
        events.push('fetch_started');
        notifyFetchStarted();
        await fetchBarrier;
        events.push('fetch_finished');
      }
      return { ok: true, status: 200 };
    });
    vi.stubGlobal('fetch', spyFetch);

    // (a) Stall cron's D1 preLatch response after 'inflight_user' commits -> call POST /api/commitments/cm1/release -> release commits status='released' and blocks until in-flight fetch finishes!
    const cronPromise = runDueCheckins({ DB: stallCronLatchDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    await preLatchCommitted;

    let releaseReturned = false;
    const releasePromise = callRelease({ DB: db, JWT_SECRET: 's'.repeat(40) }).then((res) => {
      releaseReturned = true;
      events.push('release_returned');
      return res;
    });

    try {
      await new Promise((r) => setTimeout(r, 40));
      expect(db.sqlite.prepare(`SELECT status FROM commitments WHERE id = 'cm1'`).get().status).toBe('released');
      expect(releaseReturned).toBe(false);

      releasePreLatchReturn();
      await fetchStarted;
      await new Promise((r) => setTimeout(r, 40));
      expect(releaseReturned).toBe(false);

      releaseFetch();
      const [, releaseRes] = await Promise.all([cronPromise, releasePromise]);
      expect(releaseRes.status).toBe(200);
      expect(events).toEqual(['fetch_started', 'fetch_finished', 'release_returned']);
    } finally {
      releasePreLatchReturn();
      releaseFetch();
      await Promise.allSettled([cronPromise, releasePromise]);
    }

    // (b) Fail-closed 503 when D1 marker read fails during release while an in-flight window is open
    db.sqlite.exec(`INSERT INTO commitments (id, user_id, title, start_at, channel, timezone, status)
      VALUES ('cm_rel_503', 'u1', 'Release 503 test', '2026-07-06T15:59:00.000Z', 'text', 'UTC', 'active')`);
    const simMs = Date.parse(DAYTIME);
    db.sqlite.prepare(`INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
      VALUES ('inflight_user', 'u1', 'inflight:rel-503', 1, ?)`).run(new Date(simMs + 10_000).toISOString());
    const brokenReadDb = {
      prepare(sql) {
        if (/FROM sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) {
          return { bind() { return { async first() { throw new Error('d1_down'); } }; } };
        }
        return db.prepare(sql);
      },
      batch: (stmts) => db.batch(stmts),
    };
    const r503 = await callRelease({ DB: brokenReadDb, JWT_SECRET: 's'.repeat(40), __smsClockMs: () => simMs }, 'cm_rel_503');
    expect(r503.status).toBe(503);
    expect(await r503.json()).toMatchObject({ ok: false, error: 'opt_out_drain_unavailable', released: true });
    expect(db.sqlite.prepare(`SELECT status FROM commitments WHERE id = 'cm_rel_503'`).get().status).toBe('released');
  });

  it('P2: retries uncertain escalation timeout with 100% HEALTHY D1 using frozen __sms_attempt__ + Idempotency-Key instead of terminally latching with null escalation_sent_at', async () => {
    const seenKeys = new Map();
    let transmitted = 0;
    let firstCall = true;
    const spyHealthyD1Timeout = vi.fn(async (url, init = {}) => {
      if (!String(url).includes('telnyx.com')) return { ok: true, status: 200 };
      const idemKey = init.headers['Idempotency-Key'];
      expect(idemKey).toMatch(/^fb-esc-[0-9a-f]{48}$/);
      const rawBody = String(init.body || '');
      if (seenKeys.has(idemKey)) {
        if (seenKeys.get(idemKey) !== rawBody) {
          return { ok: false, status: 422, text: async () => '{"errors":[{"code":"idempotency_key_payload_mismatch"}]}' };
        }
      } else {
        seenKeys.set(idemKey, rawBody);
        transmitted++;
      }
      if (firstCall) {
        firstCall = false;
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }
      return { ok: true, status: 200 };
    });
    vi.stubGlobal('fetch', spyHealthyD1Timeout);

    seedCm(db, {
      id: 'ci_esc_healthy_d1_timeout',
      title: 'Healthy D1 initial title',
      ch: 'push',
      status: 'sent',
      start: '2026-07-06T15:00:00.000Z',
      sched: '2026-07-06T15:30:00.000Z',
      delivered: '2026-07-06T15:30:00.000Z',
    });

    // Tick 1 against 100% HEALTHY D1: Telnyx accepts follow-up (transmitted=1), HTTP response times out -> healthy D1 MUST NOT terminally latch escalated_at with null escalation_sent_at!
    const s1 = await runEscalations({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(s1.escalated).toBe(0);
    expect(transmitted).toBe(1);
    const afterTick1 = db.sqlite.prepare(`SELECT escalated_at, escalation_sent_at, escalation_retry_after, last_error FROM commitment_checkins WHERE id = 'ci_esc_healthy_d1_timeout'`).get();
    expect(afterTick1.escalated_at).toBeNull();
    expect(afterTick1.escalation_sent_at).toBeNull();
    expect(String(afterTick1.last_error || '')).toMatch(/^__sms_attempt__:/);

    // User edits commitment.title before retry!
    db.sqlite.exec(`UPDATE commitments SET title = 'Healthy D1 edited title' WHERE id = 'cm1'`);

    // Tick 2 (+2 min, past retry backoff) against 100% HEALTHY D1: replays frozen { key, text }, deduplicates at Telnyx (transmitted STAYS 1!), and records non-null escalated_at + escalation_sent_at!
    const retryISO = new Date(Date.parse(DAYTIME) + 2 * 60 * 1000).toISOString();
    const s2 = await runEscalations({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: retryISO });
    expect(s2.escalated).toBe(1);
    expect(transmitted).toBe(1);
    expect(db.sqlite.prepare(`SELECT escalated_at, escalation_sent_at, escalation_retry_after, last_error FROM commitment_checkins WHERE id = 'ci_esc_healthy_d1_timeout'`).get()).toEqual({
      escalated_at: retryISO,
      escalation_sent_at: retryISO,
      escalation_retry_after: null,
      last_error: null,
    });
  });

  it('P1: discloses follow-up texts in consentLanguage("text"), bumps CONSENT_VERSION, blocks runEscalations for legacy 2026-07-06.1 consent while keeping scheduled texts active, and enables follow-ups upon re-consent', async () => {
    expect(CONSENT_VERSION >= '2026-12-08.1').toBe(true);
    expect(consentLanguage('text').toLowerCase()).toContain('follow-up');

    const handlers = {};
    const router = { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } };
    registerConsentRoutes(router, {
      getAuthToken: () => 'tok',
      verifyToken: async () => ({ sub: 'u1' }),
      jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
      generateUUID: () => crypto.randomUUID(),
    });

    // Seed legacy 2026-07-06.1 consent wording (which promised ONLY "at the check-in times you choose")
    db.sqlite.prepare(
      `UPDATE contact_consent
          SET consent_version = '2026-07-06.1',
              consent_text = 'FocusBro will text you at the check-in times you choose. Message frequency depends on the check-ins you set. Reply STOP anytime to stop, HELP for help. Msg & data rates may apply.'
        WHERE user_id = 'u1' AND channel = 'text'`
    ).run();

    // (a) Legacy verified Pro user STILL receives their explicitly chosen scheduled text check-in
    seedCm(db, { id: 'ci_legacy_sched_ok', ch: 'text', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });
    const spySched = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spySched);
    const sSched = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(sSched.sent).toBe(1);
    expect(telnyxCalls(spySched)).toHaveLength(1);

    // (b) Same legacy verified Pro user with unanswered Push check-in receives ZERO unconsented follow-up SMS from runEscalations!
    db.sqlite.exec(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
      VALUES ('ci_legacy_esc_blocked', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z')`);
    const spyEscBlocked = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyEscBlocked);
    const sEscBlocked = await runEscalations({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(sEscBlocked.escalated).toBe(0);
    expect(telnyxCalls(spyEscBlocked)).toHaveLength(0);

    // (c) User re-consents via POST /api/consent (saving CONSENT_VERSION >= '2026-12-08.1' with follow-up disclosure) -> follow-up escalation now delivers!
    const grantRes = await handlers['POST /api/consent'](new Request('https://focusbro.net/api/consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'text', phone: '+15557650001', agree: true, consent_version: CONSENT_VERSION, timezone: 'UTC' }),
    }), { DB: db, JWT_SECRET: 's'.repeat(40) });
    expect(grantRes.status).toBe(200);

    db.sqlite.exec(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
      VALUES ('ci_reconsented_esc_ok', 'cm1', 'u1', '2026-07-06T15:31:00.000Z', 'push', 'sent', '2026-07-06T15:31:00.000Z')`);
    const spyEscOk = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyEscOk);
    const sEscOk = await runEscalations({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(sEscOk.escalated).toBe(1);
    expect(telnyxCalls(spyEscOk)).toHaveLength(1);
  });

  it('P1: POST /api/commitments/:id/edit supersedes "sending" rows and preLatch pins scheduled_for + channel so an edit after claim makes ZERO Telnyx calls at the old time', async () => {
    const accHandlers = {};
    const accRouter = {
      get: (p, h) => { accHandlers['GET ' + p] = h; },
      post: (p, h) => { accHandlers['POST ' + p] = h; },
    };
    registerAccountabilityRoutes(accRouter, {
      getAuthToken: () => 'tok',
      verifyToken: async () => ({ sub: 'u1' }),
      jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
      generateUUID: () => crypto.randomUUID(),
    });
    const callEdit = (body) => {
      const req = new Request('https://focusbro.net/api/commitments/cm1/edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      req.params = { id: 'cm1' };
      return accHandlers['POST /api/commitments/:id/edit'](req, { DB: db, JWT_SECRET: 's'.repeat(40) });
    };

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(DAYTIME));
    try {
      seedCm(db, { id: 'ci_edit_after_claim', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });

      let notifyClaimed;
      const claimedPromise = new Promise((r) => { notifyClaimed = r; });
      let releaseAfterEdit;
      const afterEditBarrier = new Promise((r) => { releaseAfterEdit = r; });

      const pauseAfterClaimDb = {
        prepare(sql) {
          const stmt = db.prepare(sql);
          if (/UPDATE commitment_checkins SET status = 'sending', lease_until = \?/i.test(sql)) {
            return {
              bind(...args) {
                const bound = stmt.bind(...args);
                return {
                  ...bound,
                  async run() {
                    const res = await bound.run(); // row is now status='sending', BEFORE preLatch!
                    notifyClaimed();
                    await afterEditBarrier;
                    return res;
                  },
                };
              },
            };
          }
          return stmt;
        },
        batch: (stmts) => db.batch(stmts),
      };

      const spyOldTime = vi.fn(async () => ({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', spyOldTime);

      const cronPromise = runDueCheckins({ DB: pauseAfterClaimDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
      await claimedPromise;

      // User edits the check-in time to 19:00Z while the old 15:59Z row is in status='sending' (before preLatch)!
      const editRes = await callEdit({ start_at: '2026-07-06T19:00:00.000Z', checkin_at: '2026-07-06T19:00:00.000Z' });
      expect(editRes.status).toBe(200);

      // Resume cron: old claimed row was superseded -> MUST send ZERO SMS at 16:00Z!
      releaseAfterEdit();
      const sOld = await cronPromise;
      expect(sOld.sent).toBe(0);
      expect(telnyxCalls(spyOldTime)).toHaveLength(0);

      // At 19:01Z, the newly scheduled occurrence delivers once!
      const spyNewTime = vi.fn(async () => ({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', spyNewTime);
      const sNew = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-06T19:01:00.000Z' });
      expect(sNew.sent).toBe(1);
      expect(telnyxCalls(spyNewTime)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('P1: overlapping Tick B that scanned row.last_error=null before Tick A timed out reads fresh post-claim last_error and pins COALESCE(last_error,"") in preLatch so a title edit between scans transmits ZERO duplicate SMS', async () => {
    const seenKeys = new Map();
    let transmitted = 0;
    let timeoutNext = false;
    const spyTelnyx = vi.fn(async (url, init = {}) => {
      if (!String(url).includes('telnyx.com')) return { ok: true, status: 200 };
      const idemKey = init.headers['Idempotency-Key'];
      expect(idemKey).toMatch(/^fb-(?:sched|esc)-[0-9a-f]{48}$/);
      const rawBody = String(init.body || '');
      if (seenKeys.has(idemKey)) {
        if (seenKeys.get(idemKey) !== rawBody) {
          return { ok: false, status: 422, text: async () => '{"errors":[{"code":"idempotency_key_payload_mismatch"}]}' };
        }
      } else {
        seenKeys.set(idemKey, rawBody);
        transmitted++;
      }
      if (timeoutNext) {
        timeoutNext = false;
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }
      return { ok: true, status: 200 };
    });
    vi.stubGlobal('fetch', spyTelnyx);

    // Scheduled overlapping Tick A & Tick B (exact Law 1 proof-of-rejection):
    // 1. Tick A scans ('Initial overlap title', last_error=null) and pauses before claim.
    // 2. User edits commitments.title = 'Edited title between scans'.
    // 3. Tick B scans ('Edited title between scans', last_error=null!) and pauses before claim.
    // 4. Tick A resumes, claims, Telnyx accepts 'Initial overlap title' (transmitted=1), response times out, and Tick A restores status='pending' with frozen __sms_attempt__!
    // 5. Tick B resumes with stale row.last_error=null & row.title='Edited title between scans': MUST read fresh post-claim checkin_last_error and transmit ZERO duplicate SMS (transmitted=1)!
    seedCm(db, { id: 'ci_overlap_scan_ab', title: 'Initial overlap title', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });

    let notifyTickAScanned;
    const tickAScanned = new Promise((r) => { notifyTickAScanned = r; });
    let releaseTickAClaim;
    const tickAClaimBarrier = new Promise((r) => { releaseTickAClaim = r; });

    let notifyTickBScanned;
    const tickBScanned = new Promise((r) => { notifyTickBScanned = r; });
    let releaseTickBClaim;
    const tickBClaimBarrier = new Promise((r) => { releaseTickBClaim = r; });

    const makePauseAfterScanDb = (onScanned, barrier) => ({
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/FROM commitment_checkins c[\s\S]*WHERE c\.status = 'pending'/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async all() {
                  const res = await bound.all();
                  onScanned();
                  await barrier;
                  return res;
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    });

    const tickAPromise = runDueCheckins({ DB: makePauseAfterScanDb(notifyTickAScanned, tickAClaimBarrier), ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    await tickAScanned;

    db.sqlite.exec(`UPDATE commitments SET title = 'Edited title between scans' WHERE id = 'cm1'`);

    const tickBPromise = runDueCheckins({ DB: makePauseAfterScanDb(notifyTickBScanned, tickBClaimBarrier), ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-06T16:00:05.000Z' });
    await tickBScanned;

    timeoutNext = true;
    releaseTickAClaim();
    const sA = await tickAPromise;
    expect(sA.retry).toBe(1);
    expect(transmitted).toBe(1);
    expect(String(db.sqlite.prepare(`SELECT last_error FROM commitment_checkins WHERE id = 'ci_overlap_scan_ab'`).get().last_error || '')).toMatch(/^__sms_attempt__:/);

    releaseTickBClaim();
    const sB = await tickBPromise;
    expect(sB.sent).toBe(1);
    expect(transmitted).toBe(1);
    expect(db.sqlite.prepare(`SELECT status, last_error FROM commitment_checkins WHERE id = 'ci_overlap_scan_ab'`).get()).toEqual({
      status: 'sent', last_error: null,
    });
  });

  it('P2: counts persistent HTTP 409 responses against escalation MAX_ATTEMPTS cap so tick MAX_ATTEMPTS + 1 consumes ZERO SMS reservations and ZERO Telnyx calls', async () => {
    seedCm(db, {
      id: 'ci_esc_409_cap',
      ch: 'push',
      status: 'sent',
      start: '2026-07-06T15:00:00.000Z',
      sched: '2026-07-06T15:30:00.000Z',
      delivered: '2026-07-06T15:30:00.000Z',
    });

    const spy409 = vi.fn(async () => ({ ok: false, status: 409, text: async () => '{"errors":[{"code":"idempotency_in_progress"}]}' }));
    vi.stubGlobal('fetch', spy409);

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const tickISO = new Date(Date.parse(DAYTIME) + (attempt - 1) * 2 * 60 * 1000).toISOString();
      await runEscalations({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: tickISO });
    }
    expect(telnyxCalls(spy409)).toHaveLength(MAX_ATTEMPTS);
    const afterCap = db.sqlite.prepare(`SELECT escalated_at, escalation_sent_at FROM commitment_checkins WHERE id = 'ci_esc_409_cap'`).get();
    expect(afterCap.escalated_at).toBeTruthy();
    expect(afterCap.escalation_sent_at).toBeNull();

    // Tick MAX_ATTEMPTS + 1: row is latched, consuming ZERO reserveSmsSegments batches and ZERO Telnyx calls!
    let extraMeterBatches = 0;
    const countMeterDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        if (stmts.some((st) => /sms_send_counters/i.test(String((st && st._sql) || '')))) extraMeterBatches++;
        return db.batch(stmts);
      },
    };
    const spyExtra = vi.fn(async () => ({ ok: false, status: 409 }));
    vi.stubGlobal('fetch', spyExtra);
    const extraISO = new Date(Date.parse(DAYTIME) + (MAX_ATTEMPTS + 2) * 2 * 60 * 1000).toISOString();
    await runEscalations({ DB: countMeterDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: extraISO });
    expect(extraMeterBatches).toBe(0);
    expect(telnyxCalls(spyExtra)).toHaveLength(0);
  });

  it.each([
    ['pause'],
    ['checkin'],
    ['checkins/reply'],
    ['snooze'],
    ['resume'],
    ['edit'],
  ])('P2: sibling route %s enforces drainInFlightSmsDispatches (fails closed 503 on marker read error and waits for active inflight_user marker)', async (routeKind) => {
    const secret = 's'.repeat(40);
    const accHandlers = {};
    const accRouter = {
      get: (p, h) => { accHandlers['GET ' + p] = h; },
      post: (p, h) => { accHandlers['POST ' + p] = h; },
    };
    registerAccountabilityRoutes(accRouter, {
      getAuthToken: () => 'tok',
      verifyToken: async () => ({ sub: 'u1' }),
      jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
      generateUUID: () => crypto.randomUUID(),
    });

    const seedForRoute = async () => {
      db.sqlite.exec(`DELETE FROM commitment_checkins; DELETE FROM commitments; DELETE FROM sms_send_counters;`);
      const cmStatus = routeKind === 'resume' ? 'paused' : 'active';
      const rec = (routeKind === 'pause' || routeKind === 'resume') ? 'daily' : 'none';
      const localTime = (routeKind === 'pause' || routeKind === 'resume') ? '16:00' : null;
      db.sqlite.prepare(
        `INSERT INTO commitments (id, user_id, title, start_at, checkin_at, channel, timezone, recurrence, local_time, status)
         VALUES ('cm_sib', 'u1', 'Sibling drain test', '2026-07-06T16:00:00.000Z', '2026-07-06T16:00:00.000Z', 'text', 'UTC', ?, ?, ?)`
      ).run(rec, localTime, cmStatus);
      db.sqlite.prepare(
        `INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
         VALUES ('ci_sib_1', 'cm_sib', 'u1', '2026-07-06T16:00:00.000Z', 'text', 'sent', '2026-07-06T16:00:00.000Z')`
      ).run();
    };

    const invokeRoute = async (envArg) => {
      if (routeKind === 'pause') {
        const req = new Request('https://focusbro.net/api/commitments/cm_sib/pause', { method: 'POST' });
        req.params = { id: 'cm_sib' };
        return accHandlers['POST /api/commitments/:id/pause'](req, envArg);
      }
      if (routeKind === 'checkin') {
        const req = new Request('https://focusbro.net/api/commitments/cm_sib/checkin', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ outcome: 'kept' }),
        });
        req.params = { id: 'cm_sib' };
        return accHandlers['POST /api/commitments/:id/checkin'](req, envArg);
      }
      if (routeKind === 'checkins/reply') {
        const ticket = await signReplyTicket(secret, 'ci_sib_1');
        const req = new Request('https://focusbro.net/api/checkins/reply', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket, outcome: 'kept' }),
        });
        return accHandlers['POST /api/checkins/reply'](req, envArg);
      }
      if (routeKind === 'snooze') {
        const req = new Request('https://focusbro.net/api/commitments/cm_sib/snooze', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ minutes: 15 }),
        });
        req.params = { id: 'cm_sib' };
        return accHandlers['POST /api/commitments/:id/snooze'](req, envArg);
      }
      if (routeKind === 'resume') {
        const req = new Request('https://focusbro.net/api/commitments/cm_sib/resume', { method: 'POST' });
        req.params = { id: 'cm_sib' };
        return accHandlers['POST /api/commitments/:id/resume'](req, envArg);
      }
      const futureISO = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
      const req = new Request('https://focusbro.net/api/commitments/cm_sib/edit', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ start_at: futureISO, checkin_at: futureISO }),
      });
      req.params = { id: 'cm_sib' };
      return accHandlers['POST /api/commitments/:id/edit'](req, envArg);
    };

    // 1) Fail-closed 503 when marker read fails within window (immediately fails if drainInFlightSmsDispatches is removed from this route!)
    await seedForRoute();
    const simMs = Date.now();
    db.sqlite.prepare(`INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
      VALUES ('inflight_user', 'u1', 'inflight:sib-503', 1, ?)`).run(new Date(simMs + 10_000).toISOString());
    const brokenReadDb = {
      prepare(sql) {
        if (/FROM sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) {
          return { bind() { return { async first() { throw new Error('d1_marker_read_down'); } }; } };
        }
        return db.prepare(sql);
      },
      batch: (stmts) => db.batch(stmts),
    };
    const r503 = await invokeRoute({ DB: brokenReadDb, JWT_SECRET: secret, __smsClockMs: () => simMs });
    expect(r503.status).toBe(503);
    expect(await r503.json()).toMatchObject({ ok: false, error: 'opt_out_drain_unavailable' });

    // 2) Blocks while active 'inflight_user' marker exists on healthy D1, returning 200 only once cleared!
    await seedForRoute();
    db.sqlite.prepare(`INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
      VALUES ('inflight_user', 'u1', 'inflight:sib-wait', 1, ?)`).run(new Date(Date.now() + 10_000).toISOString());
    let done = false;
    const p = invokeRoute({ DB: db, JWT_SECRET: secret }).then((res) => { done = true; return res; });
    await new Promise((r) => setTimeout(r, 40));
    expect(done).toBe(false);
    db.sqlite.exec(`DELETE FROM sms_send_counters WHERE scope = 'inflight_user'`);
    const r200 = await p;
    expect(r200.status).toBe(200);
  });

  it('P1: POST /api/consent without explicit consent_version===CONSENT_VERSION never upgrades legacy/pre-deploy callers to follow-up texts, rejects unknown versions with 400, and preserves follow-up scope only on same-phone granted updates', async () => {
    const handlers = {};
    registerConsentRoutes(
      { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } },
      {
        getAuthToken: () => 'tok',
        verifyToken: async () => ({ sub: 'u1' }),
        jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
        generateUUID: () => crypto.randomUUID(),
      },
    );
    const legacyText = 'FocusBro will text you at the check-in times you choose. Message frequency depends on the check-ins you set. Reply STOP anytime to stop, HELP for help. Msg & data rates may apply.';
    db.sqlite.prepare(
      `UPDATE contact_consent
          SET consent_version = '2026-07-06.1',
              consent_text = ?,
              quiet_start = 22,
              quiet_end = 7
        WHERE user_id = 'u1' AND channel = 'text'`
    ).run(legacyText);

    // (a) GET /api/consent flags channels.text.followup_consent_granted === false for legacy 2026-07-06.1 row
    const getLegacyRes = await handlers['GET /api/consent'](new Request('https://focusbro.net/api/consent'), {
      DB: db, JWT_SECRET: 's'.repeat(40),
    });
    expect(getLegacyRes.status).toBe(200);
    const getLegacyBody = await getLegacyRes.json();
    expect(getLegacyBody.followup_consent_granted).toBe(false);
    expect(getLegacyBody.needs_followup_reconsent).toBe(true);
    expect(getLegacyBody.channels.text.followup_consent_granted).toBe(false);

    // (b) Pre-deploy tab / legacy quiet-hours save submits agree:true WITHOUT consent_version -> updates quiet hours, keeps 2026-07-06.1, and runEscalations sends ZERO follow-up SMS!
    const preDeploySaveRes = await handlers['POST /api/consent'](new Request('https://focusbro.net/api/consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: 'text',
        agree: true,
        phone: '+15557650001',
        quiet_start: 23,
        quiet_end: 6,
        timezone: 'UTC',
      }),
    }), { DB: db, JWT_SECRET: 's'.repeat(40) });
    expect(preDeploySaveRes.status).toBe(200);
    const preDeployBody = await preDeploySaveRes.json();
    expect(preDeployBody.consent_version).toBe('2026-07-06.1');
    expect(db.sqlite.prepare(`SELECT consent_version, consent_text, quiet_start, quiet_end FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get()).toEqual({
      consent_version: '2026-07-06.1',
      consent_text: legacyText,
      quiet_start: 23,
      quiet_end: 6,
    });

    seedCm(db, {
      id: 'ci_predeploy_esc_0',
      ch: 'push',
      status: 'sent',
      start: '2026-07-06T15:00:00.000Z',
      sched: '2026-07-06T15:30:00.000Z',
      delivered: '2026-07-06T15:30:00.000Z',
    });
    const spyBlocked = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyBlocked);
    const sBlocked = await runEscalations({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(sBlocked.escalated).toBe(0);
    expect(telnyxCalls(spyBlocked)).toHaveLength(0);

    // Scheduled text check-ins outside quiet hours STILL deliver under 2026-07-06.1 consent
    db.sqlite.exec(`UPDATE commitments SET channel = 'text' WHERE id = 'cm1'`);
    db.sqlite.exec(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
      VALUES ('ci_predeploy_sched_ok', 'cm1', 'u1', '2026-07-06T15:59:00.000Z', 'text', 'pending')`);
    const spySchedOk = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spySchedOk);
    const sSchedOk = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(sSchedOk.sent).toBe(1);
    expect(telnyxCalls(spySchedOk)).toHaveLength(1);

    // (c) Brand-new user submitting POST /api/consent from a pre-deploy tab (omitted consent_version) also receives 2026-07-06.1 scheduled-only consent
    db.sqlite.exec(`INSERT INTO users (id, email, password_hash) VALUES ('u_predeploy_new', 'predeploy@example.com', 'h')`);
    const newHandlers = {};
    registerConsentRoutes(
      { get: (p, h) => { newHandlers['GET ' + p] = h; }, post: (p, h) => { newHandlers['POST ' + p] = h; } },
      {
        getAuthToken: () => 'tok2',
        verifyToken: async () => ({ sub: 'u_predeploy_new' }),
        jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
        generateUUID: () => crypto.randomUUID(),
      },
    );
    const newPreDeployRes = await newHandlers['POST /api/consent'](new Request('https://focusbro.net/api/consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'text', agree: true, phone: '+15557650999', timezone: 'UTC' }),
    }), { DB: db, JWT_SECRET: 's'.repeat(40) });
    expect(newPreDeployRes.status).toBe(200);
    expect((await newPreDeployRes.json()).consent_version).toBe('2026-07-06.1');
    expect(db.sqlite.prepare(`SELECT consent_version, consent_text FROM contact_consent WHERE user_id = 'u_predeploy_new' AND channel = 'text'`).get()).toEqual({
      consent_version: '2026-07-06.1',
      consent_text: legacyText,
    });

    // (d) Unknown / malformed consent_version is rejected with HTTP 400 without mutating contact_consent
    for (const badVer of ['1999-01-01', '', 123]) {
      const badVerRes = await handlers['POST /api/consent'](new Request('https://focusbro.net/api/consent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'text',
          agree: true,
          consent_version: badVer,
          phone: '+15557650001',
          quiet_start: 20,
          quiet_end: 8,
          timezone: 'UTC',
        }),
      }), { DB: db, JWT_SECRET: 's'.repeat(40) });
      expect(badVerRes.status).toBe(400);
    }
    expect(db.sqlite.prepare(`SELECT consent_version, quiet_start FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get()).toEqual({
      consent_version: '2026-07-06.1',
      quiet_start: 23,
    });

    // (e) Explicit consent_version === CONSENT_VERSION upgrades u1 to follow-up consent and enables runEscalations;
    // subsequent same-phone omitted-version quiet-hours edit preserves CONSENT_VERSION, whereas a new phone with omitted version drops back to 2026-07-06.1!
    const upgradeRes = await handlers['POST /api/consent'](new Request('https://focusbro.net/api/consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: 'text',
        agree: true,
        consent_version: CONSENT_VERSION,
        phone: '+15557650001',
        quiet_start: 23,
        quiet_end: 6,
        timezone: 'UTC',
      }),
    }), { DB: db, JWT_SECRET: 's'.repeat(40) });
    expect(upgradeRes.status).toBe(200);
    expect((await upgradeRes.json()).consent_version).toBe(CONSENT_VERSION);

    db.sqlite.exec(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
      VALUES ('ci_upgraded_esc_1', 'cm1', 'u1', '2026-07-06T15:31:00.000Z', 'push', 'sent', '2026-07-06T15:31:00.000Z')`);
    const spyAllowed = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyAllowed);
    const sAllowed = await runEscalations({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(sAllowed.escalated).toBe(1);
    expect(telnyxCalls(spyAllowed)).toHaveLength(1);

    // Same-phone omitted consent_version preserves already-granted CONSENT_VERSION
    const preserveRes = await handlers['POST /api/consent'](new Request('https://focusbro.net/api/consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: 'text',
        agree: true,
        phone: '+15557650001',
        quiet_start: 21,
        quiet_end: 7,
        timezone: 'UTC',
      }),
    }), { DB: db, JWT_SECRET: 's'.repeat(40) });
    expect(preserveRes.status).toBe(200);
    expect((await preserveRes.json()).consent_version).toBe(CONSENT_VERSION);
    expect(db.sqlite.prepare(`SELECT consent_version, quiet_start FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get()).toEqual({
      consent_version: CONSENT_VERSION,
      quiet_start: 21,
    });

    // Different phone with omitted consent_version stamps 2026-07-06.1 (never assuming follow-up assent for a new number from an old tab)
    const diffPhoneRes = await handlers['POST /api/consent'](new Request('https://focusbro.net/api/consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: 'text',
        agree: true,
        phone: '+15557650888',
        timezone: 'UTC',
      }),
    }), { DB: db, JWT_SECRET: 's'.repeat(40) });
    expect(diffPhoneRes.status).toBe(200);
    expect((await diffPhoneRes.json()).consent_version).toBe('2026-07-06.1');
  });

  it('P1: inbound STOP webhook revokes consent immediately AND drains in-flight SMS dispatches BEFORE sending optOutConfirmCopy() or returning 200 (and returns retryable 503 on D1 drain read failure)', async () => {
    const postInbound = makeInboundPoster();

    // (a) Cron preLatch commits 'inflight_user' and stalls -> concurrent inbound STOP commits status='revoked' immediately,
    // waits for the already-authorized reminder fetch to finish BEFORE sending optOutConfirmCopy() and BEFORE returning 200!
    seedCm(db, { id: 'ci_stop_drain_1', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });

    let notifyPreLatchCommitted;
    const preLatchCommitted = new Promise((r) => { notifyPreLatchCommitted = r; });
    let releasePreLatchReturn;
    const preLatchReturnBarrier = new Promise((r) => { releasePreLatchReturn = r; });

    let notifyReminderFetchStarted;
    const reminderFetchStarted = new Promise((r) => { notifyReminderFetchStarted = r; });
    let releaseReminderFetch;
    const reminderFetchBarrier = new Promise((r) => { releaseReminderFetch = r; });

    const suspendCronLatchDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /INSERT INTO sms_send_counters[\s\S]*'inflight_user'/i.test(String((st && st._sql) || '')))) {
          notifyPreLatchCommitted();
          await preLatchReturnBarrier;
        }
        return res;
      },
    };

    const events = [];
    const spyOrder = vi.fn(async (url, init = {}) => {
      if (String(url).includes('telnyx.com')) {
        const bodyObj = JSON.parse(String(init.body || '{}'));
        const isStopConfirm = /won't text you anymore|all set/i.test(String(bodyObj.text || ''));
        if (!isStopConfirm) {
          events.push('reminder_fetch_started');
          notifyReminderFetchStarted();
          await reminderFetchBarrier;
          events.push('reminder_fetch_finished');
        } else {
          events.push('stop_confirm_sent');
        }
      }
      return { ok: true, status: 200 };
    });
    vi.stubGlobal('fetch', spyOrder);

    const cronPromise = runDueCheckins({ DB: suspendCronLatchDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    await preLatchCommitted;

    let stopDone = false;
    const stopPromise = postInbound(
      { DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' },
      'evt_stop_drain_order_1',
      'STOP',
      '+15557650001',
    ).then((res) => {
      stopDone = true;
      events.push('stop_webhook_returned');
      return res;
    });

    await new Promise((r) => setTimeout(r, 45));
    // Revocation is durable immediately, while STOP confirmation SMS and 200 response wait for drain!
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');
    expect(stopDone).toBe(false);
    expect(events).not.toContain('stop_confirm_sent');

    // Resume preLatch -> cron starts its already-authorized reminder fetch; STOP STILL waits until reminder fetch finishes!
    releasePreLatchReturn();
    await reminderFetchStarted;
    await new Promise((r) => setTimeout(r, 35));
    expect(stopDone).toBe(false);
    expect(events).toEqual(['reminder_fetch_started']);

    // Finish reminder fetch -> clears 'inflight_user' -> STOP now sends optOutConfirmCopy() strictly AFTER reminder and returns 200!
    releaseReminderFetch();
    const [sCron, stopRes] = await Promise.all([cronPromise, stopPromise]);
    expect(sCron.sent).toBe(1);
    expect(stopRes.status).toBe(200);
    expect(await stopRes.json()).toEqual({ ok: true, action: 'opted_out' });
    expect(events).toEqual([
      'reminder_fetch_started',
      'reminder_fetch_finished',
      'stop_confirm_sent',
      'stop_webhook_returned',
    ]);

    // (b) When D1 marker reads fail during inbound STOP drain within the 15s window, STOP returns retryable 503 with ZERO premature confirmation SMS,
    // keeps status='revoked' durable, marks webhook_inbox status='failed', and a Telnyx retry once D1 recovers sends optOutConfirmCopy() and returns 200!
    db.sqlite.exec(`UPDATE contact_consent SET status = 'granted', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text'`);
    const simMs = Date.now();
    db.sqlite.prepare(
      `INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
       VALUES ('inflight_user', 'u1', 'inflight:stop-503', 1, ?)`
    ).run(new Date(simMs + 10_000).toISOString());

    const brokenDrainDb = {
      prepare(sql) {
        if (/FROM sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) {
          return { bind() { return { async first() { throw new Error('d1_stop_drain_down'); } }; } };
        }
        return db.prepare(sql);
      },
      batch: (stmts) => db.batch(stmts),
    };

    const spyFailClosed = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyFailClosed);

    const stop503 = await postInbound(
      { DB: brokenDrainDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1', __smsClockMs: () => simMs },
      'evt_stop_drain_503',
      'STOP',
      '+15557650001',
    );
    expect(stop503.status).toBe(503);
    expect(await stop503.json()).toMatchObject({ ok: false, error: 'opt_out_drain_unavailable', action: 'opted_out' });
    expect(telnyxCalls(spyFailClosed)).toHaveLength(0);
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');
    expect(db.sqlite.prepare(`SELECT status FROM webhook_inbox WHERE provider = 'telnyx' AND event_id = 'evt_stop_drain_503'`).get().status).toBe('failed');

    // Clear inflight marker and replay the exact same Telnyx event_id against healthy D1 -> reclaims 'failed' inbox row, sends confirmation once, marks 'completed'!
    db.sqlite.exec(`DELETE FROM sms_send_counters WHERE scope = 'inflight_user'`);
    const stopRetry200 = await postInbound(
      { DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' },
      'evt_stop_drain_503',
      'STOP',
      '+15557650001',
    );
    expect(stopRetry200.status).toBe(200);
    expect(await stopRetry200.json()).toEqual({ ok: true, action: 'opted_out' });
    expect(telnyxCalls(spyFailClosed)).toHaveLength(1);
    expect(db.sqlite.prepare(`SELECT status FROM webhook_inbox WHERE provider = 'telnyx' AND event_id = 'evt_stop_drain_503'`).get().status).toBe('completed');
  });

  it('P2: isolates preLatch COALESCE(commitment_checkins.last_error, "") = ? SQL pin by mutating last_error between readPostMeterState() and preLatch in both scheduled and escalation paths', async () => {
    const concurrentFrozenMarker = `__sms_attempt__:${JSON.stringify({
      key: 'fb-sched-0123456789abcdef0123456789abcdef0123456789abcdef',
      from: '+15550001111',
      to: '+15557650001',
      text: 'Frozen concurrent payload',
      scheduledFor: '2026-07-06T15:59:00.000Z',
      tries: 1,
    })}`;

    const makeMutateAfterPostMeterDb = (checkinIdToMutate, injectedLastError) => {
      let mutated = false;
      return {
        get didMutate() { return mutated; },
        prepare(sql) {
          const stmt = db.prepare(sql);
          if (/AS checkin_last_error[\s\S]*FROM users u[\s\S]*LEFT JOIN contact_consent c/i.test(sql)) {
            return {
              bind(...args) {
                const bound = stmt.bind(...args);
                return {
                  ...bound,
                  async first() {
                    const fresh = await bound.first();
                    // Right AFTER readPostMeterState() observes checkin_last_error === null and BEFORE preLatch DB.batch runs:
                    // mutate commitment_checkins.last_error directly in SQLite!
                    if (!mutated) {
                      db.sqlite
                        .prepare(`UPDATE commitment_checkins SET last_error = ? WHERE id = ?`)
                        .run(injectedLastError, checkinIdToMutate);
                      mutated = true;
                    }
                    return fresh;
                  },
                };
              },
            };
          }
          return stmt;
        },
        batch: (stmts) => db.batch(stmts),
      };
    };

    // (a) Scheduled path (checkins-cron.js:813): mutation between readPostMeterState and preLatch causes preLatch to match 0 rows and make 0 Telnyx calls!
    seedCm(db, { id: 'ci_pin_sched', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });
    const schedWrapDb = makeMutateAfterPostMeterDb('ci_pin_sched', concurrentFrozenMarker);
    const spySched = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spySched);

    const sSched = await runDueCheckins({ DB: schedWrapDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(schedWrapDb.didMutate).toBe(true);
    expect(sSched.sent).toBe(0);
    expect(sSched.superseded).toBe(1);
    expect(telnyxCalls(spySched)).toHaveLength(0);
    expect(db.sqlite.prepare(`SELECT last_error FROM commitment_checkins WHERE id = 'ci_pin_sched'`).get().last_error).toBe(concurrentFrozenMarker);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_send_counters WHERE scope = 'inflight_user'`).get().n).toBe(0);

    // (b) Escalation path (checkins-cron.js:831): mutation between readPostMeterState and preLatch causes preLatch to match 0 rows and make 0 Telnyx calls!
    db.sqlite.exec(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
      VALUES ('ci_pin_esc', 'cm1', 'u1', '2026-07-06T15:30:00.000Z', 'push', 'sent', '2026-07-06T15:30:00.000Z')`);
    const escWrapDb = makeMutateAfterPostMeterDb('ci_pin_esc', concurrentFrozenMarker);
    const spyEsc = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyEsc);

    const sEsc = await runEscalations({ DB: escWrapDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(escWrapDb.didMutate).toBe(true);
    expect(sEsc.escalated).toBe(0);
    expect(telnyxCalls(spyEsc)).toHaveLength(0);
    expect(db.sqlite.prepare(`SELECT last_error FROM commitment_checkins WHERE id = 'ci_pin_esc'`).get().last_error).toBe(concurrentFrozenMarker);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_send_counters WHERE scope = 'inflight_user'`).get().n).toBe(0);
  });

  it.each([
    ['phone/verify'],
    ['escalation:none'],
    ['consent:grant'],
    ['checkin:snooze-reschedule'],
    ['release:already-released'],
  ])('P2: route %s enforces drainInFlightSmsDispatches (fails closed 503 on marker read error and waits for active inflight_user marker)', async (routeKind) => {
    const secret = 's'.repeat(40);
    let lastOtp = null;
    const cHandlers = {};
    registerConsentRoutes(
      { get: (p, h) => { cHandlers['GET ' + p] = h; }, post: (p, h) => { cHandlers['POST ' + p] = h; } },
      {
        getAuthToken: () => 'tok',
        verifyToken: async () => ({ sub: 'u1' }),
        jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
        generateUUID: () => crypto.randomUUID(),
        sendVerificationSms: async (_env, _to, msg) => {
          const m = /(\d{6})/.exec(String(msg || ''));
          if (m) lastOtp = m[1];
          return true;
        },
      },
    );
    const accHandlers = {};
    registerAccountabilityRoutes(
      { get: (p, h) => { accHandlers['GET ' + p] = h; }, post: (p, h) => { accHandlers['POST ' + p] = h; } },
      {
        getAuthToken: () => 'tok',
        verifyToken: async () => ({ sub: 'u1' }),
        jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
        generateUUID: () => crypto.randomUUID(),
      },
    );

    const kv = makeKV();
    const prepareAttempt = async () => {
      db.sqlite.exec(`DELETE FROM commitment_checkins; DELETE FROM commitments; DELETE FROM sms_send_counters; DELETE FROM phone_verifications;`);
      db.sqlite.exec(`UPDATE users SET phone = '+15557650001', phone_verified_at = '2026-07-06 00:00:00' WHERE id = 'u1'`);
      if (routeKind === 'phone/verify') {
        lastOtp = null;
        const codeRes = await cHandlers['POST /api/consent/phone/code'](
          new Request('https://focusbro.net/api/consent/phone/code', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ phone: '+15557650777' }),
          }),
          { DB: db, RATE_LIMIT: kv, JWT_SECRET: secret },
        );
        expect(codeRes.status).toBe(200);
        expect(lastOtp).toMatch(/^\d{6}$/);
      } else if (routeKind === 'checkin:snooze-reschedule') {
        db.sqlite.prepare(
          `INSERT INTO commitments (id, user_id, title, start_at, checkin_at, channel, timezone, recurrence, status)
           VALUES ('cm_dr_4', 'u1', 'Drain snooze reschedule', '2026-07-06T16:00:00.000Z', '2026-07-06T16:00:00.000Z', 'text', 'UTC', 'none', 'active')`
        ).run();
        db.sqlite.prepare(
          `INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
           VALUES ('ci_dr_4', 'cm_dr_4', 'u1', '2026-07-06T16:00:00.000Z', 'text', 'sent', '2026-07-06T16:00:00.000Z')`
        ).run();
      } else if (routeKind === 'release:already-released') {
        db.sqlite.prepare(
          `INSERT INTO commitments (id, user_id, title, start_at, checkin_at, channel, timezone, recurrence, status)
           VALUES ('cm_dr_rel', 'u1', 'Already released word', '2026-07-06T16:00:00.000Z', '2026-07-06T16:00:00.000Z', 'text', 'UTC', 'none', 'released')`
        ).run();
      }
    };

    const invokeRoute = async (envArg) => {
      if (routeKind === 'phone/verify') {
        return cHandlers['POST /api/consent/phone/verify'](
          new Request('https://focusbro.net/api/consent/phone/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: lastOtp }),
          }),
          { RATE_LIMIT: kv, ...envArg },
        );
      }
      if (routeKind === 'escalation:none') {
        return cHandlers['POST /api/escalation'](
          new Request('https://focusbro.net/api/escalation', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ceiling: 'none' }),
          }),
          envArg,
        );
      }
      if (routeKind === 'consent:grant') {
        return cHandlers['POST /api/consent'](
          new Request('https://focusbro.net/api/consent', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              channel: 'text',
              agree: true,
              consent_version: CONSENT_VERSION,
              phone: '+15557650001',
              quiet_start: 22,
              quiet_end: 7,
              timezone: 'UTC',
            }),
          }),
          envArg,
        );
      }
      if (routeKind === 'release:already-released') {
        const req = new Request('https://focusbro.net/api/commitments/cm_dr_rel/release', { method: 'POST' });
        req.params = { id: 'cm_dr_rel' };
        return accHandlers['POST /api/commitments/:id/release'](req, envArg);
      }
      const req = new Request('https://focusbro.net/api/commitments/cm_dr_4/checkin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ outcome: 'reschedule', when_text: 'give me 20' }),
      });
      req.params = { id: 'cm_dr_4' };
      return accHandlers['POST /api/commitments/:id/checkin'](req, envArg);
    };

    // 1) Fail-closed HTTP 503 when marker read fails within window (immediately fails if drainInFlightSmsDispatches is removed from this route!)
    await prepareAttempt();
    const simMs = Date.now();
    db.sqlite.prepare(
      `INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
       VALUES ('inflight_user', 'u1', 'inflight:rt-503', 1, ?)`
    ).run(new Date(simMs + 10_000).toISOString());
    const brokenReadDb = {
      prepare(sql) {
        if (/FROM sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) {
          return { bind() { return { async first() { throw new Error('d1_marker_read_down'); } }; } };
        }
        return db.prepare(sql);
      },
      batch: (stmts) => db.batch(stmts),
    };
    const r503 = await invokeRoute({ DB: brokenReadDb, JWT_SECRET: secret, __smsClockMs: () => simMs });
    expect(r503.status).toBe(503);
    expect(await r503.json()).toMatchObject({ ok: false, error: 'opt_out_drain_unavailable' });

    // 2) Blocks while active 'inflight_user' marker exists on healthy D1, returning 200 only once cleared!
    await prepareAttempt();
    db.sqlite.prepare(
      `INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
       VALUES ('inflight_user', 'u1', 'inflight:rt-wait', 1, ?)`
    ).run(new Date(Date.now() + 10_000).toISOString());
    let done = false;
    const p = invokeRoute({ DB: db, JWT_SECRET: secret }).then((res) => { done = true; return res; });
    await new Promise((r) => setTimeout(r, 40));
    expect(done).toBe(false);
    db.sqlite.exec(`DELETE FROM sms_send_counters WHERE scope = 'inflight_user'`);
    const r200 = await p;
    expect(r200.status).toBe(200);
  });

  it('P1: POST /api/account/delete revokes consent before draining so zero new SMS can latch, waits for active inflight_user dispatches before returning 200, and returns retryable 503 with session intact on D1 drain read failure', async () => {
    const secret = 's'.repeat(40);
    const delHandlers = {};
    let cookieClearedCount = 0;
    registerAccountDeleteRoutes(
      { get: (p, h) => { delHandlers['GET ' + p] = h; }, post: (p, h) => { delHandlers['POST ' + p] = h; } },
      {
        getAuthToken: () => 'tok',
        verifyToken: async (_tok, _sec, envArg) => {
          const u = await envArg.DB.prepare(`SELECT id FROM users WHERE id = 'u1'`).first();
          return u ? { sub: 'u1' } : null;
        },
        jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
        responseWithCookie: (res, cookieStr) => {
          const headers = new Headers(res.headers);
          headers.set('Set-Cookie', cookieStr);
          return new Response(res.body, { status: res.status, headers });
        },
        expiredSessionCookie: () => {
          cookieClearedCount++;
          return '__Host-focusbro_session=; Max-Age=0; Path=/; HttpOnly; Secure';
        },
        scriptResponse: () => new Response(''),
      },
    );
    const callDelete = (envArg) => delHandlers['POST /api/account/delete'](
      new Request('https://focusbro.net/api/account/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://focusbro.net' },
        body: JSON.stringify({ confirm: 'DELETE' }),
      }),
      envArg,
    );

    // (a) Cron preLatch commits 'inflight_user' and stalls -> concurrent POST /api/account/delete immediately revokes contact_consent,
    // waits for the already-authorized reminder fetch to finish BEFORE completing deletion and returning 200!
    seedCm(db, { id: 'ci_acct_del_1', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });

    let notifyPreLatchCommitted;
    const preLatchCommitted = new Promise((r) => { notifyPreLatchCommitted = r; });
    let releasePreLatchReturn;
    const preLatchReturnBarrier = new Promise((r) => { releasePreLatchReturn = r; });

    let notifyFetchStarted;
    const fetchStarted = new Promise((r) => { notifyFetchStarted = r; });
    let releaseFetch;
    const fetchBarrier = new Promise((r) => { releaseFetch = r; });

    const suspendLatchDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const res = await db.batch(stmts);
        if (stmts.some((st) => /INSERT INTO sms_send_counters[\s\S]*'inflight_user'/i.test(String((st && st._sql) || '')))) {
          notifyPreLatchCommitted();
          await preLatchReturnBarrier;
        }
        return res;
      },
    };

    const events = [];
    const spyDelOrder = vi.fn(async (url) => {
      if (String(url).includes('telnyx.com')) {
        events.push('fetch_started');
        notifyFetchStarted();
        await fetchBarrier;
        events.push('fetch_finished');
      }
      return { ok: true, status: 200 };
    });
    vi.stubGlobal('fetch', spyDelOrder);

    const cronPromise = runDueCheckins({ DB: suspendLatchDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    await preLatchCommitted;

    let deleteDone = false;
    const deletePromise = callDelete({ DB: db, JWT_SECRET: secret }).then((res) => {
      deleteDone = true;
      events.push('delete_returned');
      return res;
    });

    await new Promise((r) => setTimeout(r, 45));
    // Atomic deleting_user lock is active in sms_send_counters so zero new SMS can latch, while account deletion blocks before returning 200!
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_send_counters WHERE scope = 'deleting_user' AND scope_key = 'u1'`).get().n).toBe(1);
    expect(deleteDone).toBe(false);
    expect(cookieClearedCount).toBe(0);

    releasePreLatchReturn();
    await fetchStarted;
    await new Promise((r) => setTimeout(r, 35));
    expect(deleteDone).toBe(false);

    releaseFetch();
    const [, delRes200] = await Promise.all([cronPromise, deletePromise]);
    expect(delRes200.status).toBe(200);
    expect(await delRes200.json()).toEqual({ deleted: true });
    expect(cookieClearedCount).toBe(1);
    expect(events).toEqual(['fetch_started', 'fetch_finished', 'delete_returned']);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM users WHERE id = 'u1'`).get().n).toBe(0);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_send_counters WHERE scope = 'inflight_user' AND scope_key = 'u1'`).get().n).toBe(0);

    // (b) When D1 marker reads fail during the 15s window, POST /api/account/delete revokes consent, returns 503 WITHOUT expiring cookie or deleting users,
    // and a retry once D1 recovers returns 200 { deleted: true } and wipes every trace of u1!
    db.sqlite.exec(`
      INSERT INTO users (id, email, password_hash, phone, phone_verified_at)
        VALUES ('u1', 'u1@example.com', 'h', '+15557650001', '2026-07-06 00:00:00');
      INSERT INTO contact_consent (id, user_id, channel, status, consent_text, consent_version, phone, timezone, granted_at)
        VALUES ('cc_del_retry', 'u1', 'text', 'granted', 'ok', '2026-12-08.1', '+15557650001', 'UTC', '2026-07-06T00:00:00.000Z');
    `);
    const simMs = Date.now();
    db.sqlite.prepare(
      `INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
       VALUES ('inflight_user', 'u1', 'inflight:acct-del-503', 1, ?)`
    ).run(new Date(simMs + 10_000).toISOString());

    const brokenDrainDb = {
      prepare(sql) {
        if (/FROM sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) {
          return { bind() { return { async first() { throw new Error('d1_del_drain_down'); } }; } };
        }
        return db.prepare(sql);
      },
      batch: (stmts) => db.batch(stmts),
    };

    cookieClearedCount = 0;
    const del503 = await callDelete({ DB: brokenDrainDb, JWT_SECRET: secret, __smsClockMs: () => simMs });
    expect(del503.status).toBe(503);
    expect(await del503.json()).toMatchObject({ code: 'opt_out_drain_unavailable' });
    expect(cookieClearedCount).toBe(0);
    // Consent is already revoked so zero new SMS can latch, while user & session stay intact for retry!
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM users WHERE id = 'u1'`).get().n).toBe(1);

    // Clear inflight marker and retry against healthy D1 -> completes cleanly with 200 and zero residual rows!
    db.sqlite.exec(`DELETE FROM sms_send_counters WHERE scope = 'inflight_user'`);
    const delRetry200 = await callDelete({ DB: db, JWT_SECRET: secret });
    expect(delRetry200.status).toBe(200);
    expect(await delRetry200.json()).toEqual({ deleted: true });
    expect(cookieClearedCount).toBe(1);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM users WHERE id = 'u1'`).get().n).toBe(0);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM contact_consent WHERE user_id = 'u1'`).get().n).toBe(0);
  });

  it('P1: pre-deploy tab omitting both consent_version and fresh_assent cannot undo an opt-out (returns 409, keeps status="revoked", and sends ZERO scheduled SMS)', async () => {
    const handlers = {};
    registerConsentRoutes(
      { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } },
      {
        getAuthToken: () => 'tok',
        verifyToken: async () => ({ sub: 'u1' }),
        jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
        generateUUID: () => crypto.randomUUID(),
      },
    );

    // Tab 1 opts out -> contact_consent.status becomes 'revoked'
    const optOutRes = await handlers['POST /api/consent/opt-out'](new Request('https://focusbro.net/api/consent/opt-out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'text' }),
    }), { DB: db, JWT_SECRET: 's'.repeat(40) });
    expect(optOutRes.status).toBe(200);
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');

    // Pre-deploy Tab 2 (Agree already checked before deploy; omits BOTH consent_version and fresh_assent!) tries to save quiet hours:
    const preDeployStaleRes = await handlers['POST /api/consent'](new Request('https://focusbro.net/api/consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: 'text',
        agree: true,
        phone: '+15557650001',
        quiet_start: 22,
        quiet_end: 7,
        timezone: 'UTC',
      }),
    }), { DB: db, JWT_SECRET: 's'.repeat(40) });
    expect(preDeployStaleRes.status).toBe(409);
    expect(await preDeployStaleRes.json()).toMatchObject({ needs_fresh_assent: true });
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');

    // Even if pre-deploy Tab 2 submitted a different phone while omitting fresh_assent, users.phone is NOT mutated and consent stays 'revoked'!
    const preDeployDiffPhoneRes = await handlers['POST /api/consent'](new Request('https://focusbro.net/api/consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: 'text',
        agree: true,
        phone: '+15557659999',
        timezone: 'UTC',
      }),
    }), { DB: db, JWT_SECRET: 's'.repeat(40) });
    expect(preDeployDiffPhoneRes.status).toBe(409);
    expect(db.sqlite.prepare(`SELECT phone FROM users WHERE id = 'u1'`).get().phone).toBe('+15557650001');
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');

    // Scheduled cron check-in sends ZERO Telnyx SMS!
    const keys = await realPushKeys();
    seedCm(db, { id: 'ci_predeploy_optout_0', ch: 'text', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });
    const spy0 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy0);
    await runDueCheckins({ DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spy0)).toHaveLength(0);

    // Explicit fresh_assent: true with assent_nonce + observed revoked_at re-enables SMS cleanly
    const observedRevAt = db.sqlite.prepare(`SELECT revoked_at FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().revoked_at;
    const freshRegrantRes = await handlers['POST /api/consent'](new Request('https://focusbro.net/api/consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: 'text',
        agree: true,
        consent_version: CONSENT_VERSION,
        fresh_assent: true,
        assent_nonce: 'asnt_predeploy_regrant_1',
        expected_revoked_at: observedRevAt,
        phone: '+15557650001',
        timezone: 'UTC',
      }),
    }), { DB: db, JWT_SECRET: 's'.repeat(40) });
    expect(freshRegrantRes.status).toBe(200);
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('granted');
  });

  it('P1: deleteAccount uses atomic deleting_user lock in sms_send_counters so Stage-3 failure NEVER overwrites a concurrent STOP and post-drain concurrent grants/cron sends are blocked until Stage 3 commits', async () => {
    const secret = 's'.repeat(40);
    const postInbound = makeInboundPoster();
    const cHandlers = {};
    registerConsentRoutes(
      { get: (p, h) => { cHandlers['GET ' + p] = h; }, post: (p, h) => { cHandlers['POST ' + p] = h; } },
      {
        getAuthToken: () => 'tok',
        verifyToken: async () => ({ sub: 'u1' }),
        jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
        generateUUID: () => crypto.randomUUID(),
      },
    );
    const delHandlers = {};
    registerAccountDeleteRoutes(
      { get: (p, h) => { delHandlers['GET ' + p] = h; }, post: (p, h) => { delHandlers['POST ' + p] = h; } },
      {
        getAuthToken: () => 'tok',
        verifyToken: async (_tok, _sec, envArg) => {
          const u = await envArg.DB.prepare(`SELECT id FROM users WHERE id = 'u1'`).first();
          return u ? { sub: 'u1' } : null;
        },
        jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
        responseWithCookie: (res, cookieStr) => {
          const headers = new Headers(res.headers);
          headers.set('Set-Cookie', cookieStr);
          return new Response(res.body, { status: res.status, headers });
        },
        expiredSessionCookie: () => '__Host-focusbro_session=; Max-Age=0; Path=/; HttpOnly; Secure',
        scriptResponse: () => new Response(''),
      },
    );
    const callDelete = (envArg) => delHandlers['POST /api/account/delete'](
      new Request('https://focusbro.net/api/account/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://focusbro.net' },
        body: JSON.stringify({ confirm: 'DELETE' }),
      }),
      envArg,
    );

    // (a) Concurrent STOP commits after Stage 1 starts, then Stage 3's final deletion batch fails:
    // contact_consent.status MUST remain 'revoked' (never restored to 'granted'!) and scheduled SMS sends ZERO texts!
    db.sqlite.exec(`CREATE TRIGGER fail_stage3_user_del BEFORE DELETE ON users BEGIN SELECT RAISE(ABORT, 'stage3_boom'); END;`);
    let notifyDrainStartedA;
    const drainStartedA = new Promise((r) => { notifyDrainStartedA = r; });
    let releaseDrainA;
    const drainBarrierA = new Promise((r) => { releaseDrainA = r; });

    const pauseInDrainDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/FROM sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async first() {
                  notifyDrainStartedA();
                  await drainBarrierA;
                  return bound.first();
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };

    const spyStopConfirm = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyStopConfirm);

    const delFailPromise = callDelete({ DB: pauseInDrainDb, JWT_SECRET: secret });
    await drainStartedA;

    // Inbound STOP commits while deleteAccount is in Stage 2!
    const stopRes = await postInbound(
      { DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' },
      'evt_stop_during_del_fail',
      'STOP',
      '+15557650001',
    );
    expect(stopRes.status).toBe(200);
    expect(db.sqlite.prepare(`SELECT status, revoke_source FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get()).toEqual({
      status: 'revoked',
      revoke_source: 'sms',
    });

    // Resume Stage 2 -> Stage 3 batch aborts with 500 -> STOP revocation MUST survive untouched!
    releaseDrainA();
    const delFailRes = await delFailPromise;
    expect(delFailRes.status).toBe(500);
    expect(db.sqlite.prepare(`SELECT status, revoke_source FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get()).toEqual({
      status: 'revoked',
      revoke_source: 'sms',
    });
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_send_counters WHERE scope = 'deleting_user' AND scope_key = 'u1'`).get().n).toBe(0);

    const keys = await realPushKeys();
    seedCm(db, { id: 'ci_after_del_stop', ch: 'text', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });
    const spyAfterStop = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyAfterStop);
    await runDueCheckins({ DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spyAfterStop)).toHaveLength(0);

    // (b) Drop trigger, re-grant u1, and pause right AFTER Stage 2 drain observes an empty queue and BEFORE Stage 3 DB.batch runs:
    // concurrent fresh grant (POST /api/consent fresh_assent:true), inbound START, and cron runDueCheckins MUST ALL be blocked by deleting_user!
    db.sqlite.exec(`DROP TRIGGER fail_stage3_user_del;`);
    db.sqlite.exec(`UPDATE contact_consent SET status = 'granted', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text'`);
    db.sqlite.exec(`DELETE FROM commitment_checkins; DELETE FROM commitments;`);
    seedCm(db, { id: 'ci_post_drain_gap', ch: 'text', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });

    let notifyBeforeStage3Batch;
    const beforeStage3Batch = new Promise((r) => { notifyBeforeStage3Batch = r; });
    let releaseStage3Batch;
    const stage3BatchBarrier = new Promise((r) => { releaseStage3Batch = r; });

    const pauseBeforeStage3Db = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        if (stmts.some((st) => /DELETE FROM users\b/i.test(String((st && st._sql) || '')))) {
          notifyBeforeStage3Batch();
          await stage3BatchBarrier;
        }
        return db.batch(stmts);
      },
    };

    const spyGap = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyGap);

    const delOkPromise = callDelete({ DB: pauseBeforeStage3Db, JWT_SECRET: secret });
    await beforeStage3Batch;

    // Drain has ALREADY finished, Stage 3 DB.batch has NOT run yet:
    // 1) Concurrent fresh POST /api/consent (fresh_assent: true) is rejected with 409!
    const concurrentGrantRes = await cHandlers['POST /api/consent'](new Request('https://focusbro.net/api/consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: 'text',
        agree: true,
        consent_version: CONSENT_VERSION,
        fresh_assent: true,
        phone: '+15557650001',
        timezone: 'UTC',
      }),
    }), { DB: db, JWT_SECRET: secret });
    expect(concurrentGrantRes.status).toBe(409);

    // 2) Concurrent cron tick runDueCheckins AND conversational sendSms see deleting_user and make ZERO Telnyx calls!
    const sGapCron = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(sGapCron.sent).toBe(0);
    expect(
      await sendSms({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, '+15557650001', 'Reply during delete', undefined, { scopeKey: 'u1' }),
    ).toBe(false);
    expect(telnyxCalls(spyGap)).toHaveLength(0);

    // 3) Concurrent inbound START on a revoked row is also blocked by deleting_user (never re-enables consent or sends opt-in SMS!)
    db.sqlite.exec(`UPDATE contact_consent SET status = 'revoked' WHERE user_id = 'u1' AND channel = 'text'`);
    const startDuringDel = await postInbound(
      { DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' },
      'evt_start_during_del',
      'START',
      '+15557650001',
    );
    expect(startDuringDel.status).toBe(200);
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');
    expect(telnyxCalls(spyGap)).toHaveLength(0);

    // 4) Resume Stage 3 DB.batch -> completes cleanly with 200 and leaves ZERO rows for u1!
    releaseStage3Batch();
    const delOkRes = await delOkPromise;
    expect(delOkRes.status).toBe(200);
    expect(await delOkRes.json()).toEqual({ deleted: true });
    expect(telnyxCalls(spyGap)).toHaveLength(0);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM users WHERE id = 'u1'`).get().n).toBe(0);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_send_counters WHERE scope_key = 'u1'`).get().n).toBe(0);
  });

  it('P2: isolates Stage-3 sms_send_counters marker cleanup by seeding expired inflight_user and stale deleting_user rows not cleared by send finally or drain', async () => {
    const secret = 's'.repeat(40);
    const delHandlers = {};
    registerAccountDeleteRoutes(
      { get: (p, h) => { delHandlers['GET ' + p] = h; }, post: (p, h) => { delHandlers['POST ' + p] = h; } },
      {
        getAuthToken: () => 'tok',
        verifyToken: async () => ({ sub: 'u1' }),
        jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
        responseWithCookie: (res) => res,
        expiredSessionCookie: () => '',
        scriptResponse: () => new Response(''),
      },
    );

    // Seed expired inflight_user and stale deleting_user rows in the past so drainInFlightSmsDispatches returns immediately
    // without touching them, and no deliverText/sendSms finally block runs to delete them: ONLY Stage 3 buildDeletionStatements can remove them!
    db.sqlite.prepare(
      `INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
       VALUES ('inflight_user', 'u1', 'inflight:expired-orphan', 1, '2026-01-01T00:00:00.000Z'),
              ('deleting_user', 'u1', 'stale-lock', 1, '2026-01-01T00:00:00.000Z')`
    ).run();
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_send_counters WHERE scope_key = 'u1'`).get().n).toBe(2);

    const delRes = await delHandlers['POST /api/account/delete'](
      new Request('https://focusbro.net/api/account/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://focusbro.net' },
        body: JSON.stringify({ confirm: 'DELETE' }),
      }),
      { DB: db, JWT_SECRET: secret },
    );
    expect(delRes.status).toBe(200);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_send_counters WHERE scope_key = 'u1'`).get().n).toBe(0);
  });

  it('P1: per-invocation deleteLockId isolates concurrent deleteAccount calls when one fails Stage 3, and Stage 3 refuses (503) if stalled past its 60s lock expiry or if an inflight_user row appears', async () => {
    const secret = 's'.repeat(40);
    const cHandlers = {};
    registerConsentRoutes(
      { get: (p, h) => { cHandlers['GET ' + p] = h; }, post: (p, h) => { cHandlers['POST ' + p] = h; } },
      {
        getAuthToken: () => 'tok',
        verifyToken: async () => ({ sub: 'u1' }),
        jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
        generateUUID: () => crypto.randomUUID(),
      },
    );
    const delHandlers = {};
    registerAccountDeleteRoutes(
      { get: (p, h) => { delHandlers['GET ' + p] = h; }, post: (p, h) => { delHandlers['POST ' + p] = h; } },
      {
        getAuthToken: () => 'tok',
        verifyToken: async (_tok, _sec, envArg) => {
          const u = await envArg.DB.prepare(`SELECT id FROM users WHERE id = 'u1'`).first();
          return u ? { sub: 'u1' } : null;
        },
        jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
        responseWithCookie: (res) => res,
        expiredSessionCookie: () => '',
        scriptResponse: () => new Response(''),
      },
    );
    const callDelete = (envArg) => delHandlers['POST /api/account/delete'](
      new Request('https://focusbro.net/api/account/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://focusbro.net' },
        body: JSON.stringify({ confirm: 'DELETE' }),
      }),
      envArg,
    );

    // (a) Concurrent Deleter A and Deleter B:
    // B finishes Stage 2 drain and pauses right before Stage 3 DB.batch;
    // A enters Stage 3 DB.batch, hits a transient batch error, and cleans up A's lock row in catch!
    // B's distinct deleteLockId MUST remain active so cron & grant stay blocked while B is paused, and B's Stage 3 succeeds cleanly!
    seedCm(db, { id: 'ci_conc_del_ab', ch: 'text', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });

    let notifyBPaused;
    const bPaused = new Promise((r) => { notifyBPaused = r; });
    let releaseB;
    const bBarrier = new Promise((r) => { releaseB = r; });

    const makeDelDb = (mode) => ({
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        const isStage3 = stmts.some((st) => /DELETE FROM users\b/i.test(String((st && st._sql) || '')));
        if (isStage3 && mode === 'B') {
          notifyBPaused();
          await bBarrier;
        }
        if (isStage3 && mode === 'A') {
          throw new Error('deleter_a_transient_batch_fail');
        }
        return db.batch(stmts);
      },
    });

    const delBPromise = callDelete({ DB: makeDelDb('B'), JWT_SECRET: secret });
    await bPaused;

    const delARes = await callDelete({ DB: makeDelDb('A'), JWT_SECRET: secret });
    expect(delARes.status).toBe(500);

    // B's lock MUST still be present in sms_send_counters!
    expect(
      db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_send_counters WHERE scope = 'deleting_user' AND scope_key = 'u1'`).get().n,
    ).toBe(1);

    // Concurrent cron tick & fresh grant while B is still paused before Stage 3 MUST be blocked (0 Telnyx calls, 409 on grant)!
    const spyWhileBPaused = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyWhileBPaused);
    const sCronDuringB = await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(sCronDuringB.sent).toBe(0);
    expect(telnyxCalls(spyWhileBPaused)).toHaveLength(0);

    const grantDuringB = await cHandlers['POST /api/consent'](new Request('https://focusbro.net/api/consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: 'text',
        agree: true,
        consent_version: CONSENT_VERSION,
        fresh_assent: true,
        phone: '+15557650001',
        timezone: 'UTC',
      }),
    }), { DB: db, JWT_SECRET: secret });
    expect(grantDuringB.status).toBe(409);

    releaseB();
    const delBRes = await delBPromise;
    expect(delBRes.status).toBe(200);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM users WHERE id = 'u1'`).get().n).toBe(0);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_send_counters WHERE scope_key = 'u1'`).get().n).toBe(0);

    // (b) Single deleteAccount stalled past 60s lock expiry after Stage 2 drain refuses Stage 3 with 503 and one-way revokes contact_consent!
    db.sqlite.exec(`
      INSERT INTO users (id, email, password_hash, phone, phone_verified_at)
        VALUES ('u1', 'u1@example.com', 'h', '+15557650001', '2026-07-06 00:00:00');
      INSERT INTO contact_consent (id, user_id, channel, status, consent_text, consent_version, phone, timezone, granted_at)
        VALUES ('cc_stall_60s', 'u1', 'text', 'granted', 'ok', '2026-12-08.1', '+15557650001', 'UTC', '2026-07-06T00:00:00.000Z');
    `);
    let simClockMs = Date.parse(DAYTIME);
    const stallPastLockDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/FROM sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async first() {
                  const res = await bound.first();
                  // Simulate a 61-second Worker stall after drain returns and before Stage 3 executes!
                  simClockMs += 61_000;
                  return res;
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };

    const stalledRes = await callDelete({ DB: stallPastLockDb, JWT_SECRET: secret, __smsClockMs: () => simClockMs });
    expect(stalledRes.status).toBe(503);
    expect(await stalledRes.json()).toMatchObject({ code: 'opt_out_drain_unavailable' });
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM users WHERE id = 'u1'`).get().n).toBe(1);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_send_counters WHERE scope = 'deleting_user' AND scope_key = 'u1'`).get().n).toBe(0);

    // (c) Direct isolation of Stage-3 SQLite atomic batch fence: even when Worker clock check passes (< 58s),
    // if an active inflight_user marker exists when DB.batch executes in SQLite, the batch aborts with 503 and rolls back users deletion!
    db.sqlite.exec(`UPDATE contact_consent SET status = 'granted', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text'`);
    const fenceClockMs = Date.parse(DAYTIME);
    const injectInflightAtBatchDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        if (stmts.some((st) => /DELETE FROM users\b/i.test(String((st && st._sql) || '')))) {
          db.sqlite
            .prepare(`INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at) VALUES ('inflight_user', 'u1', 'inflight:race-at-batch', 1, ?)`)
            .run(new Date(fenceClockMs + 10_000).toISOString());
        }
        return db.batch(stmts);
      },
    };
    const fenceAbortRes = await callDelete({ DB: injectInflightAtBatchDb, JWT_SECRET: secret, __smsClockMs: () => fenceClockMs });
    expect(fenceAbortRes.status).toBe(503);
    expect(await fenceAbortRes.json()).toMatchObject({ code: 'opt_out_drain_unavailable' });
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM users WHERE id = 'u1'`).get().n).toBe(1);
    db.sqlite.exec(`DELETE FROM sms_send_counters WHERE scope = 'inflight_user'`);
  });

  it('P1: sendOtpSms registers an atomic inflight_user marker guarded against deleting_user + users existence so deleteAccount drains in-flight OTPs and blocks new/post-delete OTP dispatches', async () => {
    const secret = 's'.repeat(40);
    const delHandlers = {};
    registerAccountDeleteRoutes(
      { get: (p, h) => { delHandlers['GET ' + p] = h; }, post: (p, h) => { delHandlers['POST ' + p] = h; } },
      {
        getAuthToken: () => 'tok',
        verifyToken: async (_tok, _sec, envArg) => {
          const u = await envArg.DB.prepare(`SELECT id FROM users WHERE id = 'u1'`).first();
          return u ? { sub: 'u1' } : null;
        },
        jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
        responseWithCookie: (res) => res,
        expiredSessionCookie: () => '',
        scriptResponse: () => new Response(''),
      },
    );
    const callDelete = (envArg) => delHandlers['POST /api/account/delete'](
      new Request('https://focusbro.net/api/account/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://focusbro.net' },
        body: JSON.stringify({ confirm: 'DELETE' }),
      }),
      envArg,
    );

    // (a) OTP sendOtpSms commits 'inflight_user' and stalls before fetch -> concurrent POST /api/account/delete blocks until OTP fetch settles!
    let notifyOtpLatched;
    const otpLatched = new Promise((r) => { notifyOtpLatched = r; });
    let releaseOtpLatch;
    const otpLatchBarrier = new Promise((r) => { releaseOtpLatch = r; });

    let notifyOtpFetchStarted;
    const otpFetchStarted = new Promise((r) => { notifyOtpFetchStarted = r; });
    let releaseOtpFetch;
    const otpFetchBarrier = new Promise((r) => { releaseOtpFetch = r; });

    const suspendOtpDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/INSERT INTO sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async run() {
                  const res = await bound.run();
                  notifyOtpLatched();
                  await otpLatchBarrier;
                  return res;
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };

    const events = [];
    const spyOtp = vi.fn(async (url) => {
      if (String(url).includes('telnyx.com')) {
        events.push('otp_fetch_started');
        notifyOtpFetchStarted();
        await otpFetchBarrier;
        events.push('otp_fetch_finished');
      }
      return { ok: true, status: 200 };
    });
    vi.stubGlobal('fetch', spyOtp);

    const otpPromise = sendOtpSms(
      { DB: suspendOtpDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '0' },
      '+15557650777',
      'FocusBro: Your code is 445566.',
      undefined,
      { scopeKey: 'u1', nowISO: DAYTIME },
    );

    await Promise.race([
      otpLatched,
      new Promise((_, rej) => setTimeout(() => rej(new Error('sendOtpSms bypassed inflight_user latch')), 400)),
    ]);

    let delDone = false;
    const delPromise = callDelete({ DB: db, JWT_SECRET: secret }).then((res) => {
      delDone = true;
      events.push('delete_returned');
      return res;
    });

    await new Promise((r) => setTimeout(r, 45));
    expect(delDone).toBe(false);

    releaseOtpLatch();
    await otpFetchStarted;
    await new Promise((r) => setTimeout(r, 35));
    expect(delDone).toBe(false);

    releaseOtpFetch();
    const [otpOk, delRes] = await Promise.all([otpPromise, delPromise]);
    expect(otpOk).toBe(true);
    expect(delRes.status).toBe(200);
    expect(events).toEqual(['otp_fetch_started', 'otp_fetch_finished', 'delete_returned']);

    // (b) After u1 is deleted (0 rows in users & 0 deleting_user rows), a late/stalled sendOtpSms for scopeKey='u1' makes ZERO Telnyx calls!
    const spyAfterDel = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyAfterDel);
    expect(
      await sendOtpSms({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '0' }, '+15557650777', 'FocusBro: Your code is 998877.', undefined, { scopeKey: 'u1', nowISO: DAYTIME }),
    ).toBe(false);
    expect(telnyxCalls(spyAfterDel)).toHaveLength(0);

    // (c) Isolate OTP remaining-budget deadline expiry check (consent.js:605):
    // POST /api/consent/phone/code commits its 'inflight_user' marker, then its D1 RPC response stalls +16s past marker expiry
    // while POST /api/account/delete sees the expired marker and completes (200). When the stalled OTP D1 response finally
    // returns changes:1 to sendSms, sendSms MUST abort on fetchTimeoutMs < SMS_MIN_FETCH_BUDGET_MS with ZERO Telnyx calls!
    db.sqlite.exec(`INSERT INTO users (id, email, password_hash) VALUES ('u1', 'u1@example.com', 'h')`);
    const cHandlers = {};
    registerConsentRoutes(
      { get: (p, h) => { cHandlers['GET ' + p] = h; }, post: (p, h) => { cHandlers['POST ' + p] = h; } },
      {
        getAuthToken: () => 'tok',
        verifyToken: async () => ({ sub: 'u1' }),
        jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
        generateUUID: () => crypto.randomUUID(),
      },
    );

    let simOtpClockMs = Date.parse(DAYTIME);
    let notifyOtpExpiredLatchCommitted;
    const otpExpiredLatchCommitted = new Promise((r) => { notifyOtpExpiredLatchCommitted = r; });
    let releaseOtpExpiredLatch;
    const otpExpiredLatchBarrier = new Promise((r) => { releaseOtpExpiredLatch = r; });

    const stallOtpPastDeadlineDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (/INSERT INTO sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) {
          return {
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async run() {
                  const res = await bound.run();
                  notifyOtpExpiredLatchCommitted();
                  await otpExpiredLatchBarrier;
                  return res;
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (stmts) => db.batch(stmts),
    };

    const spyExpiredOtp = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyExpiredOtp);
    const kv = makeKV();

    const otpCodeReqPromise = cHandlers['POST /api/consent/phone/code'](
      new Request('https://focusbro.net/api/consent/phone/code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: '+15557650778' }),
      }),
      {
        DB: stallOtpPastDeadlineDb,
        RATE_LIMIT: kv,
        JWT_SECRET: secret,
        ...TELNYX_BASE,
        SMS_OUTBOUND_ENABLED: '0',
        __smsClockMs: () => simOtpClockMs,
      },
    );

    await otpExpiredLatchCommitted;

    // Advance dispatch clock +16s past the 15s marker expiry -> concurrent deleteAccount drains immediately and deletes u1 (200)!
    simOtpClockMs += 16_000;
    const delDuringStalledOtp = await callDelete({
      DB: db,
      JWT_SECRET: secret,
      __smsClockMs: () => simOtpClockMs,
    });
    expect(delDuringStalledOtp.status).toBe(200);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM users WHERE id = 'u1'`).get().n).toBe(0);

    // Resume stalled OTP D1 response -> ins.meta.changes === 1, so ONLY remaining-budget check stops Telnyx fetch!
    releaseOtpExpiredLatch();
    const expiredOtpRes = await otpCodeReqPromise;
    expect(expiredOtpRes.status).toBe(503);
    expect(telnyxCalls(spyExpiredOtp)).toHaveLength(0);
  });

  it('P1: Stage-3 DB.batch Statement #0 enforces SQLite execution-time clock non-expiry when D1 executes the batch after the deleting_user lock expires past Worker pre-batch check', async () => {
    const secret = 's'.repeat(40);
    const delHandlers = {};
    registerAccountDeleteRoutes(
      { get: (p, h) => { delHandlers['GET ' + p] = h; }, post: (p, h) => { delHandlers['POST ' + p] = h; } },
      {
        getAuthToken: () => 'tok',
        verifyToken: async (_tok, _sec, envArg) => {
          const u = await envArg.DB.prepare(`SELECT id FROM users WHERE id = 'u1'`).first();
          return u ? { sub: 'u1' } : null;
        },
        jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
        responseWithCookie: (res) => res,
        expiredSessionCookie: () => '',
        scriptResponse: () => new Response(''),
      },
    );

    // Real wall-clock run (NO __smsClockMs override!):
    // Worker passes its JS pre-batch check (stage3NowMs < lockUntilMs - 2000).
    // Before D1 executes DB.batch, simulate a 61s transit stall where the deleting_user lock's updated_at
    // is STILL > stage3NowISO (bound by Worker before transit), yet < SQLite's own strftime('%Y-%m-%dT%H:%M:%fZ', 'now') at execution time!
    const delayedBatchExecDb = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        Object.defineProperty(stmt, '_sql', { value: sql });
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          Object.defineProperty(bound, '_sql', { value: sql });
          return bound;
        };
        return stmt;
      },
      async batch(stmts) {
        if (stmts.some((st) => /DELETE FROM users\b/i.test(String((st && st._sql) || '')))) {
          // Set lock expiry to SQLite 'now' + 25ms (> Worker's bound stage3NowISO!), then wait 55ms so SQLite 'now' passes it!
          db.sqlite
            .prepare(
              `UPDATE sms_send_counters
                  SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+0.025 seconds')
                WHERE scope = 'deleting_user' AND scope_key = 'u1'`
            )
            .run();
          await new Promise((r) => setTimeout(r, 55));
        }
        return db.batch(stmts);
      },
    };

    const res = await delHandlers['POST /api/account/delete'](
      new Request('https://focusbro.net/api/account/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://focusbro.net' },
        body: JSON.stringify({ confirm: 'DELETE' }),
      }),
      { DB: delayedBatchExecDb, JWT_SECRET: secret },
    );

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'opt_out_drain_unavailable' });
    // Account was NOT deleted while lock was expired, and contact_consent was one-way revoked!
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM users WHERE id = 'u1'`).get().n).toBe(1);
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');
  });

  it('P1: POST /api/consent enforces single-use assent_nonce so a duplicate in-flight fresh_assent request cannot restore consent after an intervening STOP (and deleteAccount cleans up assent_nonce rows)', async () => {
    const secret = 's'.repeat(40);
    const postInbound = makeInboundPoster();
    const handlers = {};
    registerConsentRoutes(
      { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } },
      {
        getAuthToken: () => 'tok',
        verifyToken: async () => ({ sub: 'u1' }),
        jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
        generateUUID: () => crypto.randomUUID(),
      },
    );

    // Start from opted-out state
    const initialRevAt = '2026-07-06T15:00:00.000111222Z';
    db.sqlite.prepare(`UPDATE contact_consent SET status = 'revoked', revoke_source = 'user', revoked_at = ? WHERE user_id = 'u1' AND channel = 'text'`).run(initialRevAt);

    const sharedPayload = JSON.stringify({
      channel: 'text',
      agree: true,
      consent_version: CONSENT_VERSION,
      fresh_assent: true,
      assent_nonce: 'asnt_click_once_999',
      expected_revoked_at: initialRevAt,
      phone: '+15557650001',
      timezone: 'UTC',
    });

    // 1) Request #1 with assent_nonce grants consent
    const r1 = await handlers['POST /api/consent'](
      new Request('https://focusbro.net/api/consent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: sharedPayload,
      }),
      { DB: db, JWT_SECRET: secret },
    );
    expect(r1.status).toBe(200);
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('granted');

    // 2) Intervening inbound STOP revokes consent!
    const spyStop = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyStop);
    const stopRes = await postInbound({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_stop_between_dups', 'STOP', '+15557650001');
    expect(stopRes.status).toBe(200);
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');

    // 3a) Duplicate Request #2 carrying the SAME assent_nonce AND original expected_revoked_at arrives afterwards -> 409!
    const r2 = await handlers['POST /api/consent'](
      new Request('https://focusbro.net/api/consent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: sharedPayload,
      }),
      { DB: db, JWT_SECRET: secret },
    );
    expect(r2.status).toBe(409);
    expect(await r2.json()).toMatchObject({ needs_fresh_assent: true });
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');

    // 3b) Isolate the assent_nonce single-use rail: replay the ALREADY-CONSUMED assent_nonce while supplying
    // the CURRENT post-STOP revoked_at as expected_revoked_at -> MUST STILL fail closed with 409 on nonce reuse alone!
    const postStopRevAt = db.sqlite.prepare(`SELECT revoked_at FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().revoked_at;
    expect(postStopRevAt).toBeTruthy();
    expect(postStopRevAt).not.toBe(initialRevAt);
    const r2IsolatedNonce = await handlers['POST /api/consent'](
      new Request('https://focusbro.net/api/consent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'text',
          agree: true,
          consent_version: CONSENT_VERSION,
          fresh_assent: true,
          assent_nonce: 'asnt_click_once_999',
          expected_revoked_at: postStopRevAt,
          phone: '+15557650001',
          timezone: 'UTC',
        }),
      }),
      { DB: db, JWT_SECRET: secret },
    );
    expect(r2IsolatedNonce.status).toBe(409);
    expect(await r2IsolatedNonce.json()).toMatchObject({ needs_fresh_assent: true, revoked_at: postStopRevAt });
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');

    const keys = await realPushKeys();
    seedCm(db, { id: 'ci_dup_nonce_blocked', ch: 'text', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });
    const spyCron = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyCron);
    await runDueCheckins({ DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spyCron)).toHaveLength(0);

    // 4) Malformed assent_nonce returns 400
    const badNonceRes = await handlers['POST /api/consent'](
      new Request('https://focusbro.net/api/consent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'text',
          agree: true,
          consent_version: CONSENT_VERSION,
          fresh_assent: true,
          assent_nonce: 'bad nonce with spaces!',
          phone: '+15557650001',
          timezone: 'UTC',
        }),
      }),
      { DB: db, JWT_SECRET: secret },
    );
    expect(badNonceRes.status).toBe(400);

    // 5) deleteAccount wipes assent_nonce rows alongside all other user rows (0 cells carrying u1)
    await deleteAccount({ DB: db, JWT_SECRET: secret }, 'u1');
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM sms_send_counters WHERE scope_key = 'u1'`).get().n).toBe(0);
  });

  it('P1: delayed first fresh Save before D1 batch cannot undo an intervening STOP (0-row, granted, or revoked start), and nonce-less fresh_assent cannot re-grant a revoked row', async () => {
    const secret = 's'.repeat(40);
    const postInbound = makeInboundPoster();
    const handlers = {};
    registerConsentRoutes(
      { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } },
      {
        getAuthToken: () => 'tok',
        verifyToken: async () => ({ sub: 'u1' }),
        jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
        generateUUID: () => crypto.randomUUID(),
      },
    );

    // Sub-case A: Brand-new verified user with ZERO contact_consent rows yet!
    db.sqlite.exec(`DELETE FROM contact_consent WHERE user_id = 'u1'`);
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM contact_consent WHERE user_id = 'u1'`).get().n).toBe(0);

    let notifySavePausedBeforeBatch;
    const savePausedBeforeBatch = new Promise((r) => { notifySavePausedBeforeBatch = r; });
    let resumeSaveBatch;
    const saveBatchBarrier = new Promise((r) => { resumeSaveBatch = r; });
    let pauseNextBatch = true;
    const wrappedDb = {
      prepare: (sql) => db.prepare(sql),
      async batch(stmts) {
        if (pauseNextBatch) {
          pauseNextBatch = false;
          notifySavePausedBeforeBatch();
          await saveBatchBarrier;
        }
        return db.batch(stmts);
      },
    };

    // 1) User's VERY FIRST fresh Save (unused assent_nonce, expected_revoked_at: null) pauses right before D1 batch
    const delayedFirstSavePromise = handlers['POST /api/consent'](
      new Request('https://focusbro.net/api/consent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'text',
          agree: true,
          consent_version: CONSENT_VERSION,
          fresh_assent: true,
          assent_nonce: 'asnt_first_save_before_stop_1',
          expected_revoked_at: null,
          phone: '+15557650001',
          timezone: 'UTC',
        }),
      }),
      { DB: wrappedDb, JWT_SECRET: secret },
    );
    await savePausedBeforeBatch;

    // 2) Inbound STOP arrives while first Save is paused before D1 batch!
    const spyStop1 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyStop1);
    const stopRes1 = await postInbound({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_stop_vs_first_save_1', 'STOP', '+15557650001');
    expect(stopRes1.status).toBe(200);
    const afterStop1 = db.sqlite.prepare(`SELECT status, revoked_at FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get();
    expect(afterStop1).toMatchObject({ status: 'revoked' });
    expect(afterStop1.revoked_at).toBeTruthy();

    // 3) Resume delayed first Save -> MUST reject with 409 needs_fresh_assent, keep status = 'revoked', and make 0 check-ins eligible!
    resumeSaveBatch();
    const delayedFirstSaveRes = await delayedFirstSavePromise;
    expect(delayedFirstSaveRes.status).toBe(409);
    const delayedFirstSaveBody = await delayedFirstSaveRes.json();
    expect(delayedFirstSaveBody).toMatchObject({
      needs_fresh_assent: true,
      revoked_at: afterStop1.revoked_at,
    });
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');

    const keys = await realPushKeys();
    seedCm(db, { id: 'ci_delayed_first_save_blocked', ch: 'text', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });
    const spyCron1 = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyCron1);
    await runDueCheckins({ DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spyCron1)).toHaveLength(0);

    // Sub-case B: Delayed re-grant Save observing prior revoked_at T1 cannot overwrite a newer STOP T2!
    let notifyRegrantPaused;
    const regrantPaused = new Promise((r) => { notifyRegrantPaused = r; });
    let resumeRegrantBatch;
    const regrantBarrier = new Promise((r) => { resumeRegrantBatch = r; });
    let pauseRegrant = true;
    const wrappedDb2 = {
      prepare: (sql) => db.prepare(sql),
      async batch(stmts) {
        if (pauseRegrant) {
          pauseRegrant = false;
          notifyRegrantPaused();
          await regrantBarrier;
        }
        return db.batch(stmts);
      },
    };
    const delayedRegrantPromise = handlers['POST /api/consent'](
      new Request('https://focusbro.net/api/consent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'text',
          agree: true,
          consent_version: CONSENT_VERSION,
          fresh_assent: true,
          assent_nonce: 'asnt_regrant_before_second_stop_2',
          expected_revoked_at: afterStop1.revoked_at,
          phone: '+15557650001',
          timezone: 'UTC',
        }),
      }),
      { DB: wrappedDb2, JWT_SECRET: secret },
    );
    await regrantPaused;

    // Intervening STOP #2 stamps a strictly distinct revoked_at T2 !== T1
    const stopRes2 = await postInbound({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_stop_vs_regrant_2', 'STOP', '+15557650001');
    expect(stopRes2.status).toBe(200);
    const afterStop2 = db.sqlite.prepare(`SELECT status, revoked_at FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get();
    expect(afterStop2.revoked_at).not.toBe(afterStop1.revoked_at);

    resumeRegrantBatch();
    const delayedRegrantRes = await delayedRegrantPromise;
    expect(delayedRegrantRes.status).toBe(409);
    expect(await delayedRegrantRes.json()).toMatchObject({
      needs_fresh_assent: true,
      revoked_at: afterStop2.revoked_at,
    });
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');

    // Sub-case C: Nonce-less fresh_assent: true request (even with matching expected_revoked_at!) is rejected with 409!
    const noncelessRes = await handlers['POST /api/consent'](
      new Request('https://focusbro.net/api/consent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'text',
          agree: true,
          consent_version: CONSENT_VERSION,
          fresh_assent: true,
          expected_revoked_at: afterStop2.revoked_at,
          phone: '+15557650001',
          timezone: 'UTC',
        }),
      }),
      { DB: db, JWT_SECRET: secret },
    );
    expect(noncelessRes.status).toBe(409);
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');

    // Malformed expected_revoked_at returns 400
    const badExpectedRes = await handlers['POST /api/consent'](
      new Request('https://focusbro.net/api/consent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'text',
          agree: true,
          consent_version: CONSENT_VERSION,
          fresh_assent: true,
          assent_nonce: 'asnt_valid_nonce_bad_rev_3',
          expected_revoked_at: 12345,
          phone: '+15557650001',
          timezone: 'UTC',
        }),
      }),
      { DB: db, JWT_SECRET: secret },
    );
    expect(badExpectedRes.status).toBe(400);

    // Fresh post-STOP#2 assent with unused assent_nonce + matching afterStop2.revoked_at succeeds cleanly!
    const validPostStopRes = await handlers['POST /api/consent'](
      new Request('https://focusbro.net/api/consent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'text',
          agree: true,
          consent_version: CONSENT_VERSION,
          fresh_assent: true,
          assent_nonce: 'asnt_fresh_post_stop2_4',
          expected_revoked_at: afterStop2.revoked_at,
          phone: '+15557650001',
          timezone: 'UTC',
        }),
      }),
      { DB: db, JWT_SECRET: secret },
    );
    expect(validPostStopRes.status).toBe(200);
    expect(db.sqlite.prepare(`SELECT status, revoked_at FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get()).toEqual({
      status: 'granted',
      revoked_at: null,
    });
  });

  it('P1: conversational YES reply after STOP never re-grants consent or triggers opt-in SMS, whereas START explicitly opts back in', async () => {
    const postInbound = makeInboundPoster();
    const keys = await realPushKeys();
    seedCm(db, { id: 'ci_yes_after_stop_1', ch: 'text', start: '2026-07-06T15:50:00.000Z', sched: '2026-07-06T15:50:00.000Z' });
    db.sqlite.exec(`UPDATE commitment_checkins SET status = 'sent', delivered_at = '2026-07-06T15:50:00.000Z' WHERE id = 'ci_yes_after_stop_1'`);

    // 1) User texts STOP -> opted out + 1 opt-out confirmation SMS
    const spyStop = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyStop);
    const stopRes = await postInbound({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_yes_stop_1', 'STOP', '+15557650001');
    expect(stopRes.status).toBe(200);
    expect(await stopRes.json()).toMatchObject({ ok: true, action: 'opted_out' });
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');

    // 2) User replies "YES" (and "yes.") to the earlier check-in -> MUST NOT re-grant consent, MUST send 0 SMS, and next check-in sends 0 SMS!
    const spyYes = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyYes);
    const yesRes = await postInbound({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_yes_after_stop_2', 'YES', '+15557650001');
    expect(yesRes.status).toBe(200);
    expect(await yesRes.json()).toEqual({ ok: true, ignored: 'no_active_consent' });
    const yesDotRes = await postInbound({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_yes_dot_after_stop_3', 'yes.', '+15557650001');
    expect(await yesDotRes.json()).toEqual({ ok: true, ignored: 'no_active_consent' });
    expect(telnyxCalls(spyYes)).toHaveLength(0);
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');
    expect(db.sqlite.prepare(`SELECT status FROM commitment_checkins WHERE id = 'ci_yes_after_stop_1'`).get().status).toBe('sent');

    db.sqlite.exec(`INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status) VALUES ('ci_yes_after_stop_due', 'cm1', 'u1', '2026-07-06T15:59:00.000Z', 'text', 'pending')`);
    await runDueCheckins({ DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spyYes)).toHaveLength(0);

    // 3) Explicit START re-grants consent, and subsequent conversational YES resolves the open check-in as kept!
    const spyStart = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyStart);
    const startRes = await postInbound({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_explicit_start_4', 'START', '+15557650001');
    expect(await startRes.json()).toMatchObject({ ok: true, action: 'opted_in' });
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('granted');

    const keptRes = await postInbound({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_yes_when_granted_5', 'YES', '+15557650001');
    expect(await keptRes.json()).toMatchObject({ ok: true, action: 'checkin_kept' });
    expect(db.sqlite.prepare(`SELECT status FROM commitment_checkins WHERE id = 'ci_yes_after_stop_1'`).get().status).toBe('kept');
  });

  it('P1: web opt-out on a brand-new account with neither a phone nor a consent row upserts a revoked row so a pre-opt-out first Save delayed before entry returns 409', async () => {
    const secret = 's'.repeat(40);
    db.sqlite.exec(`
      INSERT INTO users (id, email, password_hash, phone, phone_verified_at)
      VALUES ('u_brand_new', 'brand-new@example.com', 'x', NULL, NULL);
      INSERT INTO pro_purchases (id, user_id, stripe_session_id, status, paid_at)
      VALUES ('pp_brand_new', 'u_brand_new', 'cs_bn', 'paid', '2026-07-01T00:00:00Z');
    `);
    expect(db.sqlite.prepare(`SELECT phone FROM users WHERE id = 'u_brand_new'`).get().phone).toBeNull();
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM contact_consent WHERE user_id = 'u_brand_new'`).get().n).toBe(0);

    const handlers = {};
    registerConsentRoutes(
      { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } },
      {
        getAuthToken: () => 'tok',
        verifyToken: async () => ({ sub: 'u_brand_new' }),
        jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
        generateUUID: () => crypto.randomUUID(),
      },
    );

    // 1) User clicks their first Save in Tab 1 (expected_revoked_at: null, unused assent_nonce),
    //    but the HTTP request is delayed in the network BEFORE even entering POST /api/consent!
    const delayedPreOptOutReq = new Request('https://focusbro.net/api/consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: 'text',
        agree: true,
        consent_version: CONSENT_VERSION,
        fresh_assent: true,
        assent_nonce: 'asnt_brand_new_pre_optout_1',
        expected_revoked_at: null,
        phone: '+15557650088',
        timezone: 'UTC',
      }),
    });

    // 2) Before delayedPreOptOutReq enters POST /api/consent, user opts out via POST /api/consent/opt-out!
    const optOutRes = await handlers['POST /api/consent/opt-out'](
      new Request('https://focusbro.net/api/consent/opt-out', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'text' }),
      }),
      { DB: db, JWT_SECRET: secret },
    );
    expect(optOutRes.status).toBe(200);
    const optOutBody = await optOutRes.json();
    expect(optOutBody.revoked_at).toBeTruthy();

    const tombstone = db.sqlite.prepare(`SELECT status, phone, revoked_at, revoke_source FROM contact_consent WHERE user_id = 'u_brand_new' AND channel = 'text'`).get();
    expect(tombstone).toMatchObject({
      status: 'revoked',
      phone: null,
      revoked_at: optOutBody.revoked_at,
      revoke_source: 'user',
    });

    // 3) Now the delayed pre-opt-out first Save reaches POST /api/consent -> MUST reject with 409!
    const saveRes = await handlers['POST /api/consent'](delayedPreOptOutReq, { DB: db, JWT_SECRET: secret });
    expect(saveRes.status).toBe(409);
    expect(await saveRes.json()).toMatchObject({
      needs_fresh_assent: true,
      revoked_at: optOutBody.revoked_at,
    });
    expect(db.sqlite.prepare(`SELECT phone FROM users WHERE id = 'u_brand_new'`).get().phone).toBeNull();
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u_brand_new' AND channel = 'text'`).get().status).toBe('revoked');

    // Even a pre-opt-out request omitting expected_revoked_at altogether is also rejected with 409
    const omittedExpectedRes = await handlers['POST /api/consent'](
      new Request('https://focusbro.net/api/consent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'text',
          agree: true,
          consent_version: CONSENT_VERSION,
          fresh_assent: true,
          assent_nonce: 'asnt_brand_new_pre_optout_2',
          phone: '+15557650088',
          timezone: 'UTC',
        }),
      }),
      { DB: db, JWT_SECRET: secret },
    );
    expect(omittedExpectedRes.status).toBe(409);

    // 4) Even if +15557650088 is later verified on u_brand_new without a fresh post-opt-out consent grant, 0 SMS are sent!
    db.sqlite.exec(`
      UPDATE users SET phone = '+15557650088', phone_verified_at = '2026-07-06T15:00:00.000Z' WHERE id = 'u_brand_new';
      INSERT INTO commitments (id, user_id, title, start_at, channel, timezone, status)
      VALUES ('cm_bn', 'u_brand_new', 'write outline', '2026-07-06T15:59:00.000Z', 'text', 'UTC', 'active');
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status)
      VALUES ('ci_bn', 'cm_bn', 'u_brand_new', '2026-07-06T15:59:00.000Z', 'text', 'pending');
    `);
    const keys = await realPushKeys();
    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    await runDueCheckins({ DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(telnyxCalls(spy)).toHaveLength(0);
  });

  it('P1: HTTP 429 on retry after a timed-out accepted send preserves __sms_attempt__: across title edits so attempt 3 deduplicates (0 duplicate SMS) for both scheduled and escalation crons', async () => {
    const keys = await realPushKeys();

    // ── Part A: Scheduled runDueCheckins (Attempt 1 accepted+timeout -> Attempt 2 gateway 429 -> title edit -> Attempt 3 deduplicated 200) ──
    seedCm(db, {
      id: 'ci_429_preserve_sched',
      title: 'open the tax folder',
      ch: 'text',
      start: '2026-07-06T15:59:00.000Z',
      sched: '2026-07-06T15:59:00.000Z',
    });

    const schedAcceptedByKey = new Map();
    let schedTransmitted = 0;
    let schedCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (!String(url).includes('api.telnyx.com')) return { ok: true, status: 201 };
      schedCalls++;
      const idemKey = init.headers['Idempotency-Key'];
      const payload = JSON.parse(init.body);
      if (schedCalls === 1) {
        // Provider accepts and transmits SMS #1, then HTTP response times out in transit
        schedAcceptedByKey.set(idemKey, payload.text);
        schedTransmitted++;
        throw new Error('response_timeout_after_accept');
      }
      if (schedCalls === 2) {
        // Gateway/edge rate-limits Attempt 2 with HTTP 429 before reaching idempotency backend
        return { ok: false, status: 429, text: async () => '{"errors":[{"detail":"Too Many Requests"}]}' };
      }
      // Attempt 3: Telnyx deduplicates ONLY if Idempotency-Key matches Attempt 1!
      if (!schedAcceptedByKey.has(idemKey)) {
        schedAcceptedByKey.set(idemKey, payload.text);
        schedTransmitted++;
      }
      return { ok: true, status: 200, text: async () => '{"data":{"id":"msg_sched_dedup"}}' };
    }));

    // Attempt 1: accepted + response timeout
    const s1 = await runDueCheckins({ DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-06T16:00:00.000Z' });
    expect(s1.retry).toBe(1);
    expect(schedTransmitted).toBe(1);
    const afterAttempt1 = db.sqlite.prepare(`SELECT status, last_error FROM commitment_checkins WHERE id = 'ci_429_preserve_sched'`).get();
    expect(afterAttempt1.status).toBe('pending');
    expect(afterAttempt1.last_error).toMatch(/^__sms_attempt__:/);

    // Attempt 2: HTTP 429 -> MUST NOT clear Attempt 1's frozen __sms_attempt__:!
    const s2 = await runDueCheckins({ DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-06T16:01:00.000Z' });
    expect(s2.retry).toBe(1);
    const afterAttempt2 = db.sqlite.prepare(`SELECT status, last_error FROM commitment_checkins WHERE id = 'ci_429_preserve_sched'`).get();
    expect(afterAttempt2.status).toBe('pending');
    expect(afterAttempt2.last_error).toMatch(/^__sms_attempt__:/);

    // User edits commitment title between Attempt 2 and Attempt 3!
    db.sqlite.exec(`UPDATE commitments SET title = 'file the quarterly return right now' WHERE id = 'cm1'`);

    // Attempt 3: Reuses Attempt 1's preserved { key, text } -> Telnyx deduplicates (schedTransmitted stays 1!) and D1 converges to 'sent'!
    const s3 = await runDueCheckins({ DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-06T16:02:00.000Z' });
    expect(s3.sent).toBe(1);
    expect(schedCalls).toBe(3);
    expect(schedTransmitted).toBe(1);
    expect(db.sqlite.prepare(`SELECT status, last_error FROM commitment_checkins WHERE id = 'ci_429_preserve_sched'`).get()).toEqual({
      status: 'sent',
      last_error: null,
    });

    // ── Part B: Escalation runEscalations (Attempt 1 accepted+timeout -> Attempt 2 gateway 429 -> title edit -> Attempt 3 deduplicated 200) ──
    db.sqlite.exec(`
      DELETE FROM sms_send_counters;
      INSERT INTO escalation_prefs (user_id, ceiling) VALUES ('u1', 'text') ON CONFLICT(user_id) DO UPDATE SET ceiling = 'text';
      INSERT INTO commitments (id, user_id, title, start_at, channel, timezone, status)
      VALUES ('cm_esc_429', 'u1', 'review the budget sheet', '2026-07-06T15:40:00.000Z', 'push', 'UTC', 'active');
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at)
      VALUES ('ci_esc_429', 'cm_esc_429', 'u1', '2026-07-06T15:40:00.000Z', 'push', 'sent', '2026-07-06T15:40:00.000Z');
    `);

    const escAcceptedByKey = new Map();
    let escTransmitted = 0;
    let escCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (!String(url).includes('api.telnyx.com')) return { ok: true, status: 201 };
      escCalls++;
      const idemKey = init.headers['Idempotency-Key'];
      const payload = JSON.parse(init.body);
      if (escCalls === 1) {
        escAcceptedByKey.set(idemKey, payload.text);
        escTransmitted++;
        throw new Error('esc_response_timeout_after_accept');
      }
      if (escCalls === 2) {
        return { ok: false, status: 429, text: async () => '{"errors":[{"detail":"Too Many Requests"}]}' };
      }
      if (!escAcceptedByKey.has(idemKey)) {
        escAcceptedByKey.set(idemKey, payload.text);
        escTransmitted++;
      }
      return { ok: true, status: 200, text: async () => '{"data":{"id":"msg_esc_dedup"}}' };
    }));

    const e1 = await runEscalations({ DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-06T16:00:00.000Z' });
    expect(e1.failed).toBe(1);
    expect(escTransmitted).toBe(1);

    const e2 = await runEscalations({ DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-06T16:01:05.000Z' });
    expect(e2.failed).toBe(1);
    expect(db.sqlite.prepare(`SELECT escalated_at, last_error FROM commitment_checkins WHERE id = 'ci_esc_429'`).get().last_error).toMatch(/^__sms_attempt__:/);

    db.sqlite.exec(`UPDATE commitments SET title = 'completely renamed escalation title' WHERE id = 'cm_esc_429'`);

    const e3 = await runEscalations({ DB: db, ...TELNYX_BASE, ...keys.env, SMS_OUTBOUND_ENABLED: '1' }, { now: '2026-07-06T16:02:10.000Z' });
    expect(e3.escalated).toBe(1);
    expect(escCalls).toBe(3);
    expect(escTransmitted).toBe(1);
    const finalEsc = db.sqlite.prepare(`SELECT escalated_at, escalation_sent_at, last_error FROM commitment_checkins WHERE id = 'ci_esc_429'`).get();
    expect(finalEsc).toEqual({
      escalated_at: '2026-07-06T16:02:10.000Z',
      escalation_sent_at: '2026-07-06T16:02:10.000Z',
      last_error: null,
    });
  });

  it('P1: delayed inbound START webhook never undoes a newer STOP or web opt-out (and fails closed on equal-ms, missing, or invalid event time), while a genuinely later START re-grants', async () => {
    const secret = 's'.repeat(40);
    const postInbound = makeInboundPoster();
    const handlers = {};
    registerConsentRoutes(
      { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } },
      {
        getAuthToken: () => 'tok',
        verifyToken: async () => ({ sub: 'u1' }),
        jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }),
        generateUUID: () => crypto.randomUUID(),
      },
    );

    let simClockMs = Date.parse('2026-07-06T15:00:01.000Z');
    const envWithClock = {
      DB: db,
      ...TELNYX_BASE,
      JWT_SECRET: secret,
      SMS_OUTBOUND_ENABLED: '1',
      __smsClockMs: () => simClockMs,
    };

    // 1) Initial opt-out at t = 15:00:01.000Z; user texts START at t = 15:00:02.000Z (webhook delayed in transit!),
    //    then texts a newer STOP at t = 15:00:03.000Z which commits first!
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200 })));
    await postInbound(envWithClock, 'evt_stop_init_1', 'STOP', '+15557650001', { occurredAt: '2026-07-06T15:00:01.000Z' });

    const delayedStartOccurredAt = '2026-07-06T15:00:02.000Z';

    simClockMs = Date.parse('2026-07-06T15:00:03.000Z');
    const newerStopRes = await postInbound(envWithClock, 'evt_newer_stop_2', 'STOP', '+15557650001', { occurredAt: '2026-07-06T15:00:03.000Z' });
    expect(newerStopRes.status).toBe(200);
    const revAfterStop = db.sqlite.prepare(`SELECT status, revoked_at FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get();
    expect(revAfterStop.status).toBe('revoked');

    // 2) Delayed START webhook (occurred_at = 15:00:02.000Z < 15:00:03.000Z) arrives AFTER newer STOP:
    //    MUST NOT re-grant and MUST send 0 confirmation SMS!
    const spyDelayedStart = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyDelayedStart);
    const delayedStartRes = await postInbound(envWithClock, 'evt_delayed_start_3', 'START', '+15557650001', {
      occurredAt: delayedStartOccurredAt,
    });
    expect(delayedStartRes.status).toBe(200);
    expect(await delayedStartRes.json()).toEqual({ ok: true, ignored: 'start_before_revocation' });
    expect(telnyxCalls(spyDelayedStart)).toHaveLength(0);
    expect(db.sqlite.prepare(`SELECT status, revoked_at FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get()).toEqual(revAfterStop);

    // 3) Newer web opt-out at t = 15:00:04.500Z; verify delayed START (15:00:04.499Z), equal-ms START (15:00:04.500Z / 15:00:04.500999Z),
    //    missing event time, and invalid event time ALL fail closed with 0 SMS!
    simClockMs = Date.parse('2026-07-06T15:00:04.500Z');
    const webOptOutRes = await handlers['POST /api/consent/opt-out'](
      new Request('https://focusbro.net/api/consent/opt-out', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'text' }),
      }),
      envWithClock,
    );
    expect(webOptOutRes.status).toBe(200);

    for (const [caseId, opts] of [
      ['evt_start_before_web_optout', { occurredAt: '2026-07-06T15:00:04.499Z' }],
      ['evt_start_equal_ms', { occurredAt: '2026-07-06T15:00:04.500Z' }],
      ['evt_start_equal_ms_subns', { occurredAt: '2026-07-06T15:00:04.500999Z' }],
      ['evt_start_missing_ts', { occurredAt: undefined }],
      ['evt_start_invalid_ts', { occurredAt: 'not-a-timestamp' }],
    ]) {
      const r = await postInbound(envWithClock, caseId, 'START', '+15557650001', opts);
      expect(r.status).toBe(200);
      expect(await r.json(), caseId).toEqual({ ok: true, ignored: 'start_before_revocation' });
    }
    expect(telnyxCalls(spyDelayedStart)).toHaveLength(0);
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');

    const keys = await realPushKeys();
    seedCm(db, { id: 'ci_delayed_start_blocked', ch: 'text', start: '2026-07-06T15:59:00.000Z', sched: '2026-07-06T15:59:00.000Z' });
    await runDueCheckins({ ...envWithClock, ...keys.env }, { now: DAYTIME });
    expect(telnyxCalls(spyDelayedStart)).toHaveLength(0);

    // 4) Genuinely later START (15:00:04.501Z via event.occurred_at, and 15:00:06.000Z via payload.received_at) re-grants consent!
    const spyLaterStart = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyLaterStart);
    const laterStartRes = await postInbound(envWithClock, 'evt_genuinely_later_start_1', 'START', '+15557650001', {
      occurredAt: '2026-07-06T15:00:04.501Z',
    });
    expect(laterStartRes.status).toBe(200);
    expect(await laterStartRes.json()).toEqual({ ok: true, action: 'opted_in' });
    expect(telnyxCalls(spyLaterStart)).toHaveLength(1);
    expect(db.sqlite.prepare(`SELECT status, revoked_at FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get()).toEqual({
      status: 'granted',
      revoked_at: null,
    });

    // Also verify payload.received_at fallback when event.occurred_at is omitted
    simClockMs = Date.parse('2026-07-06T15:00:05.000Z');
    await postInbound(envWithClock, 'evt_stop_before_received_at', 'STOP', '+15557650001', { occurredAt: '2026-07-06T15:00:05.000Z' });
    const receivedAtStartRes = await postInbound(envWithClock, 'evt_start_via_received_at', 'START', '+15557650001', {
      occurredAt: undefined,
      payloadExtra: { received_at: '2026-07-06T15:00:05.001Z' },
    });
    expect(await receivedAtStartRes.json()).toEqual({ ok: true, action: 'opted_in' });
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('granted');
  });

  it('P1: nextRevokedAtISO tokens are fixed-width RFC 3339 UTC strings whose string order equals chronological order', () => {
    let clock = Date.parse('2026-07-06T15:00:00.000Z');
    const env = { __smsClockMs: () => clock };
    const tokens = [];
    let prev = null;
    for (const step of [0, 0, 0, 1, 1, 999, 1000, 60_000, 3_600_000]) {
      clock += step;
      const t = nextRevokedAtISO(env, prev);
      tokens.push(t);
      prev = t;
    }
    for (const t of tokens) expect(t).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{9}Z$/);
    expect([...tokens].sort()).toEqual(tokens);
    expect(new Set(tokens).size).toBe(tokens.length);
  });

  it('P1: revoked_at never moves backward: a stalled older STOP cannot overwrite a newer web opt-out, so a delayed START between them stays ignored', async () => {
    const handlers = {};
    registerConsentRoutes(
      { get: (p, h) => { handlers['GET ' + p] = h; }, post: (p, h) => { handlers['POST ' + p] = h; } },
      { getAuthToken: () => 'tok', verifyToken: async () => ({ sub: 'u1' }), jsonResponse: (b, s = 200) => new Response(JSON.stringify(b), { status: s }), generateUUID: () => crypto.randomUUID(), verifyInboundSignature: async () => true },
    );
    let simClockMs = Date.parse('2026-07-06T15:00:01.000Z');
    const clockEnv = { ...TELNYX_BASE, JWT_SECRET: 's'.repeat(40), SMS_OUTBOUND_ENABLED: '1', __smsClockMs: () => simClockMs };
    let release;
    const gateOpen = new Promise((r) => { release = r; });
    let reachedResolve;
    const reached = new Promise((r) => { reachedResolve = r; });
    let stalled = false;
    const stallingDb = {
      batch: (...a) => db.batch(...a),
      prepare(sql) {
        const st = db.prepare(sql);
        if (!stalled && /INSERT INTO contact_consent/.test(sql) && /'revoked'/.test(sql)) {
          const origRun = st.run.bind(st);
          st.run = async () => { stalled = true; reachedResolve(); await gateOpen; return origRun(); };
        }
        return st;
      },
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200 })));
    const postInbound = makeInboundPoster();
    // Older STOP samples its token at 15:00:01 and stalls before writing.
    const olderStop = postInbound({ DB: stallingDb, ...clockEnv }, 'evt_old_stop_stalled', 'STOP', '+15557650001', { occurredAt: '2026-07-06T15:00:01.000Z' });
    await reached;
    // A newer web opt-out commits first at 15:00:03.
    simClockMs = Date.parse('2026-07-06T15:00:03.000Z');
    const web = await handlers['POST /api/consent/opt-out'](new Request('https://focusbro.net/api/consent/opt-out', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'text' }),
    }), { DB: db, ...clockEnv });
    expect(web.status).toBe(200);
    const newer = db.sqlite.prepare(`SELECT status, revoked_at FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get();
    expect(newer.status).toBe('revoked');
    expect(newer.revoked_at.startsWith('2026-07-06T15:00:03')).toBe(true);
    release();
    await olderStop;
    expect(db.sqlite.prepare(`SELECT status, revoked_at FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get()).toEqual(newer);
    // Delayed START sent between the two revocations (15:00:02) must stay ignored.
    const spyStart = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spyStart);
    const r = await postInbound({ DB: db, ...clockEnv }, 'evt_start_between', 'START', '+15557650001', { occurredAt: '2026-07-06T15:00:02.000Z' });
    expect(await r.json()).toEqual({ ok: true, ignored: 'start_before_revocation' });
    expect(telnyxCalls(spyStart)).toHaveLength(0);
    expect(db.sqlite.prepare(`SELECT status, revoked_at FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get()).toEqual(newer);
  });

  it('P1: STOP tombstone from a verified account with no prior text consent cannot be promoted by START and never sends a check-in', async () => {
    db.sqlite.exec(`DELETE FROM contact_consent WHERE user_id = 'u1'`);
    const postInbound = makeInboundPoster();
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200 })));
    const env = { DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' };
    await postInbound(env, 'evt_tomb_stop', 'STOP');
    expect(db.sqlite.prepare(`SELECT status, granted_at FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get()).toEqual({ status: 'revoked', granted_at: null });
    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    const r = await postInbound(env, 'evt_tomb_start', 'START');
    expect(await r.json()).toEqual({ ok: true, ignored: 'no_prior_consent' });
    expect(telnyxCalls(spy)).toHaveLength(0);
    const row = db.sqlite.prepare(`SELECT status, granted_at, consent_text, consent_version FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get();
    expect(row).toEqual({ status: 'revoked', granted_at: null, consent_text: '', consent_version: '' });
    seedCm(db, { ch: 'text' });
    await runDueCheckins(env, { now: DAYTIME });
    expect(telnyxCalls(spy)).toHaveLength(0);
  });

  it('P1: a granted consent row without a recorded disclosure (empty text/version or no granted_at) sends ZERO SMS from cron and escalation', async () => {
    const variants = [
      `consent_text = '', consent_version = '', granted_at = NULL`,
      `consent_version = '', granted_at = '2026-07-01T00:00:00Z'`,
      `consent_version = '${CONSENT_VERSION}', granted_at = NULL`,
      `consent_text = '', consent_version = '${CONSENT_VERSION}', granted_at = '2026-07-01T00:00:00Z'`,
      `consent_text = '   ', consent_version = '${CONSENT_VERSION}', granted_at = '2026-07-01T00:00:00Z'`,
      `consent_version = '  ', granted_at = '2026-07-01T00:00:00Z'`,
      `consent_text = char(9), consent_version = '${CONSENT_VERSION}', granted_at = '2026-07-01T00:00:00Z'`,
      `consent_text = char(10) || char(13), consent_version = '${CONSENT_VERSION}', granted_at = '2026-07-01T00:00:00Z'`,
      `consent_version = char(9) || ' ' || char(10), granted_at = '2026-07-01T00:00:00Z'`,
    ];
    for (const setSql of variants) {
      db.sqlite.exec(`DELETE FROM commitment_checkins; DELETE FROM commitments;
        UPDATE contact_consent SET ${setSql} WHERE user_id = 'u1' AND channel = 'text'`);
      const spy = vi.fn(async () => ({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', spy);
      seedCm(db, { ch: 'text' });
      await runDueCheckins({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
      expect(telnyxCalls(spy), setSql).toHaveLength(0);
      expect(await evaluateContactGate({ DB: db }, { userId: 'u1', channel: 'text', nowISO: DAYTIME }), setSql).toMatchObject({ skip: 'no_consent' });
      db.sqlite.exec(`DELETE FROM commitment_checkins; DELETE FROM commitments;`);
      seedCm(db, { ch: 'push', status: 'sent', start: '2026-06-20T15:00:00.000Z', sched: '2026-07-06T15:30:00.000Z', delivered: '2026-07-06T15:30:00.000Z' });
      await runEscalations({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
      expect(telnyxCalls(spy), setSql).toHaveLength(0);
    }
  });

  const BLANK_SQL = { null: 'NULL', empty: "''", spaces: "'   '", tab: 'char(9)', newline: 'char(10)', mixed: "' ' || char(9) || char(10) || char(13) || char(11) || char(12) || ' '" };
  for (const [field, blankKind] of [['granted_at', 'null'], ...['empty', 'spaces', 'tab', 'newline', 'mixed'].flatMap((k) => [['consent_version', k], ['consent_text', k]])]) {
    it(`P1: disclosure field ${field} blanked (${blankKind}) during metering is caught by the post-meter read, and blanked after the post-meter read is caught by the preLatch SQL (scheduled and escalation)`, async () => {
      const blank = () => db.sqlite.exec(`UPDATE contact_consent SET ${field} = ${BLANK_SQL[blankKind]} WHERE user_id = 'u1' AND channel = 'text'`);
      const restore = () => db.sqlite.prepare(`UPDATE contact_consent SET granted_at = '2026-07-01T00:00:00Z', consent_version = ?, consent_text = ? WHERE user_id = 'u1' AND channel = 'text'`).run(CONSENT_VERSION, consentLanguage('text'));
      const reseedSched = () => { db.sqlite.exec(`DELETE FROM commitment_checkins; DELETE FROM commitments;`); seedCm(db, { id: 'ci_blank_due', ch: 'text' }); };
      const reseedEsc = () => { db.sqlite.exec(`DELETE FROM commitment_checkins; DELETE FROM commitments;`); seedCm(db, { id: 'ci_blank_esc', ch: 'push', status: 'sent', start: '2026-06-20T15:00:00.000Z', sched: '2026-07-06T15:30:00.000Z', delivered: '2026-07-06T15:30:00.000Z' }); };
      // Blank during reserveSmsSegments (the sms_send_counters batch), i.e. after the initial gate and before the post-meter read.
      const duringMeterDb = () => ({
        prepare: (sql) => { const st = db.prepare(sql); Object.defineProperty(st, '_sql', { value: sql }); const ob = st.bind.bind(st); st.bind = (...a) => { const b = ob(...a); Object.defineProperty(b, '_sql', { value: sql }); return b; }; return st; },
        async batch(stmts) { const res = await db.batch(stmts); if (stmts.some((x) => /sms_send_counters/i.test(String((x && x._sql) || '')))) blank(); return res; },
      });
      // Blank right after the post-meter LEFT JOIN read, before the preLatch batch.
      const afterPostMeterDb = () => ({
        prepare(sql) {
          const st = db.prepare(sql);
          if (!/LEFT JOIN contact_consent/i.test(sql)) return st;
          return { bind(...a) { const b = st.bind(...a); return { ...b, async first() { const r = await b.first(); blank(); return r; } }; } };
        },
        batch: (stmts) => db.batch(stmts),
      });
      const envOn = { ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' };
      const out = {};
      for (const [phase, mk] of [['during', duringMeterDb], ['preLatch', afterPostMeterDb]]) {
        for (const kind of ['scheduled', 'escalation']) {
          restore();
          (kind === 'scheduled' ? reseedSched : reseedEsc)();
          const spy = vi.fn(async () => ({ ok: true, status: 200 }));
          vi.stubGlobal('fetch', spy);
          const sum = kind === 'scheduled' ? await runDueCheckins({ DB: mk(), ...envOn }, { now: DAYTIME }) : await runEscalations({ DB: mk(), ...envOn }, { now: DAYTIME });
          expect(telnyxCalls(spy), `${phase}/${kind}`).toHaveLength(0);
          out[`${phase}/${kind}`] = { sum, row: db.sqlite.prepare(`SELECT status, last_error, escalated_at FROM commitment_checkins`).get() };
        }
      }
      // Post-meter guard: the blanked grant is classified no_consent (skipped), never merely 'superseded' by the preLatch miss.
      for (const phase of ['during', 'preLatch']) {
        const sched = out[`${phase}/scheduled`];
        expect(sched.sum, `${phase}/scheduled`).toMatchObject({ skipped: 1, superseded: 0, sent: 0 });
        expect(sched.row, `${phase}/scheduled`).toMatchObject({ status: 'skipped' });
        expect(sched.row.last_error, `${phase}/scheduled`).toMatch(/^no_consent/);
        const esc = out[`${phase}/escalation`];
        expect(esc.sum, `${phase}/escalation`).toMatchObject({ skipped: 1, escalated: 0 });
        expect(esc.row.escalated_at, `${phase}/escalation`).not.toBeNull();
      }
    });
  }

  it('P1: a retried inbound STOP whose revoke already committed (drain 503) never re-revokes after the user re-consents and sends 0 stale confirmation SMS', async () => {
    const postInbound = makeInboundPoster();
    const simMs = Date.now();
    db.sqlite.prepare(
      `INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at) VALUES ('inflight_user', 'u1', 'inflight:stop-retry', 1, ?)`,
    ).run(new Date(simMs + 10_000).toISOString());
    const brokenDrainDb = {
      prepare(sql) {
        if (/FROM sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) return { bind() { return { async first() { throw new Error('d1_stop_drain_down'); } }; } };
        return db.prepare(sql);
      },
      batch: (stmts) => db.batch(stmts),
    };
    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    const r503 = await postInbound({ DB: brokenDrainDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1', __smsClockMs: () => simMs }, 'evt_stop_retry_superseded', 'STOP', '+15557650001');
    expect(r503.status).toBe(503);
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');
    expect(db.sqlite.prepare(`SELECT status FROM webhook_inbox WHERE event_id = 'evt_stop_retry_superseded'`).get().status).toBe('failed');
    // The user re-consents in the app (fresh assent) before Telnyx retries the same signed STOP.
    db.sqlite.exec(`DELETE FROM sms_send_counters WHERE scope = 'inflight_user';
      UPDATE contact_consent SET status = 'granted', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text'`);
    const before = db.sqlite.prepare(`SELECT status, revoked_at, revoke_source, granted_at, consent_version FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get();
    const retry = await postInbound({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_stop_retry_superseded', 'STOP', '+15557650001');
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ ok: true, ignored: 'stop_superseded' });
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect(db.sqlite.prepare(`SELECT status, revoked_at, revoke_source, granted_at, consent_version FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get()).toEqual(before);
    expect(db.sqlite.prepare(`SELECT status FROM webhook_inbox WHERE event_id = 'evt_stop_retry_superseded'`).get().status).toBe('completed');
  });

  it('P2: a first escalation HTTP 503 (no prior marker) stays retryable: escalated_at NULL, frozen marker kept, next healthy tick delivers once with the same Idempotency-Key; the MAX_ATTEMPTS cap then parks it with 0 further sends', async () => {
    db.sqlite.exec(`DELETE FROM sms_send_counters;
      INSERT INTO escalation_prefs (user_id, ceiling) VALUES ('u1', 'text') ON CONFLICT(user_id) DO UPDATE SET ceiling = 'text';
      INSERT INTO commitments (id, user_id, title, start_at, channel, timezone, status) VALUES ('cm_esc_503', 'u1', 'review the budget sheet', '2026-07-06T15:40:00.000Z', 'push', 'UTC', 'active');
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at) VALUES ('ci_esc_503', 'cm_esc_503', 'u1', '2026-07-06T15:40:00.000Z', 'push', 'sent', '2026-07-06T15:40:00.000Z');`);
    const row = () => db.sqlite.prepare(`SELECT escalated_at, escalation_sent_at, escalation_retry_after, last_error FROM commitment_checkins WHERE id = 'ci_esc_503'`).get();
    const envOn = { DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' };
    const keys = [];
    let mode = '503';
    const spy = vi.fn(async (url, init) => {
      if (!String(url).includes('api.telnyx.com')) return { ok: true, status: 201 };
      keys.push(init.headers['Idempotency-Key']);
      return mode === '503' ? { ok: false, status: 503, text: async () => '{}' } : { ok: true, status: 200, text: async () => '{"data":{"id":"m"}}' };
    });
    vi.stubGlobal('fetch', spy);

    // Tick 1: 503 with no prior marker.
    const s1 = await runEscalations(envOn, { now: '2026-07-06T16:00:00.000Z' });
    expect(s1.escalated).toBe(0);
    const r1 = row();
    expect(r1.escalated_at).toBeNull();
    expect(r1.last_error).toMatch(/^__sms_attempt__:/);
    expect(r1.escalation_retry_after).not.toBeNull();
    expect(telnyxCalls(spy)).toHaveLength(1);

    // Tick 2 (healthy, after the retry-after): same frozen key, delivers once, stamps escalated_at.
    mode = 'ok';
    const s2 = await runEscalations(envOn, { now: '2026-07-06T16:01:30.000Z' });
    expect(s2.escalated).toBe(1);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    expect(row()).toMatchObject({ escalated_at: '2026-07-06T16:01:30.000Z', escalation_sent_at: '2026-07-06T16:01:30.000Z', last_error: null });

    // Persistent 503s: attempts 1..MAX_ATTEMPTS retry then park; later ticks do nothing.
    db.sqlite.exec(`DELETE FROM commitment_checkins; DELETE FROM sms_send_counters;
      INSERT INTO commitment_checkins (id, commitment_id, user_id, scheduled_for, channel, status, delivered_at) VALUES ('ci_esc_503', 'cm_esc_503', 'u1', '2026-07-06T15:40:00.000Z', 'push', 'sent', '2026-07-06T15:40:00.000Z');`);
    mode = '503';
    keys.length = 0;
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await runEscalations(envOn, { now: new Date(Date.parse('2026-07-06T17:00:00.000Z') + i * 90_000).toISOString() });
      if (i < MAX_ATTEMPTS - 1) expect(row().escalated_at, `attempt ${i + 1}`).toBeNull();
    }
    expect(keys).toHaveLength(MAX_ATTEMPTS);
    expect(row().escalated_at).not.toBeNull();
    const segs = () => db.sqlite.prepare(`SELECT COALESCE(SUM(segments), 0) AS n, COUNT(*) AS c FROM sms_send_counters`).get();
    const before = segs();
    spy.mockClear();
    await runEscalations(envOn, { now: '2026-07-06T18:00:00.000Z' });
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect(segs()).toEqual(before);
  });

  describe('P1: inbound STOP replay is fail-closed and the confirmation is conditional on the row still being revoked', () => {
    const STOP_EVT = 'evt_stop_failclosed';
    const consentRow = () => db.sqlite.prepare(`SELECT status, revoked_at, revoke_source, granted_at, consent_version FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get();
    const inbox = () => db.sqlite.prepare(`SELECT status, last_error FROM webhook_inbox WHERE event_id = ?`).get(STOP_EVT);
    const reconsent = () => db.sqlite.exec(`UPDATE contact_consent SET status = 'granted', revoked_at = NULL, revoke_source = NULL WHERE user_id = 'u1' AND channel = 'text'`);
    // Initial STOP whose drain read fails (503): revoke committed, inbox row failed with the marker.
    async function stopThatFailsDrain(postInbound) {
      const simMs = Date.now();
      db.sqlite.prepare(`INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at) VALUES ('inflight_user', 'u1', 'inflight:fc', 1, ?)`).run(new Date(simMs + 10_000).toISOString());
      const broken = { prepare(sql) { if (/FROM sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) return { bind() { return { async first() { throw new Error('d1_drain_down'); } }; } }; return db.prepare(sql); }, batch: (x) => db.batch(x) };
      const r = await postInbound({ DB: broken, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1', __smsClockMs: () => simMs }, STOP_EVT, 'STOP', '+15557650001');
      expect(r.status).toBe(503);
      expect(inbox().last_error).toContain('revoke_committed:');
      db.sqlite.exec(`DELETE FROM sms_send_counters WHERE scope = 'inflight_user'`);
    }
    // Wrap `db` so a statement matching `re` throws (mode 'throw') or runs a hook after its first() (mode 'after').
    const hookDb = (re, mode, fn) => ({
      prepare(sql) {
        const st = db.prepare(sql);
        if (!re.test(sql)) return st;
        return { bind(...a) { const b = st.bind(...a); return { ...b, async first() { if (mode === 'throw') throw new Error('d1_read_down'); const r = await b.first(); fn(); return r; }, async run() { return b.run(); } }; } };
      },
      batch: (x) => db.batch(x),
    });

    it('(a) an unreadable replay marker never re-revokes: 5xx, status stays granted, marker kept, later healthy replay is stop_superseded', async () => {
      const postInbound = makeInboundPoster();
      const spy = vi.fn(async () => ({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', spy);
      await stopThatFailsDrain(postInbound);
      reconsent();
      const before = consentRow();
      const r = await postInbound({ DB: hookDb(/SELECT last_error FROM webhook_inbox/i, 'throw'), ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, STOP_EVT, 'STOP', '+15557650001');
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(consentRow()).toEqual(before);
      expect(inbox()).toMatchObject({ status: 'failed' });
      expect(inbox().last_error).toContain('revoke_committed:');
      spy.mockClear();
      const ok = await postInbound({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, STOP_EVT, 'STOP', '+15557650001');
      expect(await ok.json()).toEqual({ ok: true, ignored: 'stop_superseded' });
      expect(consentRow()).toEqual(before);
      expect(telnyxCalls(spy)).toHaveLength(0);
    });

    it('(b) a failing confirmation-state read keeps the marker, and a later replay still does not revoke', async () => {
      const postInbound = makeInboundPoster();
      const spy = vi.fn(async () => ({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', spy);
      await stopThatFailsDrain(postInbound);
      reconsent();
      const before = consentRow();
      const r = await postInbound({ DB: hookDb(/SELECT status, revoked_at, phone FROM contact_consent/i, 'throw'), ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, STOP_EVT, 'STOP', '+15557650001');
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(inbox().last_error).toContain('revoke_committed:');
      expect(consentRow()).toEqual(before);
      const r2 = await postInbound({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, STOP_EVT, 'STOP', '+15557650001');
      expect(await r2.json()).toEqual({ ok: true, ignored: 'stop_superseded' });
      expect(consentRow()).toEqual(before);
      expect(telnyxCalls(spy)).toHaveLength(0);
    });

    it('an initial STOP whose user re-consents while the drain waits sends no false opt-out confirmation', async () => {
      const postInbound = makeInboundPoster();
      const spy = vi.fn(async () => ({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', spy);
      const r = await postInbound({ DB: hookDb(/FROM sms_send_counters[\s\S]*'inflight_user'/i, 'after', reconsent), ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_stop_reconsent_drain', 'STOP', '+15557650001');
      expect(await r.json()).toEqual({ ok: true, ignored: 'stop_superseded' });
      expect(telnyxCalls(spy)).toHaveLength(0);
      expect(consentRow().status).toBe('granted');
    });

    it('a replay whose user re-consents between the state check and the send sends no confirmation', async () => {
      const postInbound = makeInboundPoster();
      const spy = vi.fn(async () => ({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', spy);
      await stopThatFailsDrain(postInbound);
      spy.mockClear();
      const r = await postInbound({ DB: hookDb(/SELECT status, revoked_at, phone FROM contact_consent/i, 'after', reconsent), ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, STOP_EVT, 'STOP', '+15557650001');
      expect(await r.json()).toEqual({ ok: true, ignored: 'stop_superseded' });
      expect(telnyxCalls(spy)).toHaveLength(0);
      expect(consentRow().status).toBe('granted');
    });

    it('a STOP for a never-consented verified number still gets its single confirmation', async () => {
      db.sqlite.exec(`DELETE FROM contact_consent WHERE user_id = 'u1'`);
      const postInbound = makeInboundPoster();
      const spy = vi.fn(async () => ({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', spy);
      const r = await postInbound({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_stop_never_consented', 'STOP', '+15557650001');
      expect(await r.json()).toEqual({ ok: true, action: 'opted_out' });
      expect(telnyxCalls(spy)).toHaveLength(1);
    });
  });

  it('P1: START cannot restore a revoked row whose recorded disclosure is whitespace-only', async () => {
    const postInbound = makeInboundPoster();
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200 })));
    for (const [col, blank] of ['consent_text', 'consent_version'].flatMap((c) => ['   ', '\t', '\n', ' \t\r\n\v\f '].map((b) => [c, b]))) {
      db.sqlite.prepare(`UPDATE contact_consent SET status = 'revoked', revoke_source = 'sms', revoked_at = '2026-01-01T00:00:00.000000000Z', granted_at = '2026-07-01T00:00:00Z', consent_text = ?, consent_version = ? WHERE user_id = 'u1' AND channel = 'text'`)
        .run(col === 'consent_text' ? blank : consentLanguage('text'), col === 'consent_version' ? blank : CONSENT_VERSION);
      const spy = vi.fn(async () => ({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', spy);
      const r = await postInbound({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, `evt_ws_start_${col}_${JSON.stringify(blank)}`, 'START');
      expect(await r.json(), col).toEqual({ ok: true, ignored: 'no_prior_consent' });
      expect(telnyxCalls(spy), col).toHaveLength(0);
      expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get().status).toBe('revoked');
    }
  });

  it('P1: STOP revokes and the replay marker commit in ONE batch: a failing marker statement rolls the revoke back and the retry revokes exactly once', async () => {
    const postInbound = makeInboundPoster();
    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    let failMarker = true;
    const markerFailDb = {
      prepare(sql) {
        const st = db.prepare(sql);
        if (failMarker && /UPDATE webhook_inbox SET last_error = \?/i.test(sql)) {
          return { bind(...a) { const b = st.bind(...a); return { ...b, async run() { throw new Error('marker_stmt_down'); } }; } };
        }
        return st;
      },
      batch: (x) => db.batch(x),
    };
    const state = () => db.sqlite.prepare(`SELECT status, revoked_at, revoke_source FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get();
    const before = state();
    const fences = () => db.sqlite.prepare(`SELECT COALESCE(SUM(segments), 0) AS n FROM sms_send_counters WHERE scope = 'opt_out_fence'`).get().n;
    const r = await postInbound({ DB: markerFailDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_stop_atomic', 'STOP', '+15557650001');
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(state()).toEqual(before);
    expect(fences()).toBe(0);
    expect(db.sqlite.prepare(`SELECT last_error FROM webhook_inbox WHERE event_id = 'evt_stop_atomic'`).get().last_error || '').not.toContain('revoke_committed:');
    failMarker = false;
    const ok = await postInbound({ DB: markerFailDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_stop_atomic', 'STOP', '+15557650001');
    expect(await ok.json()).toEqual({ ok: true, action: 'opted_out' });
    expect(state().status).toBe('revoked');
    expect(fences()).toBe(1);
  });

  it('P1: the STOP confirmation is guarded by the inbound phone at send time: a number transferred to another verified, consenting account during the drain gets no confirmation', async () => {
    const postInbound = makeInboundPoster();
    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    const transfer = () => db.sqlite.exec(`UPDATE users SET phone = NULL, phone_verified_at = NULL WHERE id = 'u1';
      INSERT INTO users (id, email, password_hash, phone, phone_verified_at) VALUES ('u2', 'u2@example.com', 'x', '+15557650001', datetime('now'));
      INSERT INTO contact_consent (id, user_id, channel, status, consent_version, consent_text, phone, granted_at) VALUES ('cc2', 'u2', 'text', 'granted', '${CONSENT_VERSION}', 'ok to text', '+15557650001', '2026-07-02T00:00:00Z')`);
    const hooked = {
      prepare(sql) {
        const st = db.prepare(sql);
        if (!/FROM sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) return st;
        return { bind(...a) { const b = st.bind(...a); return { ...b, async first() { const r = await b.first(); transfer(); return r; } }; } };
      },
      batch: (x) => db.batch(x),
    };
    const r = await postInbound({ DB: hooked, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_stop_transfer', 'STOP', '+15557650001');
    expect(await r.json()).toEqual({ ok: true, ignored: 'stop_superseded' });
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u2' AND channel = 'text'`).get().status).toBe('granted');
  });

  it('P1: an escalation scanned for one delivery is never texted after the row was snoozed and re-delivered (claim and preLatch are pinned to the scanned delivered_at)', async () => {
    seedCm(db, { id: 'ci_esc_pinned', ch: 'push', status: 'sent', start: '2026-06-20T15:00:00.000Z', sched: '2026-07-06T15:30:00.000Z', delivered: '2026-07-06T15:30:00.000Z' });
    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    let swapped = false;
    const stalledDb = {
      prepare(sql) {
        const st = db.prepare(sql);
        if (!/FROM commitment_checkins c[\s\S]*escalated_at IS NULL/i.test(sql)) return st;
        return { bind(...a) { const b = st.bind(...a); return { ...b, async all() {
          const res = await b.all();
          if (!swapped) { swapped = true; db.sqlite.exec(`UPDATE commitment_checkins SET delivered_at = '2026-07-06T15:50:00.000Z' WHERE id = 'ci_esc_pinned'`); }
          return res;
        } }; } };
      },
      batch: (x) => db.batch(x),
    };
    const sum = await runEscalations({ DB: stalledDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(swapped).toBe(true);
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect(sum.escalated).toBe(0);
    expect(db.sqlite.prepare(`SELECT status, delivered_at, escalated_at, escalation_retry_after, last_error FROM commitment_checkins WHERE id = 'ci_esc_pinned'`).get()).toEqual({
      status: 'sent', delivered_at: '2026-07-06T15:50:00.000Z', escalated_at: null, escalation_retry_after: null, last_error: null,
    });
  });

  describe('P1: STOP receipts never strand in processing, overlapping STOPs confirm once, and STOP sweeps the number in SQL', () => {
    const consentRow = () => db.sqlite.prepare(`SELECT status, revoked_at FROM contact_consent WHERE user_id = 'u1' AND channel = 'text'`).get();
    const fences = () => db.sqlite.prepare(`SELECT COALESCE(SUM(segments), 0) AS n FROM sms_send_counters WHERE scope = 'opt_out_fence' AND scope_key = 'u1'`).get().n;
    const seedReceipt = (id, startedAtSql) => db.sqlite.prepare(`INSERT INTO webhook_inbox (provider, event_id, event_type, raw_payload, status, processing_started_at) VALUES ('telnyx', ?, 'message.received', '{}', 'processing', ${startedAtSql})`).run(id);

    it('(a) a stale processing receipt is reclaimed by the retry and revokes exactly once', async () => {
      const postInbound = makeInboundPoster();
      const spy = vi.fn(async () => ({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', spy);
      seedReceipt('evt_stale_proc', `datetime('now', '-10 minutes')`);
      const r = await postInbound({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_stale_proc', 'STOP', '+15557650001');
      expect(await r.json()).toEqual({ ok: true, action: 'opted_out' });
      expect(consentRow().status).toBe('revoked');
      expect(fences()).toBe(1);
      expect(telnyxCalls(spy)).toHaveLength(1);
    });

    it('(a2) a processing receipt with NULL processing_started_at is reclaimed by the retry and revokes once', async () => {
      const postInbound = makeInboundPoster();
      const spy = vi.fn(async () => ({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', spy);
      seedReceipt('evt_null_proc', `NULL`);
      const r = await postInbound({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_null_proc', 'STOP', '+15557650001');
      expect(await r.json()).toEqual({ ok: true, action: 'opted_out' });
      expect(consentRow().status).toBe('revoked');
      expect(fences()).toBe(1);
      expect(telnyxCalls(spy)).toHaveLength(1);
    });

    it('(b) a fresh processing receipt (another worker mid-flight) returns 503 (never 200 duplicate) and revokes nothing; once completed, duplicate returns 200', async () => {
      const postInbound = makeInboundPoster();
      const spy = vi.fn(async () => ({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', spy);
      seedReceipt('evt_fresh_proc', `CURRENT_TIMESTAMP`);
      const before = consentRow();
      const r = await postInbound({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_fresh_proc', 'STOP', '+15557650001');
      expect(r.status).toBe(503);
      expect(await r.json()).toEqual({ ok: false, error: 'webhook_in_progress' });
      expect(consentRow()).toEqual(before);
      expect(telnyxCalls(spy)).toHaveLength(0);
      db.sqlite.exec(`UPDATE webhook_inbox SET status = 'completed' WHERE event_id = 'evt_fresh_proc'`);
      const done = await postInbound({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_fresh_proc', 'STOP', '+15557650001');
      expect(done.status).toBe(200);
      expect(await done.json()).toEqual({ ok: true, duplicate: true });
    });

    it('(c) a D1 outage that fails the revoke batch AND the catch-path status write returns 503 within the lease so Telnyx keeps retrying until reclaim revokes', async () => {
      const postInbound = makeInboundPoster();
      const spy = vi.fn(async () => ({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', spy);
      const outageDb = {
        prepare(sql) {
          const st = db.prepare(sql);
          if (/UPDATE webhook_inbox\s+SET status = 'failed'/i.test(sql)) return { bind(...a) { const b = st.bind(...a); return { ...b, async run() { throw new Error('d1_outage'); } }; } };
          return st;
        },
        async batch() { throw new Error('d1_outage'); },
      };
      const r = await postInbound({ DB: outageDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_outage_stop', 'STOP', '+15557650001');
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(db.sqlite.prepare(`SELECT status FROM webhook_inbox WHERE event_id = 'evt_outage_stop'`).get().status).toBe('processing');
      expect(consentRow().status).toBe('granted');
      const fresh = await postInbound({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_outage_stop', 'STOP', '+15557650001');
      expect(fresh.status).toBe(503);
      expect(await fresh.json()).toEqual({ ok: false, error: 'webhook_in_progress' });
      db.sqlite.exec(`UPDATE webhook_inbox SET processing_started_at = datetime('now', '-10 minutes') WHERE event_id = 'evt_outage_stop'`);
      const after = await postInbound({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_outage_stop', 'STOP', '+15557650001');
      expect(after.status).toBe(200);
      expect(await after.json()).toEqual({ ok: true, action: 'opted_out' });
      expect(consentRow().status).toBe('revoked');
    });

    it('two overlapping STOPs: the older invocation sends no second confirmation after the newer one revoked and confirmed', async () => {
      const postInbound = makeInboundPoster();
      const spy = vi.fn(async () => ({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', spy);
      let clock = Date.parse('2026-07-06T15:00:01.000Z');
      let release; const gate = new Promise((res) => { release = res; });
      let reached; const atDrain = new Promise((res) => { reached = res; });
      let stalled = false;
      const stallDb = {
        prepare(sql) {
          const st = db.prepare(sql);
          if (stalled || !/FROM sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) return st;
          return { bind(...a) { const b = st.bind(...a); return { ...b, async first() { stalled = true; reached(); await gate; return b.first(); } }; } };
        },
        batch: (x) => db.batch(x),
      };
      const env = (d) => ({ DB: d, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1', __smsClockMs: () => clock });
      const older = postInbound(env(stallDb), 'evt_stop_older', 'STOP', '+15557650001', { occurredAt: '2026-07-06T15:00:01.000Z' });
      await atDrain;
      clock = Date.parse('2026-07-06T15:00:03.000Z');
      const newer = await postInbound(env(db), 'evt_stop_newer', 'STOP', '+15557650001', { occurredAt: '2026-07-06T15:00:03.000Z' });
      expect(await newer.json()).toEqual({ ok: true, action: 'opted_out' });
      release();
      const olderRes = await older;
      expect(await olderRes.json()).toEqual({ ok: true, ignored: 'stop_superseded' });
      expect(telnyxCalls(spy)).toHaveLength(1);
      expect(consentRow().status).toBe('revoked');
    });

    it('STOP revokes in SQL, keyed on the phone: an account that verifies the number between the holder lookup and the revoke batch ends revoked', async () => {
      db.sqlite.exec(`UPDATE users SET phone_verified_at = NULL WHERE id = 'u1'`);
      const postInbound = makeInboundPoster();
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200 })));
      let raced = false;
      const racing = {
        prepare(sql) {
          const st = db.prepare(sql);
          if (!/SELECT id FROM users WHERE phone = \?1\s+UNION/i.test(sql)) return st;
          return { bind(...a) { const b = st.bind(...a); return { ...b, async all() {
            const res = await b.all();
            if (!raced) {
              raced = true;
              db.sqlite.exec(`INSERT INTO users (id, email, password_hash, phone, phone_verified_at) VALUES ('u2', 'u2@example.com', 'x', '+15557650001', datetime('now'));
                INSERT INTO contact_consent (id, user_id, channel, status, consent_version, consent_text, phone, granted_at) VALUES ('cc2', 'u2', 'text', 'granted', '${CONSENT_VERSION}', 'ok to text', '+15557650001', '2026-07-02T00:00:00Z')`);
            }
            return res;
          } }; } };
        },
        batch: (x) => db.batch(x),
      };
      await postInbound({ DB: racing, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_stop_sweep', 'STOP', '+15557650001');
      expect(raced).toBe(true);
      expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u2' AND channel = 'text'`).get().status).toBe('revoked');
      expect(await evaluateContactGate({ DB: db }, { userId: 'u2', channel: 'text', nowISO: DAYTIME })).toMatchObject({ skip: 'opted_out' });
    });
  });

  it('P1: an escalation whose delivered_at changes between the claim and the preLatch is never texted (preLatch pin alone)', async () => {
    seedCm(db, { id: 'ci_esc_prelatch_pin', ch: 'push', status: 'sent', start: '2026-06-20T15:00:00.000Z', sched: '2026-07-06T15:30:00.000Z', delivered: '2026-07-06T15:30:00.000Z' });
    const spy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', spy);
    let swapped = false;
    const afterClaimDb = {
      prepare(sql) {
        const st = db.prepare(sql);
        if (!/UPDATE commitment_checkins SET escalation_retry_after = \? WHERE id = \? AND delivered_at IS \?/i.test(sql)) return st;
        return { bind(...a) { const b = st.bind(...a); return { ...b, async run() {
          const res = await b.run();
          if (!swapped) { swapped = true; db.sqlite.exec(`UPDATE commitment_checkins SET delivered_at = '2026-07-06T15:50:00.000Z' WHERE id = 'ci_esc_prelatch_pin'`); }
          return res;
        } }; } };
      },
      batch: (x) => db.batch(x),
    };
    const sum = await runEscalations({ DB: afterClaimDb, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(swapped).toBe(true);
    expect(telnyxCalls(spy)).toHaveLength(0);
    expect(sum.escalated).toBe(0);
    expect(db.sqlite.prepare(`SELECT escalated_at FROM commitment_checkins WHERE id = 'ci_esc_prelatch_pin'`).get().escalated_at).toBeNull();
  });

  it('P1: STOP drains in-flight SMS dispatch markers of a holder swept in SQL after the initial lookup (never confirms while swept holder is mid-dispatch)', async () => {
    db.sqlite.exec(`UPDATE users SET phone_verified_at = NULL WHERE id = 'u1'`);
    const postInbound = makeInboundPoster();
    const events = [];
    const spy = vi.fn(async () => { events.push('telnyx:confirm'); return { ok: true, status: 200 }; });
    vi.stubGlobal('fetch', spy);
    let raced = false;
    let u2DrainReads = 0;
    const futureIso = new Date(Date.now() + 60_000).toISOString();
    const racing = {
      prepare(sql) {
        const st = db.prepare(sql);
        if (/SELECT id FROM users WHERE phone = \?1\s+UNION/i.test(sql) && !/opt_out_fence/i.test(sql)) {
          return { bind(...a) { const b = st.bind(...a); return { ...b, async all() {
            const res = await b.all();
            if (!raced) {
              raced = true;
              db.sqlite.exec(`INSERT INTO users (id, email, password_hash, phone, phone_verified_at) VALUES ('u2', 'u2@example.com', 'x', '+15557650001', datetime('now'));
                INSERT INTO contact_consent (id, user_id, channel, status, consent_version, consent_text, phone, granted_at) VALUES ('cc2', 'u2', 'text', 'granted', '${CONSENT_VERSION}', 'ok to text', '+15557650001', '2026-07-02T00:00:00Z');
                INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at) VALUES ('inflight_user', 'u2', 'disp_u2_1', 1, '${futureIso}')`);
            }
            return res;
          } }; } };
        }
        if (/FROM sms_send_counters[\s\S]*'inflight_user'/i.test(sql)) {
          return { bind(...a) { const b = st.bind(...a); return { ...b, async first() {
            if (a[0] === 'u2') {
              u2DrainReads++;
              const row = await b.first();
              if (u2DrainReads === 1) {
                events.push('drain:u2:active');
                db.sqlite.exec(`DELETE FROM sms_send_counters WHERE scope = 'inflight_user' AND scope_key = 'u2'`);
              } else {
                events.push('drain:u2:cleared');
              }
              return row;
            }
            return b.first();
          } }; } };
        }
        return st;
      },
      batch: (x) => db.batch(x),
    };
    const r = await postInbound({ DB: racing, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, 'evt_stop_sweep_drain', 'STOP', '+15557650001');
    expect(raced).toBe(true);
    expect(r.status).toBe(200);
    expect(events).toEqual(['drain:u2:active', 'drain:u2:cleared', 'telnyx:confirm']);
    expect(db.sqlite.prepare(`SELECT status FROM contact_consent WHERE user_id = 'u2' AND channel = 'text'`).get().status).toBe('revoked');
  });

  it('P1: snoozing and redelivering a check-in during the Telnyx escalation fetch prevents the old completion from stamping escalated_at onto the replacement delivery', async () => {
    seedCm(db, { id: 'ci_esc_redeliver_race', ch: 'push', status: 'sent', start: '2026-06-20T15:00:00.000Z', sched: '2026-07-06T15:30:00.000Z', delivered: '2026-07-06T15:30:00.000Z' });
    let replaced = false;
    const spy = vi.fn(async () => {
      if (!replaced) {
        replaced = true;
        db.sqlite.exec(`UPDATE commitment_checkins SET status = 'sent', delivered_at = '2026-07-06T16:10:00.000Z', escalated_at = NULL, escalation_sent_at = NULL, escalation_retry_after = NULL, last_error = NULL WHERE id = 'ci_esc_redeliver_race'`);
      }
      return { ok: true, status: 200, json: async () => ({ data: { id: 'msg_old_1' } }) };
    });
    vi.stubGlobal('fetch', spy);
    await runEscalations({ DB: db, ...TELNYX_BASE, SMS_OUTBOUND_ENABLED: '1' }, { now: DAYTIME });
    expect(replaced).toBe(true);
    expect(telnyxCalls(spy)).toHaveLength(1);
    const row = db.sqlite.prepare(`SELECT status, delivered_at, escalated_at, escalation_sent_at FROM commitment_checkins WHERE id = 'ci_esc_redeliver_race'`).get();
    expect(row).toEqual({
      status: 'sent',
      delivered_at: '2026-07-06T16:10:00.000Z',
      escalated_at: null,
      escalation_sent_at: null,
    });
  });
});
