export const config = { runtime: "edge" };

const FREE_DAILY_LIMIT = 3;

function getIranDate() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tehran",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function getValidKeys() {
  return (process.env.VIP_KEYS || "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
}

function checkLicense(key) {
  if (!key || typeof key !== "string") return { valid: false, isHills: false };
  const clean = key.trim();
  const hillsCode = (process.env.HILLS_CODE || "").trim();
  if (hillsCode && clean === hillsCode) {
    return { valid: true, isHills: true };
  }
  if (getValidKeys().includes(clean)) {
    return { valid: true, isHills: false };
  }
  return { valid: false, isHills: false };
}

async function signValue(payload, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 24);
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  cookieHeader.split(";").forEach((part) => {
    const idx = part.indexOf("=");
    if (idx > -1) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  });
  return out;
}

async function getDailyUsage(req, secret) {
  const today = getIranDate();
  const cookies = parseCookies(req.headers.get("cookie"));
  const raw = cookies["parsi_quota"];
  if (!raw) return { date: today, count: 0 };

  const parts = raw.split("|");
  if (parts.length !== 3) return { date: today, count: 0 };

  const [date, countStr, sig] = parts;
  if (date !== today) return { date: today, count: 0 };

  const expected = await signValue(`${date}|${countStr}`, secret);
  if (sig !== expected) return { date: today, count: 0 };

  const count = parseInt(countStr, 10);
  return { date: today, count: Number.isFinite(count) && count >= 0 ? count : 0 };
}

export default async function handler(req) {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json" }
    });
  }

  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    return new Response(JSON.stringify({ error: "GROQ_API_KEY در سرور تنظیم نشده است." }), {
      status: 500,
      headers: { "Content-Type": "application/json" }
    });
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "درخواست نامعتبر است." }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }

  if (body.action === "verify_key") {
    const res = checkLicense(body.licenseKey);
    if (!res.valid) {
      return new Response(
        JSON.stringify({ valid: false, error: "کد واردشده نامعتبر است." }),
        { status: 403, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({ valid: true, isHills: res.isHills }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }

  if (body.action === "quota_status") {
    const res = checkLicense(body.licenseKey);
    if (res.valid) {
      return new Response(JSON.stringify({ vip: true, isHills: res.isHills, remaining: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    const usage = await getDailyUsage(req, apiKey);
    const remaining = Math.max(0, FREE_DAILY_LIMIT - usage.count);
    return new Response(JSON.stringify({ vip: false, isHills: false, remaining, limit: FREE_DAILY_LIMIT }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }

  const lic = checkLicense(body.licenseKey);
  let usage = null;

  if (!lic.valid) {
    usage = await getDailyUsage(req, apiKey);
    if (usage.count >= FREE_DAILY_LIMIT) {
      return new Response(
        JSON.stringify({
          error: "سهمیه روزانه پلن رایگان (۳ پیام) به پایان رسید. برای ارسال نامحدود اشتراک ویژه تهیه کنید.",
          code: "QUOTA_EXCEEDED"
        }),
        { status: 429, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  const groqRes = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model: body.model || "openai/gpt-oss-120b",
      temperature: typeof body.temperature === "number" ? body.temperature : 0.7,
      messages: body.messages || [],
      stream: true
    })
  });

  if (!groqRes.ok) {
    const errText = await groqRes.text();
    return new Response(errText, {
      status: groqRes.status,
      headers: { "Content-Type": "application/json" }
    });
  }

  const headers = new Headers({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache"
  });

  if (lic.valid) {
    headers.set("X-Quota-Remaining", "unlimited");
  } else {
    const newCount = usage.count + 1;
    const remaining = Math.max(0, FREE_DAILY_LIMIT - newCount);
    const payload = `${usage.date}|${newCount}`;
    const sig = await signValue(payload, apiKey);
    headers.set(
      "Set-Cookie",
      `parsi_quota=${encodeURIComponent(`${payload}|${sig}`)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`
    );
    headers.set("X-Quota-Remaining", String(remaining));
  }

  return new Response(groqRes.body, { status: 200, headers });
}
