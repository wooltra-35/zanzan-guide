// Julianna memorial free-stay event board, backed by the existing ZZ_HITS KV.
//
//   GET    /api/julianna  -> public list (masked names, never any contact data;
//                            phone / stayDate / bookerName are never returned)
//   POST   /api/julianna  -> create an entry (phone 10-11 digits, stored privately)
//                            {action:"verify", id, code} unlocks one entry for editing
//   PUT    /api/julianna  -> update an entry after checking the 4-digit code
//   DELETE /api/julianna  -> delete an entry after checking the 4-digit code
//
// KV keys live under "julianna:entry:<id>" only, so the visitor counter keys
// ("total", "day:YYYY-MM-DD") can never collide with event data.
//
// Private fields kept in KV for the host only: phone (full mobile number for
// selection/RSVP contact), stayDate (YYYY-MM-DD) and bookerName (stay guests
// only). The edit/delete code is the phone's last 4 digits, stored only as a
// salted SHA-256 hash. These are returned only in owner-verified
// editableEntry(), never in publicEntry().

const PREFIX = "julianna:entry:";
const MAX_BODY_BYTES = 16 * 1024;
const NAME_MAX = 30;
const BOOKER_MAX = 40;
const MESSAGE_MIN = 2;
const MESSAGE_MAX = 800;
const ROOMS = new Set(["zan1", "zan2", "any"]);
const STAY_TYPES = new Set(["stayed", "not_stayed"]);
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const FAIL_LIMIT = 6;
const CREATE_WINDOW_MS = 60 * 60 * 1000;
const CREATE_LIMIT = 10;
const MAX_LIST_KEYS = 1000;

// Personal data retention: the consent text promises destruction within one
// month after the event (free-stay day, Nov 3) of the entry's cycle. Each KV
// entry stores its expiresAt and every put() carries the remaining TTL, so an
// entry is removed automatically and an edit can never extend retention.
const CYCLE_DEADLINE_MONTH = 10;
const CYCLE_DEADLINE_DAY = 3;
const EVENT_MONTH = 11;
const EVENT_DAY = 3;
const RETENTION_DAYS_AFTER_EVENT = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_TTL_SECONDS = 60;

// Best-effort, per-isolate throttles (no extra KV writes on failed attempts).
const failures = new Map();
const creations = new Map();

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

function kvMissing() {
  return json(
    { ok: false, error: "kv_unbound", message: "지금은 참여를 저장할 수 없습니다. 잠시 후 다시 시도해 주세요." },
    503,
  );
}

function serverError() {
  return json(
    { ok: false, error: "server_error", message: "일시적인 오류가 발생했습니다. 잠시 후 다시 시도해 주세요." },
    500,
  );
}

function tooManyAttempts() {
  return json(
    { ok: false, error: "too_many_attempts", message: "시도 횟수가 많아 잠시 잠겨 있습니다. 10분 후에 다시 시도해 주세요." },
    429,
  );
}

function tooManyCreations() {
  return json(
    { ok: false, error: "too_many_requests", message: "짧은 시간에 참여가 많았습니다. 잠시 후 다시 시도해 주세요." },
    429,
  );
}

// Names containing angle brackets are rejected here; every stored string is
// HTML-escaped on the page before it is placed into markup.
function cleanLine(value, max) {
  return String(value ?? "")
    .replace(/[\u0000-\u001F\u007F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function cleanMessage(value) {
  return String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function isCode(value) {
  return /^\d{4}$/.test(String(value ?? "").trim());
}

function isId(value) {
  return /^[a-zA-Z0-9-]{1,64}$/.test(String(value ?? "").trim());
}

function phoneDigits(value) {
  return String(value ?? "").replace(/\D/g, "");
}

function isPhoneDigits(digits) {
  return /^\d{10,11}$/.test(String(digits ?? ""));
}

function kstToday() {
  return new Date(Date.now() + KST_OFFSET_MS).toISOString().slice(0, 10);
}

// Same rule as the page's nextCycleYear(): entries posted after the Oct 3
// deadline belong to the following year's cycle.
export function cycleYearFor(date) {
  const kst = new Date(date.getTime() + KST_OFFSET_MS);
  const year = kst.getUTCFullYear();
  const month = kst.getUTCMonth() + 1;
  const day = kst.getUTCDate();
  return month > CYCLE_DEADLINE_MONTH || (month === CYCLE_DEADLINE_MONTH && day > CYCLE_DEADLINE_DAY) ? year + 1 : year;
}

// Latest moment an entry of this cycle may be kept: one month after the
// Nov 3 stay day (Dec 3 00:00 KST of the same cycle year).
export function disposalAtForCycle(cycleYear) {
  const eventStartMs = Date.UTC(cycleYear, EVENT_MONTH - 1, EVENT_DAY) - KST_OFFSET_MS;
  return eventStartMs + RETENTION_DAYS_AFTER_EVENT * DAY_MS;
}

function entryExpiresAtMs(entry) {
  const stored = Date.parse(String(entry?.expiresAt ?? ""));
  if (Number.isFinite(stored)) return stored;
  const created = Date.parse(String(entry?.createdAt ?? ""));
  if (Number.isFinite(created)) return disposalAtForCycle(cycleYearFor(new Date(created)));
  return disposalAtForCycle(cycleYearFor(new Date()));
}

// Real calendar date in YYYY-MM-DD form, from 2022-01-01 onward (matches the
// date input's min).
function isStayDate(value) {
  const text = String(value ?? "");
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return false;
  if (text < "2022-01-01") return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function validateEntry(data, options = {}) {
  const name = cleanLine(data.name, NAME_MAX + 1);
  if (!name) return { error: { field: "name", message: "이름을 적어 주세요." } };
  if ([...name].length > NAME_MAX) {
    return { error: { field: "name", message: `이름은 ${NAME_MAX}자 이내로 적어 주세요.` } };
  }
  if (/[<>]/.test(name)) {
    return { error: { field: "name", message: "이름에는 < 또는 > 문자를 사용할 수 없습니다." } };
  }

  // Full mobile number for selection/RSVP contact — private in KV.
  // On create it is required; on edit a blank value keeps the stored phone.
  const phone = phoneDigits(data.phone);
  if (options.requirePhone) {
    if (!String(data.phone ?? "").trim()) {
      return { error: { field: "phone", message: "연락처(휴대폰 번호)를 적어 주세요." } };
    }
    if (!isPhoneDigits(phone)) {
      return { error: { field: "phone", message: "연락처(휴대폰 번호)를 숫자 10~11자리로 적어 주세요." } };
    }
  } else if (phone && !isPhoneDigits(phone)) {
    return { error: { field: "phone", message: "연락처(휴대폰 번호)를 숫자 10~11자리로 적어 주세요." } };
  }

  // "guest" is accepted as an alias of the canonical "stayed" value.
  let stayType = String(data.stayType ?? "").trim();
  if (stayType === "guest") stayType = "stayed";
  if (!STAY_TYPES.has(stayType)) {
    return { error: { field: "stay", message: "숙박 여부를 선택해 주세요." } };
  }

  // Stay guests must prove the stay: exact check-in date + booking name.
  // Both stay private in KV (never in the public list).
  let stayDate = "";
  let bookerName = "";
  if (stayType === "stayed") {
    stayDate = String(data.stayDate ?? "").trim();
    if (!stayDate) {
      return { error: { field: "stayDate", message: "체크인(숙박) 날짜를 선택해 주세요." } };
    }
    if (!isStayDate(stayDate)) {
      return { error: { field: "stayDate", message: "체크인 날짜를 YYYY-MM-DD 형식으로 다시 확인해 주세요." } };
    }
    if (stayDate > kstToday()) {
      return { error: { field: "stayDate", message: "체크인 날짜는 오늘 이후로 선택할 수 없습니다." } };
    }
    bookerName = cleanLine(data.bookerName, BOOKER_MAX + 1);
    if (!bookerName) {
      return { error: { field: "bookerName", message: "예약자 성함을 적어 주세요." } };
    }
    if ([...bookerName].length > BOOKER_MAX) {
      return { error: { field: "bookerName", message: `예약자 성함은 ${BOOKER_MAX}자 이내로 적어 주세요.` } };
    }
    if (/[<>]/.test(bookerName)) {
      return { error: { field: "bookerName", message: "예약자 성함에는 < 또는 > 문자를 사용할 수 없습니다." } };
    }
  }

  const room = String(data.room ?? "");
  if (!ROOMS.has(room)) {
    return { error: { field: "room", message: "희망 객실을 선택해 주세요." } };
  }

  const message = cleanMessage(data.message);
  const length = [...message].length;
  if (!message) {
    return { error: { field: "message", message: "어머님과 함께 잔잔을 방문하고 싶은 이유를 적어 주세요." } };
  }
  if (length < MESSAGE_MIN) {
    return { error: { field: "message", message: "마음을 조금 더 적어 주세요." } };
  }
  if (length > MESSAGE_MAX) {
    return { error: { field: "message", message: `참여글은 ${MESSAGE_MAX}자 이내로 적어 주세요.` } };
  }

  return { value: { name, phone, stayType, stayDate, bookerName, room, message } };
}

// 김수현 -> 김*현, 김수 -> 김*, 네 글자 이상 -> 첫 글자 + * + 끝 글자
function maskName(name) {
  const chars = [...String(name ?? "").trim()];
  const length = chars.length;
  if (length === 0) return "";
  if (length === 1) return `${chars[0]}*`;
  if (length === 2) return `${chars[0]}*`;
  if (length === 3) return `${chars[0]}*${chars[2]}`;
  return `${chars[0]}${"*".repeat(Math.min(length - 2, 3))}${chars[length - 1]}`;
}

function toHex(buffer) {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function randomHex(bytes = 16) {
  const array = new Uint8Array(bytes);
  crypto.getRandomValues(array);
  return [...array].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hashCode(code, salt) {
  const data = new TextEncoder().encode(`julianna:${salt}:${String(code ?? "").trim()}`);
  return toHex(await crypto.subtle.digest("SHA-256", data));
}

function timingSafeEqual(left, right) {
  const a = String(left ?? "");
  const b = String(right ?? "");
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Never includes codeSalt / codeHash / phone / stayDate / bookerName /
// privacyConsent / consentedAt or the raw name. The public board shows only
// the masked name, badge, room, message and timestamps.
function publicEntry(entry) {
  return {
    id: entry.id,
    name: maskName(entry.name),
    stayType: entry.stayType,
    room: entry.room,
    message: entry.message,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

// Returned only after the owner's 4-digit code has been verified.
function editableEntry(entry) {
  const stayed = entry.stayType === "stayed";
  return {
    id: entry.id,
    name: entry.name,
    phone: entry.phone || "",
    stayType: entry.stayType,
    stayDate: stayed ? entry.stayDate || "" : "",
    bookerName: stayed ? entry.bookerName || "" : "",
    room: entry.room,
    message: entry.message,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

async function readJson(request) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared && declared > MAX_BODY_BYTES) {
    return { error: "too_large", status: 413, message: "요청이 너무 큽니다." };
  }
  let text;
  try {
    text = await request.text();
  } catch (e) {
    return { error: "bad_request", status: 400, message: "요청을 읽지 못했습니다." };
  }
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
    return { error: "too_large", status: 413, message: "요청이 너무 큽니다." };
  }
  if (!text.trim()) {
    return { error: "bad_request", status: 400, message: "요청 내용이 비어 있습니다." };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return { error: "bad_json", status: 400, message: "요청 형식을 읽지 못했습니다." };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { error: "bad_json", status: 400, message: "요청 형식을 읽지 못했습니다." };
  }
  return { data };
}

function clientIp(request) {
  return request.headers.get("cf-connecting-ip") || "unknown";
}

function throttleKey(context, id) {
  return `${clientIp(context.request)}:${id}`;
}

function isThrottled(key) {
  const record = failures.get(key);
  if (!record) return false;
  if (record.until <= Date.now()) {
    failures.delete(key);
    return false;
  }
  return record.count >= FAIL_LIMIT;
}

function noteFailure(key) {
  const now = Date.now();
  const record = failures.get(key);
  if (!record || record.until <= now) failures.set(key, { count: 1, until: now + FAIL_WINDOW_MS });
  else record.count += 1;
  if (failures.size > 5000) {
    for (const [entryKey, value] of failures) {
      if (value.until <= now) failures.delete(entryKey);
    }
  }
}

function allowCreation(ip) {
  const now = Date.now();
  const record = creations.get(ip);
  if (!record || record.until <= now) {
    creations.set(ip, { count: 1, until: now + CREATE_WINDOW_MS });
    if (creations.size > 5000) {
      for (const [entryKey, value] of creations) {
        if (value.until <= now) creations.delete(entryKey);
      }
    }
    return true;
  }
  if (record.count >= CREATE_LIMIT) return false;
  record.count += 1;
  return true;
}

async function listEntries(kv) {
  const keys = [];
  let cursor;
  do {
    const page = await kv.list({ prefix: PREFIX, cursor });
    keys.push(...page.keys);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && keys.length < MAX_LIST_KEYS);

  const values = await Promise.all(
    keys.slice(0, MAX_LIST_KEYS).map((key) => kv.get(key.name, "json").catch(() => null)),
  );
  const nowMs = Date.now();
  return values.filter(
    (entry) => entry && typeof entry === "object" && typeof entry.id === "string" && entryExpiresAtMs(entry) > nowMs,
  );
}

async function loadEntry(kv, id) {
  const entry = await kv.get(PREFIX + id, "json");
  if (!entry || typeof entry !== "object" || entry.id !== id) return null;
  if (entryExpiresAtMs(entry) <= Date.now()) return null;
  return entry;
}

export async function onRequestGet(context) {
  const kv = context.env?.ZZ_HITS;
  if (!kv) return kvMissing();
  try {
    const entries = await listEntries(kv);
    entries.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    const list = entries.map(publicEntry);
    return json({ ok: true, count: list.length, entries: list });
  } catch (e) {
    return serverError();
  }
}

export async function onRequestPost(context) {
  const kv = context.env?.ZZ_HITS;
  if (!kv) return kvMissing();
  const parsed = await readJson(context.request);
  if (parsed.error) return json({ ok: false, error: parsed.error, message: parsed.message }, parsed.status);
  const data = parsed.data;

  // Unlock one entry for editing after the owner enters the 4-digit code.
  if (data.action === "verify") {
    const id = String(data.id ?? "").trim();
    const code = String(data.code ?? "").trim();
    if (!isId(id)) {
      return json({ ok: false, error: "not_found", message: "글을 찾을 수 없습니다. 이미 삭제되었을 수 있습니다." }, 404);
    }
    if (!isCode(code)) {
      return json({ ok: false, error: "invalid_code", message: "연락처 뒷 4자리를 숫자 4자리로 적어 주세요." }, 400);
    }
    const key = throttleKey(context, id);
    if (isThrottled(key)) return tooManyAttempts();
    try {
      const entry = await loadEntry(kv, id);
      if (!entry) {
        return json({ ok: false, error: "not_found", message: "글을 찾을 수 없습니다. 이미 삭제되었을 수 있습니다." }, 404);
      }
      const hash = await hashCode(code, entry.codeSalt);
      if (!timingSafeEqual(hash, entry.codeHash)) {
        noteFailure(key);
        return json({ ok: false, error: "invalid_code", message: "연락처 뒷 4자리가 일치하지 않습니다." }, 403);
      }
      failures.delete(key);
      return json({ ok: true, entry: editableEntry(entry) });
    } catch (e) {
      return serverError();
    }
  }

  // Create a new entry. The phone stays private (host contact for selection);
  // only its last 4 digits become the hashed edit/delete code.
  const checked = validateEntry(data, { requirePhone: true });
  if (checked.error) {
    return json({ ok: false, error: "invalid_input", field: checked.error.field, message: checked.error.message }, 400);
  }
  if (data.privacyConsent !== true) {
    return json({ ok: false, error: "invalid_input", field: "privacyConsent", message: "개인정보 수집·이용에 동의해 주세요." }, 400);
  }
  if (!allowCreation(clientIp(context.request))) return tooManyCreations();

  try {
    const salt = randomHex(16);
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const expiresAtMs = disposalAtForCycle(cycleYearFor(new Date(nowMs)));
    const entry = {
      id: crypto.randomUUID(),
      ...checked.value,
      privacyConsent: true,
      consentedAt: now,
      codeSalt: salt,
      codeHash: await hashCode(checked.value.phone.slice(-4), salt),
      createdAt: now,
      updatedAt: now,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
    const ttl = Math.floor((expiresAtMs - nowMs) / 1000);
    await kv.put(PREFIX + entry.id, JSON.stringify(entry), { expirationTtl: Math.max(MIN_TTL_SECONDS, ttl) });
    return json({ ok: true, entry: publicEntry(entry) }, 201);
  } catch (e) {
    return serverError();
  }
}

export async function onRequestPut(context) {
  const kv = context.env?.ZZ_HITS;
  if (!kv) return kvMissing();
  const parsed = await readJson(context.request);
  if (parsed.error) return json({ ok: false, error: parsed.error, message: parsed.message }, parsed.status);
  const data = parsed.data;

  const id = String(data.id ?? "").trim();
  const code = String(data.code ?? "").trim();
  if (!isId(id)) {
    return json({ ok: false, error: "not_found", message: "글을 찾을 수 없습니다. 이미 삭제되었을 수 있습니다." }, 404);
  }
  if (!isCode(code)) {
    return json({ ok: false, error: "invalid_code", message: "연락처 뒷 4자리를 숫자 4자리로 적어 주세요." }, 400);
  }
  const checked = validateEntry(data);
  if (checked.error) {
    return json({ ok: false, error: "invalid_input", field: checked.error.field, message: checked.error.message }, 400);
  }
  const key = throttleKey(context, id);
  if (isThrottled(key)) return tooManyAttempts();

  try {
    const entry = await loadEntry(kv, id);
    if (!entry) {
      return json({ ok: false, error: "not_found", message: "글을 찾을 수 없습니다. 이미 삭제되었을 수 있습니다." }, 404);
    }
    const hash = await hashCode(code, entry.codeSalt);
    if (!timingSafeEqual(hash, entry.codeHash)) {
      noteFailure(key);
      return json({ ok: false, error: "invalid_code", message: "연락처 뒷 4자리가 일치하지 않습니다." }, 403);
    }
    failures.delete(key);
    const expiresAtMs = entryExpiresAtMs(entry);
    const ttl = Math.floor((expiresAtMs - Date.now()) / 1000);
    if (ttl < MIN_TTL_SECONDS) {
      // Retention period is over: keep it deleted instead of extending it.
      return json({ ok: false, error: "not_found", message: "글을 찾을 수 없습니다. 이미 삭제되었을 수 있습니다." }, 404);
    }
    const updated = {
      ...entry,
      ...checked.value,
      updatedAt: new Date().toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
    if (checked.value.phone) {
      // Phone changed (or re-entered): the edit/delete code becomes its last 4 digits.
      const salt = randomHex(16);
      updated.codeSalt = salt;
      updated.codeHash = await hashCode(checked.value.phone.slice(-4), salt);
    } else {
      // Blank phone on edit keeps the stored phone and code.
      updated.phone = entry.phone || "";
    }
    await kv.put(PREFIX + id, JSON.stringify(updated), { expirationTtl: ttl });
    return json({ ok: true, entry: publicEntry(updated) });
  } catch (e) {
    return serverError();
  }
}

export async function onRequestDelete(context) {
  const kv = context.env?.ZZ_HITS;
  if (!kv) return kvMissing();
  const parsed = await readJson(context.request);
  if (parsed.error) return json({ ok: false, error: parsed.error, message: parsed.message }, parsed.status);
  const data = parsed.data;

  const id = String(data.id ?? "").trim();
  const code = String(data.code ?? "").trim();
  if (!isId(id)) {
    return json({ ok: false, error: "not_found", message: "글을 찾을 수 없습니다. 이미 삭제되었을 수 있습니다." }, 404);
  }
  if (!isCode(code)) {
    return json({ ok: false, error: "invalid_code", message: "연락처 뒷 4자리를 숫자 4자리로 적어 주세요." }, 400);
  }
  const key = throttleKey(context, id);
  if (isThrottled(key)) return tooManyAttempts();

  try {
    const entry = await loadEntry(kv, id);
    if (!entry) {
      return json({ ok: false, error: "not_found", message: "글을 찾을 수 없습니다. 이미 삭제되었을 수 있습니다." }, 404);
    }
    const hash = await hashCode(code, entry.codeSalt);
    if (!timingSafeEqual(hash, entry.codeHash)) {
      noteFailure(key);
      return json({ ok: false, error: "invalid_code", message: "연락처 뒷 4자리가 일치하지 않습니다." }, 403);
    }
    failures.delete(key);
    await kv.delete(PREFIX + id);
    return json({ ok: true, id });
  } catch (e) {
    return serverError();
  }
}
