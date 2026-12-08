// Outbound SMS gate, 1-segment GSM-7/UCS-2 truncator, inbound loop guard & atomic D1 caps (FB-MR-01).

export const SMS_CAPS = Object.freeze({
  USER_DAILY: 5, USER_30D: 60, GLOBAL_DAILY: 200, GLOBAL_MONTHLY: 2500,
  GLOBAL_MONTHLY_WARN: 2000, REPLY_WINDOW_LIMIT: 3, REPLY_WINDOW_MINUTES: 60, UNCLEAR_PER_CHECKIN_LIMIT: 1,
});

const GSM7_BASIC = new Set(
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà'
);
const GSM7_EXT = new Set('\f^{}\\[~]|€');

/** Exact runtime flag check: outbound campaign SMS is off unless explicitly '1'. */
export function isSmsOutboundEnabled(env) {
  return Boolean(env && env.SMS_OUTBOUND_ENABLED === '1');
}

export function normalizeTypographicGsm7(str) {
  return String(str == null ? '' : str).replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[\u2013\u2014]/g, '-').replace(/\u2026/g, '...');
}

export function measureSmsSegments(raw) {
  const text = String(raw == null ? '' : raw);
  if (!text.length) return { encoding: 'gsm7', units: 0, limit: 160, segments: 0 };
  let septets = 0;
  for (const ch of text) {
    if (GSM7_BASIC.has(ch)) septets += 1;
    else if (GSM7_EXT.has(ch)) septets += 2;
    else {
      const units = text.length;
      return { encoding: 'ucs2', units, limit: 70, segments: units <= 70 ? 1 : Math.ceil(units / 67) };
    }
  }
  return { encoding: 'gsm7', units: septets, limit: 160, segments: septets <= 160 ? 1 : Math.ceil(septets / 153) };
}

function truncateGsm7(text, maxSeptets, ellipsis = '...') {
  const m = measureSmsSegments(text);
  if (m.encoding === 'gsm7' && m.units <= maxSeptets) return text;
  const ellCost = ellipsis ? measureSmsSegments(ellipsis).units : 0;
  const target = maxSeptets > ellCost + 2 ? maxSeptets - ellCost : maxSeptets;
  const useEll = maxSeptets > ellCost + 2 ? ellipsis : '';
  let used = 0;
  let out = '';
  for (const ch of text) {
    const cost = GSM7_EXT.has(ch) ? 2 : 1;
    if (used + cost > target) break;
    out += ch;
    used += cost;
  }
  return out.trimEnd() + useEll;
}

function truncateUcs2(text, maxUnits, ellipsis = '...') {
  if (text.length <= maxUnits) return text;
  let marker = '';
  if (maxUnits >= 12) {
    if (text.includes('🔥')) marker = ' 🔥';
    else if (text.includes('💪')) marker = ' 💪';
  }
  const avail = maxUnits - marker.length;
  const ellLen = ellipsis ? ellipsis.length : 0;
  const target = avail > ellLen + 2 ? avail - ellLen : avail;
  const useEll = avail > ellLen + 2 ? ellipsis : '';
  let used = 0;
  let out = '';
  for (const ch of text) {
    if (used + ch.length > target) break;
    out += ch;
    used += ch.length;
  }
  const trimmed = out.trimEnd();
  const needMarker = marker && !trimmed.includes(marker.trim());
  return trimmed + useEll + (needMarker ? marker : '');
}

/**
 * Fit variable prefix + intact reply/STOP suffix into <= 1 billed SMS segment.
 * Truncates ONLY prefix before appending suffix when suffix fits in 1 segment.
 */
export function fitSingleSegmentSms(prefixRaw, suffixRaw = '', { separator = ' ', ellipsis = '...', normalizeTypographyIfNeeded = false } = {}) {
  let prefix = String(prefixRaw == null ? '' : prefixRaw);
  let suffix = String(suffixRaw == null ? '' : suffixRaw);

  const join = (p, s) => (p && s ? `${p}${separator}${s}` : (p || s));
  let candidate = join(prefix, suffix);
  if (measureSmsSegments(candidate).segments <= 1) return candidate;

  if (normalizeTypographyIfNeeded) {
    const normP = normalizeTypographicGsm7(prefix);
    const normS = normalizeTypographicGsm7(suffix);
    const normCand = join(normP, normS);
    if (measureSmsSegments(normCand).encoding === 'gsm7') {
      prefix = normP;
      suffix = normS;
      candidate = normCand;
      if (measureSmsSegments(candidate).segments <= 1) return candidate;
    }
  }

  const allGsm7 = measureSmsSegments(prefix).encoding === 'gsm7'
    && measureSmsSegments(suffix).encoding === 'gsm7'
    && measureSmsSegments(separator).encoding === 'gsm7'
    && measureSmsSegments(ellipsis).encoding === 'gsm7';

  if (!suffix) {
    return allGsm7 ? truncateGsm7(prefix, 160, ellipsis) : truncateUcs2(prefix, 70, ellipsis);
  }

  if (allGsm7) {
    const suffixUnits = measureSmsSegments(suffix).units;
    if (suffixUnits >= 160) return truncateGsm7(suffix, 160, '');
    const sepUnits = prefix ? measureSmsSegments(separator).units : 0;
    const budget = 160 - suffixUnits - sepUnits;
    if (budget <= 0) return suffix;
    return `${truncateGsm7(prefix, budget, ellipsis)}${separator}${suffix}`;
  }

  // UCS-2 (70 UTF-16 code units)
  if (suffix.length >= 70) return truncateUcs2(suffix, 70, '');
  const sepLen = prefix ? separator.length : 0;
  const budget = 70 - suffix.length - sepLen;
  if (budget <= 0) return suffix;
  return `${truncateUcs2(prefix, budget, ellipsis)}${separator}${suffix}`;
}

export async function hashSmsScopeKey(raw) {
  const bytes = new TextEncoder().encode(`sms-scope:${String(raw || '')}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function randomNonce() {
  const arr = new Uint32Array(2);
  crypto.getRandomValues(arr);
  return arr[0].toString(36) + arr[1].toString(36);
}

function parseUtcBuckets(nowISO) {
  const ms = nowISO ? Date.parse(nowISO) : Date.now();
  const d = Number.isNaN(ms) ? new Date() : new Date(ms);
  const iso = d.toISOString();
  return { iso, ms: d.getTime(), dayBucket: iso.slice(0, 10), monthBucket: iso.slice(0, 7) };
}

export async function readSmsCounterTotals(env, { scopeKey = 'all', secondaryScopeKey = null, nowISO } = {}) {
  if (!env || !env.DB || typeof env.DB.prepare !== 'function') throw new Error('missing_db');
  const { dayBucket, monthBucket } = parseUtcBuckets(nowISO);
  const hashedKey = scopeKey === 'all' ? 'all' : await hashSmsScopeKey(scopeKey);
  const hashedSecondary = (secondaryScopeKey && secondaryScopeKey !== 'all' && String(secondaryScopeKey) !== String(scopeKey))
    ? await hashSmsScopeKey(secondaryScopeKey) : hashedKey;
  const row = await env.DB.prepare(
    `SELECT
       MAX(COALESCE((SELECT segments FROM sms_send_counters WHERE scope = 'user' AND scope_key = ?1 AND bucket_date = ?2), 0),
           COALESCE((SELECT segments FROM sms_send_counters WHERE scope = 'user' AND scope_key = ?4 AND bucket_date = ?2), 0)) AS user_day,
       MAX(COALESCE((SELECT SUM(segments) FROM sms_send_counters WHERE scope = 'user' AND scope_key = ?1 AND bucket_date >= date(?2, '-29 days')), 0),
           COALESCE((SELECT SUM(segments) FROM sms_send_counters WHERE scope = 'user' AND scope_key = ?4 AND bucket_date >= date(?2, '-29 days')), 0)) AS user_30d,
       COALESCE((SELECT segments FROM sms_send_counters WHERE scope = 'global' AND scope_key = 'all' AND bucket_date = ?2), 0) AS global_day,
       COALESCE((SELECT segments FROM sms_send_counters WHERE scope = 'global' AND scope_key = 'all' AND bucket_date = ?3), 0) AS global_month`
  ).bind(hashedKey, dayBucket, monthBucket, hashedSecondary).first();
  if (!row) return { user_day: 0, user_30d: 0, global_day: 0, global_month: 0, dayBucket, monthBucket };
  return {
    user_day: Number(row.user_day) || 0, user_30d: Number(row.user_30d) || 0,
    global_day: Number(row.global_day) || 0, global_month: Number(row.global_month) || 0, dayBucket, monthBucket,
  };
}

/** Atomically check and reserve segments across user_id + phone + global caps via DB.batch (fail-closed). */
export async function reserveSmsSegments(env, { scopeKey, secondaryScopeKey = null, segments = 1, nowISO } = {}) {
  const seg = Number(segments) || 0;
  if (!scopeKey || seg < 1 || !env || !env.DB || typeof env.DB.prepare !== 'function' || typeof env.DB.batch !== 'function') {
    console.error(JSON.stringify({ event: 'sms_gate', status: 'refused_db_error', detail: 'db_or_batch_missing' }));
    return { allowed: false, reason: 'refused_db_error' };
  }
  const { iso, dayBucket, monthBucket } = parseUtcBuckets(nowISO);
  const key = await hashSmsScopeKey(scopeKey);
  const key2 = (secondaryScopeKey && String(secondaryScopeKey) !== String(scopeKey))
    ? await hashSmsScopeKey(secondaryScopeKey)
    : key;
  const stamp = `${iso}#${randomNonce()}`;

  try {
    // s1 conditionally inserts/increments the primary user/phone bucket ONLY when ALL caps
    // (including secondaryScopeKey when distinct) have room, stamping updated_at = stamp.
    const s1 = env.DB.prepare(
      `INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
       SELECT 'user', ?1, ?2, ?4, ?5
        WHERE COALESCE((SELECT segments FROM sms_send_counters WHERE scope = 'user' AND scope_key = ?1 AND bucket_date = ?2), 0) + ?4 <= ${SMS_CAPS.USER_DAILY}
          AND COALESCE((SELECT SUM(segments) FROM sms_send_counters WHERE scope = 'user' AND scope_key = ?1 AND bucket_date >= date(?2, '-29 days')), 0) + ?4 <= ${SMS_CAPS.USER_30D}
          AND COALESCE((SELECT segments FROM sms_send_counters WHERE scope = 'user' AND scope_key = ?6 AND bucket_date = ?2), 0) + ?4 <= ${SMS_CAPS.USER_DAILY}
          AND COALESCE((SELECT SUM(segments) FROM sms_send_counters WHERE scope = 'user' AND scope_key = ?6 AND bucket_date >= date(?2, '-29 days')), 0) + ?4 <= ${SMS_CAPS.USER_30D}
          AND COALESCE((SELECT segments FROM sms_send_counters WHERE scope = 'global' AND scope_key = 'all' AND bucket_date = ?2), 0) + ?4 <= ${SMS_CAPS.GLOBAL_DAILY}
          AND COALESCE((SELECT segments FROM sms_send_counters WHERE scope = 'global' AND scope_key = 'all' AND bucket_date = ?3), 0) + ?4 <= ${SMS_CAPS.GLOBAL_MONTHLY}
       ON CONFLICT(scope, scope_key, bucket_date) DO UPDATE SET
         segments = sms_send_counters.segments + excluded.segments,
         updated_at = excluded.updated_at`
    ).bind(key, dayBucket, monthBucket, seg, stamp, key2);

    const s2 = env.DB.prepare(
      `INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
       SELECT 'global', 'all', ?2, ?3, ?4
        WHERE EXISTS (SELECT 1 FROM sms_send_counters WHERE scope = 'user' AND scope_key = ?1 AND bucket_date = ?2 AND updated_at = ?4)
       ON CONFLICT(scope, scope_key, bucket_date) DO UPDATE SET
         segments = sms_send_counters.segments + excluded.segments,
         updated_at = excluded.updated_at`
    ).bind(key, dayBucket, seg, stamp);

    const s3 = env.DB.prepare(
      `INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
       SELECT 'global', 'all', ?3, ?4, ?5
        WHERE EXISTS (SELECT 1 FROM sms_send_counters WHERE scope = 'user' AND scope_key = ?1 AND bucket_date = ?2 AND updated_at = ?5)
       ON CONFLICT(scope, scope_key, bucket_date) DO UPDATE SET
         segments = sms_send_counters.segments + excluded.segments,
         updated_at = excluded.updated_at`
    ).bind(key, dayBucket, monthBucket, seg, stamp);

    const batchStmts = [s1, s2, s3];
    if (key2 !== key) {
      const s1b = env.DB.prepare(
        `INSERT INTO sms_send_counters (scope, scope_key, bucket_date, segments, updated_at)
         SELECT 'user', ?2, ?3, ?4, ?5
          WHERE EXISTS (SELECT 1 FROM sms_send_counters WHERE scope = 'user' AND scope_key = ?1 AND bucket_date = ?3 AND updated_at = ?5)
         ON CONFLICT(scope, scope_key, bucket_date) DO UPDATE SET
           segments = sms_send_counters.segments + excluded.segments,
           updated_at = excluded.updated_at`
      ).bind(key, key2, dayBucket, seg, stamp);
      batchStmts.push(s1b);
    }

    const res = await env.DB.batch(batchStmts);
    if (!Array.isArray(res) || res.length < batchStmts.length || !res[0] || !res[0].meta) {
      console.error(JSON.stringify({ event: 'sms_gate', status: 'refused_db_error', detail: 'malformed_batch_result' }));
      return { allowed: false, reason: 'refused_db_error' };
    }
    const allowed = Number(res[0].meta.changes) > 0;
    const counts = await readSmsCounterTotals(env, { scopeKey, secondaryScopeKey, nowISO: iso });

    if (!allowed) {
      let cap = 'cap_exhausted';
      if (counts.global_month + seg > SMS_CAPS.GLOBAL_MONTHLY) cap = 'global_monthly';
      else if (counts.global_day + seg > SMS_CAPS.GLOBAL_DAILY) cap = 'global_daily';
      else if (counts.user_30d + seg > SMS_CAPS.USER_30D) cap = 'user_30d';
      else if (counts.user_day + seg > SMS_CAPS.USER_DAILY) cap = 'user_daily';
      console.warn(JSON.stringify({ event: 'sms_meter', alert: 'cap_exhausted', cap, scope_key: key, counts }));
      return { allowed: false, reason: 'cap_exhausted', cap, counts };
    }

    if (counts.global_month >= SMS_CAPS.GLOBAL_MONTHLY_WARN) {
      console.warn(JSON.stringify({ event: 'sms_meter', alert: counts.global_month >= SMS_CAPS.GLOBAL_MONTHLY ? 'cap_exhausted' : 'cap_warning', global_month: counts.global_month, cap: SMS_CAPS.GLOBAL_MONTHLY }));
    }
    return { allowed: true, counts };
  } catch (err) {
    console.error(JSON.stringify({ event: 'sms_gate', status: 'refused_db_error', error: (err && err.message) || 'd1_batch_failed' }));
    return { allowed: false, reason: 'refused_db_error' };
  }
}

/** Inbound webhook loop guard (<=1 unclear/checkin_id, <=3 replies/phone/rolling 60m; fail-closed). */
export async function checkAndRecordReplyLoopGuard(env, { phone, checkinId = null, isUnclear = false, nowISO } = {}) {
  if (!phone || !env || !env.DB || typeof env.DB.prepare !== 'function' || typeof env.DB.batch !== 'function') {
    console.error(JSON.stringify({ event: 'sms_gate', status: 'refused_db_error', detail: 'loop_guard_db_missing' }));
    return { allowed: false, reason: 'refused_db_error' };
  }
  const { iso, ms } = parseUtcBuckets(nowISO);
  const cutoff = new Date(ms - SMS_CAPS.REPLY_WINDOW_MINUTES * 60 * 1000).toISOString();
  const hPhone = await hashSmsScopeKey(phone);
  const pLo = `phone:${hPhone}:`;
  const pHi = `phone:${hPhone};`;
  const slotKey = `${pLo}${iso}#${randomNonce()}`;

  try {
    const pruneStmt = env.DB.prepare(
      `DELETE FROM sms_reply_guard WHERE guard_key >= ?1 AND guard_key < ?2 AND window_start <= ?3`
    ).bind(pLo, pHi, cutoff);

    if (isUnclear && checkinId) {
      const unclearKey = `unclear:${await hashSmsScopeKey(checkinId)}`;
      const res = await env.DB.batch([
        pruneStmt,
        env.DB.prepare(
          `INSERT INTO sms_reply_guard (guard_key, count, window_start, updated_at)
           SELECT ?1, 1, ?2, ?3
            WHERE COALESCE((SELECT count FROM sms_reply_guard WHERE guard_key = ?1), 0) < ${SMS_CAPS.UNCLEAR_PER_CHECKIN_LIMIT}
              AND (SELECT COUNT(*) FROM sms_reply_guard WHERE guard_key >= ?4 AND guard_key < ?5 AND window_start > ?6) < ${SMS_CAPS.REPLY_WINDOW_LIMIT}
           ON CONFLICT(guard_key) DO UPDATE SET count = sms_reply_guard.count + 1, updated_at = excluded.updated_at`
        ).bind(unclearKey, iso, slotKey, pLo, pHi, cutoff),
        env.DB.prepare(
          `INSERT INTO sms_reply_guard (guard_key, count, window_start, updated_at)
           SELECT ?1, 1, ?2, ?2
            WHERE EXISTS (SELECT 1 FROM sms_reply_guard WHERE guard_key = ?3 AND updated_at = ?1)`
        ).bind(slotKey, iso, unclearKey),
      ]);
      if (!res || !res[2] || !res[2].meta || !(Number(res[2].meta.changes) > 0)) {
        const uRow = await env.DB.prepare(`SELECT count FROM sms_reply_guard WHERE guard_key = ?1`).bind(unclearKey).first();
        const hitUnclear = Number(uRow && uRow.count) >= SMS_CAPS.UNCLEAR_PER_CHECKIN_LIMIT;
        const reason = hitUnclear ? 'unclear_checkin_limit' : 'phone_hourly_limit';
        console.warn(JSON.stringify({ event: 'sms_loop_guard_suppressed', reason, ...(hitUnclear ? { checkin_id: checkinId } : {}) }));
        return { allowed: false, reason };
      }
      return { allowed: true };
    }

    const res = await env.DB.batch([
      pruneStmt,
      env.DB.prepare(
        `INSERT INTO sms_reply_guard (guard_key, count, window_start, updated_at)
         SELECT ?1, 1, ?2, ?2
          WHERE (SELECT COUNT(*) FROM sms_reply_guard WHERE guard_key >= ?3 AND guard_key < ?4 AND window_start > ?5) < ${SMS_CAPS.REPLY_WINDOW_LIMIT}`
      ).bind(slotKey, iso, pLo, pHi, cutoff),
    ]);
    if (!res || !res[1] || !res[1].meta || !(Number(res[1].meta.changes) > 0)) {
      console.warn(JSON.stringify({ event: 'sms_loop_guard_suppressed', reason: 'phone_hourly_limit' }));
      return { allowed: false, reason: 'phone_hourly_limit' };
    }
    return { allowed: true };
  } catch (err) {
    console.error(JSON.stringify({ event: 'sms_gate', status: 'refused_db_error', error: (err && err.message) || 'loop_guard_d1_failed' }));
    return { allowed: false, reason: 'refused_db_error' };
  }
}
