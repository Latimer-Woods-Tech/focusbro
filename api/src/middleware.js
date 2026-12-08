// ════════════════════════════════════════════════════════════
// FOCUSBRO MIDDLEWARE & UTILITIES
// Authentication, validation, error handling
// ════════════════════════════════════════════════════════════

// ── RATE LIMITING ──
export async function checkRateLimit(env, userId, limit = 100, windowMs = 60000) {
  const key = `ratelimit:${userId}`;
  const count = await env.KV_CACHE.get(key);
  const currentCount = count ? parseInt(count) : 0;
  
  if (currentCount >= limit) {
    return {
      allowed: false,
      remaining: 0,
      resetAt: new Date(Date.now() + windowMs).toISOString()
    };
  }
  
  // Increment counter
  await env.KV_CACHE.put(key, (currentCount + 1).toString(), {
    expirationTtl: Math.ceil(windowMs / 1000)
  });
  
  return {
    allowed: true,
    remaining: limit - currentCount - 1,
    resetAt: new Date(Date.now() + windowMs).toISOString()
  };
}

// ── INPUT VALIDATION ──
export function validateDeviceId(deviceId) {
  // UUID v4 format
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  return uuidRegex.test(deviceId);
}

// ── PER-REQUEST DYNAMIC CORS (#471b) ──
export const PRODUCTION_CORS_ORIGINS = Object.freeze([
  "https://focusbro.net",
  "https://www.focusbro.net"
]);

export const DEVELOPMENT_CORS_ORIGINS = Object.freeze([
  "http://localhost:8787",
  "http://127.0.0.1:8787"
]);

export function getAllowedCorsOrigins(env = null) {
  if (env && env.ENV === "development") {
    return [...PRODUCTION_CORS_ORIGINS, ...DEVELOPMENT_CORS_ORIGINS];
  }
  return [...PRODUCTION_CORS_ORIGINS];
}

export function isAllowedCorsOrigin(origin, env = null) {
  return typeof origin === "string" && getAllowedCorsOrigins(env).includes(origin);
}

export function getCorsHeaders(request = null, env = null) {
  let origin = null;
  if (typeof request === "string") {
    origin = request;
  } else if (request && request.headers && typeof request.headers.get === "function") {
    origin = request.headers.get("Origin");
  }
  if (!isAllowedCorsOrigin(origin, env)) {
    return {
      Vary: "Origin"
    };
  }
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin"
  };
}

export const corsHeaders = getCorsHeaders;

export function handleCORS(request = null, env = null) {
  return new Response(null, {
    status: 204,
    headers: getCorsHeaders(request, env)
  });
}

function isPublicDatasetPath(request) {
  if (!request || typeof request.url !== "string") return false;
  try {
    return new URL(request.url).pathname.startsWith("/api/public/");
  } catch {
    return false;
  }
}

export function withCorsHeaders(response, request = null, env = null) {
  const headers = new Headers(response.headers);
  // Anonymous public research figures under /api/public/* intentionally carry '*';
  // every non-/api/public/* route strips '*' and 'null' and enforces the origin allowlist.
  if (headers.get("Access-Control-Allow-Origin") === "*" && isPublicDatasetPath(request)) {
    return response;
  }
  const dynamicCors = getCorsHeaders(request, env);
  if (dynamicCors["Access-Control-Allow-Origin"]) {
    headers.set("Access-Control-Allow-Origin", dynamicCors["Access-Control-Allow-Origin"]);
    headers.set("Access-Control-Allow-Methods", dynamicCors["Access-Control-Allow-Methods"]);
    headers.set("Access-Control-Allow-Headers", dynamicCors["Access-Control-Allow-Headers"]);
    headers.set("Access-Control-Max-Age", dynamicCors["Access-Control-Max-Age"]);
  } else {
    headers.delete("Access-Control-Allow-Origin");
    headers.delete("Access-Control-Allow-Methods");
    headers.delete("Access-Control-Allow-Headers");
    headers.delete("Access-Control-Max-Age");
  }
  const existingVary = headers.get("Vary") || "";
  const parts = existingVary.split(",").map((s) => s.trim()).filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === "origin")) {
    parts.push("Origin");
  }
  headers.set("Vary", parts.join(", "));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

const JSON_NO_STORE = "no-store, must-revalidate, max-age=0";

export function jsonResponse(data, status = 200, request = null, env = null) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...getCorsHeaders(request, env),
      "Content-Type": "application/json",
      "Cache-Control": JSON_NO_STORE
    }
  });
}

// ── ERROR RESPONSE BUILDER ──
export function errorResponse(message, status = 400, details = null, request = null, env = null) {
  const body = {
    success: false,
    error: message,
    timestamp: new Date().toISOString()
  };

  if (details) {
    body.details = details;
  }

  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...getCorsHeaders(request, env),
      "Content-Type": "application/json"
    }
  });
}

// ── SUCCESS RESPONSE BUILDER ──
export function successResponse(data, status = 200, request = null, env = null) {
  return new Response(JSON.stringify({
    success: true,
    data,
    timestamp: new Date().toISOString()
  }), {
    status,
    headers: {
      ...getCorsHeaders(request, env),
      "Content-Type": "application/json"
    }
  });
}

// ── LOG EVENTS ──
export async function logEvent(env, userId, action, details = {}) {
  try {
    await env.DB.prepare(
      `INSERT INTO audit_logs (user_id, action, status, details, created_at)
       VALUES (?, ?, 'success', ?, datetime('now'))`
    ).bind(userId, action, JSON.stringify(details)).run();
  } catch (error) {
    // Silently fail to avoid blocking main flow
    console.debug('Audit log failed:', error.message);
  }
}

// ── GENERATE DEVICE FINGERPRINT ──
export function generateDeviceFingerprint(userAgent, acceptLanguage) {
  const data = `${userAgent}:${acceptLanguage}`;
  // Simple hash for demo (use crypto in production)
  let hash = 0;
  for (let i = 0; i < data.length; i++) {
    const char = data.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash |= 0;
  }
  return Math.abs(hash).toString(16);
}

// ── REQUEST CONTEXT EXTRACTION ──
export function extractRequestContext(request) {
  return {
    userAgent: request.headers.get('User-Agent'),
    acceptLanguage: request.headers.get('Accept-Language'),
    origin: request.headers.get('Origin'),
    ip: request.headers.get('CF-Connecting-IP'),
    country: request.headers.get('CF-IPCountry'),
    timestamp: new Date().toISOString()
  };
}

// ── DATA SIZE CALCULATOR ──
export function calculateDataSize(data) {
  return JSON.stringify(data).length;
}

// ── ENCRYPTION HELPERS (Basic - upgrade to libsodium in production) ──
export async function encryptData(data, _env) {
  // For now, just stringify and store as-is
  // In production, use proper encryption with keys from env
  return JSON.stringify(data);
}

export async function decryptData(encryptedData, _env) {
  // For now, just parse JSON
  // In production, use proper decryption
  return JSON.parse(encryptedData);
}

// ── DATABASE CLEANUP ──
export async function cleanupExpiredSessions(env) {
  try {
    const result = await env.DB.prepare(
      `DELETE FROM sessions 
       WHERE expires_at < datetime('now') 
       AND is_active = 1`
    ).run();
    
    return {
      success: true,
      deletedRows: result.meta.changes
    };
  } catch (error) {
    return {
      success: false,
      error: error.message
    };
  }
}

// ── FEATURE FLAGS ──
export async function checkFeatureFlag(env, userId, feature) {
  const key = `feature:${feature}:${userId}`;
  const value = await env.KV_CACHE.get(key);
  return value === 'enabled';
}

// ── UTILITY: Generate UUID ──
export function generateUUID() {
  // FBQ-17 R6: user, session and jti ids are credentials-adjacent — a CSPRNG v4
  // UUID, never Math.random (predictable from a handful of outputs).
  return crypto.randomUUID();
}
