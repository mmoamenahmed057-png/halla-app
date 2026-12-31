const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

const DEFAULT_SYSTEM_PROMPT = [
  "You are Halla's assistant for a travel and hotel operations application.",
  "Answer in the language used by the user with clear, concise structure.",
  "Never invent hotel prices, availability, policies, commissions, or database facts.",
  "Never claim that you changed Halla data or completed an operation unless a verified tool result confirms it.",
].join(" ");

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({}, JSON_HEADERS, headers || {}),
  });
}

function getCorsOrigin(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return null;
  let url;
  try { url = new URL(origin); } catch { return null; }
  if (url.protocol !== "https:" && !(env.ALLOW_LOCAL_DEV === "true" && url.protocol === "http:")) return null;
  const extra = String(env.ALLOWED_ORIGINS || "").split(",").map(function (x) { return x.trim(); }).filter(Boolean);
  if (extra.indexOf(origin) >= 0) return origin;
  const host = url.hostname.toLowerCase();
  if (url.protocol === "https:" && (host === "halla-app.pages.dev" || host.endsWith(".halla-app.pages.dev"))) return origin;
  if (env.ALLOW_LOCAL_DEV === "true" && url.protocol === "http:" && (host === "localhost" || host === "127.0.0.1")) return origin;
  return null;
}

function corsHeaders(origin) {
  if (!origin) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "Authorization, Content-Type",
    "access-control-max-age": "86400",
    "vary": "Origin",
  };
}

function getBearer(request) {
  const match = String(request.headers.get("Authorization") || "").match(/^Bearer\s+([^\s]+)$/i);
  return match ? match[1] : null;
}

async function verifyMember(request, env) {
  const token = getBearer(request);
  if (!token) return { ok: false, status: 401, error: "سجّل الدخول أولًا." };
  if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) {
    return { ok: false, status: 503, error: "إعداد المصادقة السحابية غير مكتمل." };
  }

  const base = String(env.SUPABASE_URL).replace(/\/+$/, "");
  const headers = {
    apikey: env.SUPABASE_PUBLISHABLE_KEY,
    Authorization: "Bearer " + token,
  };

  let authResponse;
  try {
    authResponse = await fetch(base + "/auth/v1/user", {
      headers: headers,
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    return { ok: false, status: 503, error: "تعذر التحقق من جلسة Supabase حاليًا." };
  }
  if (!authResponse.ok) return { ok: false, status: 401, error: "جلسة الدخول غير صالحة أو انتهت." };

  let user;
  try { user = await authResponse.json(); } catch { user = null; }
  if (!user || typeof user.id !== "string") return { ok: false, status: 401, error: "تعذر التحقق من هوية المستخدم." };

  const uid = encodeURIComponent(user.id);
  let adminResponse, staffResponse;
  try {
    const results = await Promise.all([
      fetch(base + "/rest/v1/admins?select=user_id&user_id=eq." + uid + "&limit=1", { headers: headers, signal: AbortSignal.timeout(10000) }),
      fetch(base + "/rest/v1/staff?select=user_id,active&user_id=eq." + uid + "&limit=1", { headers: headers, signal: AbortSignal.timeout(10000) }),
    ]);
    adminResponse = results[0];
    staffResponse = results[1];
  } catch {
    return { ok: false, status: 503, error: "تعذر التحقق من عضوية Halla حاليًا." };
  }
  if (!adminResponse.ok || !staffResponse.ok) return { ok: false, status: 403, error: "تعذر تأكيد صلاحيات عضويتك في Halla." };

  let admins = [], staff = [];
  try {
    admins = await adminResponse.json();
    staff = await staffResponse.json();
  } catch {
    return { ok: false, status: 403, error: "تعذر قراءة صلاحيات العضوية." };
  }

  const isAdmin = Array.isArray(admins) && admins.length > 0;
  const isActiveStaff = Array.isArray(staff) && staff.some(function (row) { return row && row.active === true; });
  if (!isAdmin && !isActiveStaff) return { ok: false, status: 403, error: "حسابك غير مضاف كأدمن أو موظف نشط في Halla." };
  return { ok: true, userId: user.id, role: isAdmin ? "admin" : "staff" };
}

async function rateLimit(env, userId) {
  if (!env.AI_RATE_LIMITER || typeof env.AI_RATE_LIMITER.limit !== "function") {
    return { ok: false, status: 503, error: "محدد الاستخدام غير مربوط؛ تم إيقاف طلبات الذكاء الاصطناعي." };
  }
  try {
    const result = await env.AI_RATE_LIMITER.limit({ key: "halla-ai:" + userId });
    return result && result.success
      ? { ok: true }
      : { ok: false, status: 429, error: "وصلت للحد المؤقت لطلبات الذكاء الاصطناعي." };
  } catch {
    return { ok: false, status: 503, error: "تعذر التحقق من حد الاستخدام؛ تم إيقاف الطلب احتياطيًا." };
  }
}

async function readBody(request) {
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > 65536) return { error: "حجم الطلب أكبر من المسموح." };
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > 65536) return { error: "حجم الطلب أكبر من المسموح." };
  try { return { value: JSON.parse(raw) }; } catch { return { error: "صيغة JSON غير صحيحة." }; }
}

function validateMessages(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "بيانات المحادثة غير صحيحة." };
  const provider = body.provider || "gemini";
  if (provider !== "gemini" && provider !== "openai") return { error: "المزود المطلوب غير مدعوم." };
  if (!Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > 24) return { error: "عدد الرسائل يجب أن يكون من 1 إلى 24." };
  let total = 0;
  const messages = [];
  for (const item of body.messages) {
    if (!item || (item.role !== "user" && item.role !== "assistant") || typeof item.content !== "string") return { error: "صيغة إحدى الرسائل غير صحيحة." };
    const content = item.content.trim();
    if (!content || content.length > 8000) return { error: "إحدى الرسائل فارغة أو أطول من المسموح." };
    total += content.length;
    messages.push({ role: item.role, content: content });
  }
  if (total > 24000) return { error: "إجمالي المحادثة أطول من المسموح." };
  if (messages[messages.length - 1].role !== "user") return { error: "آخر رسالة يجب أن تكون من المستخدم." };
  return { value: { provider: provider, messages: messages } };
}

async function callGemini(messages, env) {
  if (!env.GEMINI_API_KEY) return { error: "مفتاح Gemini غير مضاف إلى Cloudflare Secrets.", status: 503 };
  const model = String(env.GEMINI_MODEL || "gemini-3.8-flash").trim();
  const contents = messages.map(function (m) {
    return { role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] };
  });
  const payload = {
    systemInstruction: { parts: [{ text: String(env.HALLA_SYSTEM_PROMPT || DEFAULT_SYSTEM_PROMPT) }] },
    contents: contents,
    generationConfig: { maxOutputTokens: 1200, temperature: 0.3 },
  };
  let response;
  try {
    response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(model) + ":generateContent", {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(45000),
    });
  } catch {
    return { error: "تعذر الوصول إلى Gemini حاليًا.", status: 502 };
  }
  if (!response.ok) return { error: "Gemini رفض الطلب (HTTP " + response.status + "). راجع المفتاح والموديل وحدود الاستخدام.", status: response.status === 429 ? 429 : 502 };
  let data;
  try { data = await response.json(); } catch { return { error: "وصل رد غير مفهوم من Gemini.", status: 502 }; }
  const parts = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
  const text = Array.isArray(parts) ? parts.map(function (part) { return typeof part.text === "string" ? part.text : ""; }).join("").trim() : "";
  if (!text) return { error: "Gemini لم يرجع نصًا قابلًا للعرض.", status: 502 };
  return { value: { provider: "gemini", model: model, text: text, usage: data.usageMetadata || null } };
}

async function callOpenAI(messages, env) {
  if (!env.OPENAI_API_KEY) return { error: "مفتاح OpenAI API غير مضاف إلى Cloudflare Secrets.", status: 503 };
  const model = String(env.OPENAI_MODEL || "gpt-6.2-sol").trim();
  const payload = {
    model: model,
    instructions: String(env.HALLA_SYSTEM_PROMPT || DEFAULT_SYSTEM_PROMPT),
    input: messages.map(function (m) { return { role: m.role, content: m.content }; }),
    max_output_tokens: 1200,
    store: false,
  };
  let response;
  try {
    response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer " + env.OPENAI_API_KEY },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(45000),
    });
  } catch {
    return { error: "تعذر الوصول إلى OpenAI API حاليًا.", status: 502 };
  }
  if (!response.ok) return { error: "OpenAI API رفض الطلب (HTTP " + response.status + "). راجع المفتاح والموديل.", status: response.status === 429 ? 429 : 502 };
  let data;
  try { data = await response.json(); } catch { return { error: "وصل رد غير مفهوم من OpenAI.", status: 502 }; }
  let text = typeof data.output_text === "string" ? data.output_text : "";
  if (!text && Array.isArray(data.output)) {
    text = data.output.flatMap(function (item) { return Array.isArray(item.content) ? item.content : []; })
      .filter(function (part) { return part && part.type === "output_text" && typeof part.text === "string"; })
      .map(function (part) { return part.text; }).join("\n");
  }
  if (!text.trim()) return { error: "OpenAI لم يرجع نصًا قابلًا للعرض.", status: 502 };
  return { value: { provider: "openai", model: model, text: text.trim(), usage: data.usage || null } };
}

async function handleApi(request, env, origin) {
  const url = new URL(request.url);
  const headers = corsHeaders(origin);

  if (request.method === "GET" && url.pathname === "/api/health") {
    return json({
      ok: true,
      service: "halla-api",
      aiEnabled: env.AI_ENABLED === "true",
      authConfigured: Boolean(env.SUPABASE_URL && env.SUPABASE_PUBLISHABLE_KEY),
      geminiConfigured: Boolean(env.GEMINI_API_KEY),
      openaiConfigured: Boolean(env.OPENAI_API_KEY),
      rateLimiterConfigured: Boolean(env.AI_RATE_LIMITER),
    }, 200, headers);
  }

  if (request.method !== "GET" && request.method !== "POST") return json({ error: "الطريقة غير مدعومة." }, 405, headers);
  const member = await verifyMember(request, env);
  if (!member.ok) return json({ error: member.error }, member.status, headers);

  if (request.method === "GET" && url.pathname === "/api/me") return json({ authenticated: true, role: member.role }, 200, headers);
  if (request.method === "POST" && url.pathname === "/api/ai/chat") {
    if (env.AI_ENABLED !== "true") return json({ error: "مساعد Halla غير مفعّل على الخادم بعد." }, 503, headers);
    const limited = await rateLimit(env, member.userId);
    if (!limited.ok) return json({ error: limited.error }, limited.status, headers);
    const parsed = await readBody(request);
    if (parsed.error) return json({ error: parsed.error }, 400, headers);
    const validated = validateMessages(parsed.value);
    if (validated.error) return json({ error: validated.error }, 400, headers);
    const result = validated.value.provider === "gemini"
      ? await callGemini(validated.value.messages, env)
      : await callOpenAI(validated.value.messages, env);
    if (result.error) return json({ error: result.error }, result.status || 502, headers);
    return json(result.value, 200, headers);
  }
  return json({ error: "المسار غير موجود." }, 404, headers);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return new Response("Not Found", { status: 404 });
    const origin = getCorsOrigin(request, env);
    if (request.headers.has("Origin") && !origin) return json({ error: "مصدر الطلب غير مسموح." }, 403);
    const headers = corsHeaders(origin);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: headers });
    try {
      return await handleApi(request, env, origin);
    } catch {
      return json({ error: "حدث خطأ غير متوقع في خدمة Halla." }, 500, headers);
    }
  },
};