// Meta Conversions API relay for the zanzan-guide site.
//
// The browser page calls this after its own Meta pixel event, forwarding only
// the event that page itself fires. Because this endpoint holds the server-side
// META_CAPI_TOKEN, it only accepts same-site browser requests and only the
// event names / custom_data fields the site actually sends:
//   InitiateCheckout, Contact, ViewContent (standard pixel events)
//   ScrollDepth (custom pixel event)
// Test routing (?test_event_code= or body.test_event_code) is rejected here;
// when META_TEST_EVENT_CODE is set on the Pages project, that value is used
// for every forwarded event instead of anything supplied by the caller.

const ALLOWED_EVENTS = new Set(["PageView", "ViewContent", "InitiateCheckout", "Contact", "ScrollDepth"]);
const ALLOWED_ORIGIN_HOSTS = new Set(["zanzan-guide.fromy.kr", "guide.fromy.kr"]);
const MAX_BODY_BYTES = 8 * 1024;
const EVENT_NAME_MAX = 40;
const EVENT_ID_MAX = 100;
const EVENT_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/;
const STRING_FIELD_LIMITS = { content_name: 200, content_category: 60, content_type: 40 };
const FBP_FBC_PATTERN = /^fb\.[0-9]+\.[0-9]+\.[A-Za-z0-9._-]{1,250}$/;
const TEST_EVENT_CODE_PATTERN = /^TEST\d+$/;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT = 120;
const DEFAULT_PIXEL_ID = "1714192053597498";
const DEFAULT_SOURCE_URL = "https://zanzan-guide.fromy.kr/";

// Best-effort, per-isolate throttle (no extra KV/D1 writes).
const buckets = new Map();

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function parseUrl(value) {
  try {
    return new URL(String(value));
  } catch (e) {
    return null;
  }
}

function hostsFor(request) {
  const hosts = new Set(ALLOWED_ORIGIN_HOSTS);
  const own = parseUrl(request.url);
  if (own) hosts.add(own.hostname.toLowerCase());
  const hostHeader = request.headers.get("host");
  if (hostHeader) hosts.add(hostHeader.split(":")[0].toLowerCase());
  return hosts;
}

function hostAllowed(value, hosts) {
  const parsed = parseUrl(value);
  if (!parsed) return null;
  if (parsed.protocol !== "https:" && parsed.hostname !== "localhost") return null;
  if (!hosts.has(parsed.hostname.toLowerCase())) return null;
  return parsed;
}

// Same-site browser requests carry Origin on POST (sendBeacon included); when
// Origin is stripped, fall back to Referer. Anything else is refused.
function sourceAllowed(request, hosts) {
  const origin = request.headers.get("origin");
  if (origin) return Boolean(hostAllowed(origin, hosts));
  const referer = request.headers.get("referer");
  if (referer) return Boolean(hostAllowed(referer, hosts));
  return false;
}

function cleanCustomData(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out = {};
  let count = 0;
  for (const [key, raw] of Object.entries(value)) {
    if (count >= 6) break;
    if (Object.prototype.hasOwnProperty.call(STRING_FIELD_LIMITS, key)) {
      if (typeof raw !== "string") continue;
      const text = raw.replace(/[\u0000-\u001F\u007F]+/g, " ").trim().slice(0, STRING_FIELD_LIMITS[key]);
      if (text) {
        out[key] = text;
        count += 1;
      }
    } else if (key === "percent") {
      const percent = typeof raw === "number" ? raw : NaN;
      if (Number.isFinite(percent) && percent >= 0 && percent <= 100) {
        out.percent = percent;
        count += 1;
      }
    }
  }
  return count > 0 ? out : undefined;
}

function cleanFbParam(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return FBP_FBC_PATTERN.test(text) ? text : undefined;
}

function rateLimited(ip) {
  const now = Date.now();
  const record = buckets.get(ip);
  if (!record || record.until <= now) {
    buckets.set(ip, { count: 1, until: now + RATE_WINDOW_MS });
    if (buckets.size > 5000) {
      for (const [key, value] of buckets) {
        if (value.until <= now) buckets.delete(key);
      }
    }
    return false;
  }
  record.count += 1;
  return record.count > RATE_LIMIT;
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const token = env.META_CAPI_TOKEN;
  const pixelId = /^\d{5,20}$/.test(String(env.META_PIXEL_ID ?? "")) ? String(env.META_PIXEL_ID) : DEFAULT_PIXEL_ID;
  if (!token) {
    return json({ ok: true, skipped: "META_CAPI_TOKEN not set" });
  }

  const hosts = hostsFor(request);
  if (!sourceAllowed(request, hosts)) {
    return json({ ok: false, error: "forbidden_origin" }, 403);
  }

  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (rateLimited(ip)) {
    return json({ ok: false, error: "too_many_requests" }, 429);
  }

  const requestUrl = parseUrl(request.url);
  if (requestUrl && requestUrl.searchParams.has("test_event_code")) {
    return json({ ok: false, error: "test_event_code_not_allowed" }, 400);
  }

  let text;
  try {
    text = await request.text();
  } catch (e) {
    return json({ ok: false, error: "bad_request" }, 400);
  }
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
    return json({ ok: false, error: "too_large" }, 413);
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch (e) {
    return json({ ok: false, error: "bad_json" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ ok: false, error: "bad_json" }, 400);
  }
  if (Object.prototype.hasOwnProperty.call(body, "test_event_code")) {
    return json({ ok: false, error: "test_event_code_not_allowed" }, 400);
  }

  const eventName = typeof body.event_name === "string" ? body.event_name.trim() : "";
  if (!eventName || eventName.length > EVENT_NAME_MAX || !ALLOWED_EVENTS.has(eventName)) {
    return json({ ok: false, error: "event_not_allowed" }, 400);
  }

  const eventId = typeof body.event_id === "string" ? body.event_id.trim() : "";
  if (!eventId || eventId.length > EVENT_ID_MAX || !EVENT_ID_PATTERN.test(eventId)) {
    return json({ ok: false, error: "invalid_event_id" }, 400);
  }

  let sourceUrl = null;
  if (typeof body.event_source_url === "string" && body.event_source_url.trim()) {
    sourceUrl = hostAllowed(body.event_source_url.trim(), hosts);
    if (!sourceUrl) return json({ ok: false, error: "invalid_source_url" }, 400);
  } else if (request.headers.get("referer")) {
    sourceUrl = hostAllowed(request.headers.get("referer"), hosts);
  }
  const eventSourceUrl = sourceUrl ? sourceUrl.href : DEFAULT_SOURCE_URL;

  let cookies = {};
  const cookieHeader = request.headers.get("cookie");
  if (cookieHeader) {
    for (const part of cookieHeader.split(";")) {
      const i = part.indexOf("=");
      if (i > 0) cookies[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
  }

  const event = {
    event_name: eventName,
    event_time: Math.floor(Date.now() / 1000),
    event_id: eventId,
    event_source_url: eventSourceUrl,
    action_source: "website",
    user_data: {
      client_ip_address: ip !== "unknown" ? ip : undefined,
      client_user_agent: request.headers.get("user-agent") || undefined,
      fbp: cleanFbParam(body.fbp) || cleanFbParam(cookies._fbp),
      fbc: cleanFbParam(body.fbc) || cleanFbParam(cookies._fbc),
    },
    custom_data: cleanCustomData(body.custom_data),
  };
  const payload = { data: [event] };
  const envTestCode = String(env.META_TEST_EVENT_CODE ?? "").trim();
  if (TEST_EVENT_CODE_PATTERN.test(envTestCode)) payload.test_event_code = envTestCode;

  try {
    const res = await fetch(
      `https://graph.facebook.com/v21.0/${pixelId}/events?access_token=${encodeURIComponent(token)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      },
    );
    if (!res.ok) {
      let detail = "";
      try {
        const out = await res.json();
        detail = String(out?.error?.message ?? "").slice(0, 200);
      } catch (e) {
        detail = "";
      }
      console.error("capi_upstream_error", res.status, detail);
      return json({ ok: false, error: "upstream_error" }, 502);
    }
    return json({ ok: true });
  } catch (e) {
    console.error("capi_request_failed", String(e).slice(0, 200));
    return json({ ok: false, error: "upstream_unreachable" }, 502);
  }
}
