export async function onRequestPost(context) {
  const { request, env } = context;
  const token = env.META_CAPI_TOKEN;
  const pixelId = env.META_PIXEL_ID || "1714192053597498";
  if (!token) {
    return new Response(JSON.stringify({ ok: true, skipped: "META_CAPI_TOKEN not set" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  try {
    const body = await request.json();
    const testEventCode = typeof body?.test_event_code === "string" ? body.test_event_code.trim() : "";
    const cookies = Object.fromEntries(
      (request.headers.get("cookie") || "").split(";").map((s) => {
        const i = s.indexOf("=");
        return i > 0 ? [s.slice(0, i).trim(), s.slice(i + 1).trim()] : ["", ""];
      })
    );
    const payload = {
      data: [
        {
          event_name: body.event_name || "PageView",
          event_time: Math.floor(Date.now() / 1000),
          event_id: body.event_id,
          event_source_url: body.event_source_url || request.headers.get("referer") || "https://zanzan-guide.fromy.kr/",
          action_source: "website",
          user_data: {
            client_ip_address: request.headers.get("cf-connecting-ip") || undefined,
            client_user_agent: request.headers.get("user-agent") || undefined,
            fbp: body.fbp || cookies._fbp || undefined,
            fbc: body.fbc || cookies._fbc || undefined,
          },
          custom_data: body.custom_data || undefined,
        },
      ],
    };
    if (testEventCode) payload.test_event_code = testEventCode;
    const res = await fetch(`https://graph.facebook.com/v21.0/${pixelId}/events?access_token=${encodeURIComponent(token)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const out = await res.json();
    return new Response(JSON.stringify({ ok: res.ok, meta: out }), {
      status: res.ok ? 200 : 502,
      headers: { "content-type": "application/json" },
    });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: String(e) }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }
}
