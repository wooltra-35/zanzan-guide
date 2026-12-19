// Tiny visitor counter backed by Cloudflare KV (ZZ_HITS).
//   GET  /api/hits  -> read today's count and total (no increment)
//   POST /api/hits  -> increment today's count and total by 1
// "today" is computed in KST (Asia/Seoul, UTC+9, no DST).

function kstDate(now = Date.now()) {
  return new Date(now + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function toCount(value) {
  const n = Number.parseInt(value ?? "0", 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

async function readCounts(kv, dayKey) {
  const [totalRaw, todayRaw] = await Promise.all([kv.get("total"), kv.get(dayKey)]);
  return { total: toCount(totalRaw), today: toCount(todayRaw) };
}

export async function onRequestGet(context) {
  const kv = context.env?.ZZ_HITS;
  if (!kv) return json({ ok: false, error: "kv_unbound" });
  try {
    const dayKey = `day:${kstDate()}`;
    const { total, today } = await readCounts(kv, dayKey);
    return json({ ok: true, today, total });
  } catch (e) {
    return json({ ok: false, error: "kv_read_failed" }, 500);
  }
}

export async function onRequestPost(context) {
  const kv = context.env?.ZZ_HITS;
  if (!kv) return json({ ok: false, error: "kv_unbound" });
  try {
    const dayKey = `day:${kstDate()}`;
    const { total, today } = await readCounts(kv, dayKey);
    const nextToday = today + 1;
    const nextTotal = total + 1;
    await Promise.all([
      kv.put("total", String(nextTotal)),
      kv.put(dayKey, String(nextToday)),
    ]);
    return json({ ok: true, today: nextToday, total: nextTotal });
  } catch (e) {
    return json({ ok: false, error: "kv_write_failed" }, 500);
  }
}
