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
    "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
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
  if (provider !== "gemini" && provider !== "openai" && provider !== "ensemble") return { error: "المزود المطلوب غير مدعوم." };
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

async function callGemini(messages, env, systemPrompt) {
  if (!env.GEMINI_API_KEY) return { error: "مفتاح Gemini غير مضاف إلى Cloudflare Secrets.", status: 503 };
  const model = String(env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();
  const contents = messages.map(function (m) {
    return { role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] };
  });
  const payload = {
    systemInstruction: { parts: [{ text: String(systemPrompt || env.HALLA_SYSTEM_PROMPT || DEFAULT_SYSTEM_PROMPT) }] },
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


async function callEnsemble(messages, env) {
  const hasGemini = Boolean(env.GEMINI_API_KEY);
  const hasOpenAI = Boolean(env.OPENAI_API_KEY);
  if (!hasGemini && !hasOpenAI) {
    return { error: "لا يوجد مزود AI مُعدّ على الخادم. أضف مفتاح Gemini أو OpenAI في Cloudflare Secrets.", status: 503 };
  }

  const councilPrompt = [
    DEFAULT_SYSTEM_PROMPT,
    "أنت مجلس خبراء متعدد التخصصات داخل Halla. حلّل المهمة من أربع زوايا مستقلة: خبير فهم نية البحث والسفر، خبير بيانات الفنادق والسياسات، خبير الأسعار والقيود الحسابية، ومراجع نقدي يبحث عن التناقضات.",
    "افصل بين الحقائق الموجودة في مدخلات المستخدم والاستنتاجات. لا تخترع أسماء فنادق أو أسعارًا أو توافرًا أو سياسات أو مزايا.",
    "إذا كان المطلوب بحثًا، أخرج المرشحات أو الكلمات المنظمة فقط؛ محرك Halla المحلي هو المسؤول عن النتائج والأسعار.",
    "إذا كان المطلوب صياغة مبيعات، لا تغيّر اختيار Halla ولا تعِد حساب أي سعر.",
    "أجب بالعربية الواضحة، واستخدم JSON صالحًا فقط عندما يطلب المستخدم بنية JSON."
  ].join(" ");

  const jobs = [];
  if (hasGemini) {
    const prompt = hasOpenAI
      ? councilPrompt + " دورك: خبير نية العميل والبحث السياحي، وقدّم تحليلًا مستقلًا قابلًا للتحقق."
      : councilPrompt + " قدّم مراجعة مجلس الخبراء كاملة في إجابة واحدة، مع توضيح ما هو مؤكد وما يحتاج إلى بيانات إضافية.";
    jobs.push({ provider: "gemini", role: hasOpenAI ? "خبير البحث والنية" : "مجلس الخبراء (Gemini)", run: () => callGemini(messages, env, prompt) });
  }
  if (hasOpenAI) {
    const prompt = hasGemini
      ? councilPrompt + " دورك: المراجع المستقل ومدقق القيود؛ راجع تحليل المهمة، واكشف الافتراضات والتعارضات، واقترح تصحيحًا دون اختراع حقائق."
      : councilPrompt + " قدّم مراجعة مجلس الخبراء كاملة في إجابة واحدة، مع توضيح ما هو مؤكد وما يحتاج إلى بيانات إضافية.";
    jobs.push({ provider: "openai", role: hasGemini ? "المراجع المستقل" : "مجلس الخبراء (OpenAI)", run: () => callOpenAI(messages, env, prompt) });
  }

  const settled = await Promise.all(jobs.map(async job => {
    try {
      const result = await job.run();
      if (result && result.value) return { provider: job.provider, role: job.role, model: result.value.model, text: result.value.text };
      return { provider: job.provider, role: job.role, error: result && result.error ? result.error : "تعذر الحصول على رد من الخبير." };
    } catch {
      return { provider: job.provider, role: job.role, error: "تعذر الاتصال بهذا الخبير حاليًا." };
    }
  }));
  const experts = settled.filter(item => item.text);
  if (!experts.length) {
    const firstError = settled.find(item => item.error);
    return { error: firstError ? firstError.error : "لم يرجع أي خبير إجابة صالحة.", status: 502 };
  }
  const text = experts.map(item => "【" + item.role + " — " + item.provider + "】\n" + item.text).join("\n\n");
  return {
    value: {
      provider: "ensemble",
      engines: experts.map(item => ({ provider: item.provider, model: item.model, role: item.role })),
      experts: experts,
      partial: experts.length !== jobs.length,
      errors: settled.filter(item => item.error).map(item => ({ provider: item.provider, error: item.error })),
      text: text
    }
  };
}

async function callOpenAI(messages, env, systemPrompt) {
  if (!env.OPENAI_API_KEY) return { error: "مفتاح OpenAI API غير مضاف إلى Cloudflare Secrets.", status: 503 };
  const model = String(env.OPENAI_MODEL || "gpt-6.2-sol").trim();
  const payload = {
    model: model,
    instructions: String(systemPrompt || env.HALLA_SYSTEM_PROMPT || DEFAULT_SYSTEM_PROMPT),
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


const DATA_TABLES = {
  hotels: {
    primaryKey: "id",
    insertable: ["id", "name", "line", "city", "stars", "board", "price_basis", "child_policy", "rooms", "extras"],
    updatable: ["name", "line", "city", "stars", "board", "price_basis", "child_policy", "rooms", "extras"],
  },
  prices: {
    primaryKey: "id",
    insertable: ["id", "hotel_id", "room_idx", "date_from", "date_to", "sgl", "dbl", "tpl", "is_first", "meal"],
    updatable: ["hotel_id", "room_idx", "date_from", "date_to", "sgl", "dbl", "tpl", "is_first", "meal"],
  },
  hotel_adjust: {
    primaryKey: "hotel_id",
    insertable: ["hotel_id", "adj_pct", "adj_flat"],
    updatable: ["adj_pct", "adj_flat"],
  },
  commission_rules: {
    primaryKey: "hotel_id",
    insertable: ["hotel_id", "name", "comm", "rule", "note"],
    updatable: ["name", "comm", "rule", "note"],
  },
  bus_fares: {
    primaryKey: "id",
    insertable: ["id", "company", "region", "label", "fare"],
    updatable: ["company", "region", "label", "fare"],
  },
  sources: {
    primaryKey: "id",
    insertable: ["id", "name", "url"],
    updatable: ["name", "url"],
  },
};

const DATA_PAGE_SIZE = 1000;
const DATA_MAX_PAGES = 20;

function supabaseRestHeaders(env, token, extra) {
  return Object.assign({
    apikey: env.SUPABASE_PUBLISHABLE_KEY,
    Authorization: "Bearer " + token,
  }, extra || {});
}

async function fetchAllDataRows(env, token, table) {
  const config = DATA_TABLES[table];
  const base = String(env.SUPABASE_URL).replace(/\/+$/, "");
  const rows = [];

  for (let page = 0; page < DATA_MAX_PAGES; page++) {
    const start = page * DATA_PAGE_SIZE;
    const end = start + DATA_PAGE_SIZE - 1;
    const target = new URL(base + "/rest/v1/" + table);
    target.searchParams.set("select", "*");
    target.searchParams.set("order", config.primaryKey + ".asc");

    let response;
    try {
      response = await fetch(target.toString(), {
        method: "GET",
        headers: supabaseRestHeaders(env, token, {
          "Range-Unit": "items",
          "Range": start + "-" + end,
        }),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      return { ok: false, status: 502, error: "تعذر تحميل جدول " + table + " من Supabase." };
    }

    if (!response.ok) {
      return { ok: false, status: response.status >= 400 ? response.status : 502, error: "تعذر قراءة جدول " + table + " من Supabase." };
    }

    let batch;
    try { batch = await response.json(); } catch { batch = null; }
    if (!Array.isArray(batch)) return { ok: false, status: 502, error: "وصلت بيانات غير متوقعة من جدول " + table + "." };
    rows.push.apply(rows, batch);

    if (batch.length < DATA_PAGE_SIZE) return { ok: true, rows: rows };
  }

  return { ok: false, status: 413, error: "جدول " + table + " أكبر من الحد المسموح للتحميل في طلب واحد." };
}

function validateDataPayload(table, body, action) {
  const config = DATA_TABLES[table];
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "بيانات الحفظ يجب أن تكون سجلًا واحدًا." };
  const allowed = action === "insert" ? config.insertable : config.updatable;
  const keys = Object.keys(body);
  if (!keys.length) return { error: "لا توجد بيانات لحفظها." };
  const unknown = keys.filter(function (key) { return allowed.indexOf(key) < 0; });
  if (unknown.length) return { error: "حقول غير مسموح بتعديلها: " + unknown.join(", ") + "." };
  return { value: body };
}

async function handleBulkDataWrite(request, env, member, origin, table) {
  const headers = corsHeaders(origin);
  if (member.role !== "admin") return json({ error: "المزامنة الجماعية متاحة للأدمن فقط." }, 403, headers);
  if (request.method !== "POST") return json({ error: "طريقة الطلب غير مدعومة." }, 405, headers);

  const parsed = await readBody(request);
  if (parsed.error) return json({ error: parsed.error }, 400, headers);
  const rows = parsed.value && parsed.value.rows;
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 250) {
    return json({ error: "عدد السجلات يجب أن يكون من 1 إلى 250." }, 400, headers);
  }

  const cleanRows = [];
  for (let i = 0; i < rows.length; i++) {
    const validated = validateDataPayload(table, rows[i], "insert");
    if (validated.error) return json({ error: "السجل رقم " + (i + 1) + ": " + validated.error }, 400, headers);
    cleanRows.push(validated.value);
  }

  const base = String(env.SUPABASE_URL).replace(/\/+$/, "");
  let upstream;
  try {
    upstream = await fetch(base + "/rest/v1/" + table, {
      method: "POST",
      headers: supabaseRestHeaders(env, getBearer(request), {
        "content-type": "application/json",
        "prefer": "return=representation",
      }),
      body: JSON.stringify(cleanRows),
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    return json({ error: "تعذر تنفيذ المزامنة الجماعية على Supabase." }, 502, headers);
  }

  if (!upstream.ok) {
    let code = null;
    try {
      const detail = await upstream.json();
      code = detail && typeof detail.code === "string" ? detail.code : null;
    } catch {}
    return json({ error: "رفضت قاعدة البيانات مزامنة السجلات.", code: code }, upstream.status, headers);
  }

  let saved = [];
  try {
    const responseText = await upstream.text();
    saved = responseText ? JSON.parse(responseText) : [];
  } catch {
    return json({ error: "تم إرسال المزامنة لكن تعذرت قراءة نتيجة الحفظ." }, 502, headers);
  }
  return json({ ok: true, table: table, count: saved.length, rows: saved }, 201, headers);
}

async function handleDataRead(request, env, member, origin, table) {
  const token = getBearer(request);
  const headers = corsHeaders(origin);

  if (table === "snapshot") {
    const names = Object.keys(DATA_TABLES);
    const results = await Promise.all(names.map(function (name) {
      return fetchAllDataRows(env, token, name);
    }));
    const tables = {};
    for (let i = 0; i < names.length; i++) {
      if (!results[i].ok) return json({ error: results[i].error, table: names[i] }, results[i].status, headers);
      tables[names[i]] = results[i].rows;
    }
    return json({ role: member.role, fetchedAt: new Date().toISOString(), tables: tables }, 200, headers);
  }

  const result = await fetchAllDataRows(env, token, table);
  if (!result.ok) return json({ error: result.error }, result.status, headers);
  return json({ role: member.role, table: table, rows: result.rows }, 200, headers);
}

async function handleDataWrite(request, env, member, origin, table, rowKey) {
  const headers = corsHeaders(origin);
  const method = request.method;
  if (member.role !== "admin") return json({ error: "التعديل والحذف متاحان للأدمن فقط." }, 403, headers);
  if (method === "DELETE" && table === "hotels") return json({ error: "لا يمكن حذف سجل فندق مباشرةً حتى لا تتغير معرفات الفنادق المرتبطة بالأسعار والحجوزات." }, 409, headers);

  const config = DATA_TABLES[table];
  let action, body = null;
  if (method === "POST" && rowKey === null) {
    action = "insert";
    const parsed = await readBody(request);
    if (parsed.error) return json({ error: parsed.error }, 400, headers);
    const validated = validateDataPayload(table, parsed.value, action);
    if (validated.error) return json({ error: validated.error }, 400, headers);
    body = validated.value;
  } else if (method === "PATCH" && rowKey !== null) {
    action = "update";
    const parsed = await readBody(request);
    if (parsed.error) return json({ error: parsed.error }, 400, headers);
    const validated = validateDataPayload(table, parsed.value, action);
    if (validated.error) return json({ error: validated.error }, 400, headers);
    body = validated.value;
  } else if (method === "DELETE" && rowKey !== null) {
    action = "delete";
  } else {
    return json({ error: "مسار أو طريقة طلب البيانات غير صحيحة." }, 405, headers);
  }

  if (rowKey !== null && !/^\d+$/.test(rowKey)) return json({ error: "معرّف السجل غير صالح." }, 400, headers);

  const base = String(env.SUPABASE_URL).replace(/\/+$/, "");
  const target = new URL(base + "/rest/v1/" + table);
  if (rowKey !== null) target.searchParams.set(config.primaryKey, "eq." + rowKey);

  let upstream;
  try {
    upstream = await fetch(target.toString(), {
      method: method,
      headers: supabaseRestHeaders(env, getBearer(request), {
        "content-type": "application/json",
        "prefer": "return=representation",
      }),
      body: body === null ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    return json({ error: "تعذر تنفيذ عملية الحفظ على Supabase." }, 502, headers);
  }

  if (!upstream.ok) {
    let code = null;
    try {
      const detail = await upstream.json();
      code = detail && typeof detail.code === "string" ? detail.code : null;
    } catch {}
    return json({ error: "رفضت قاعدة البيانات عملية " + action + ".", code: code }, upstream.status, headers);
  }

  let rows = [];
  try {
    const responseText = await upstream.text();
    rows = responseText ? JSON.parse(responseText) : [];
  } catch {
    return json({ error: "تم تنفيذ الطلب لكن تعذرت قراءة نتيجة الحفظ." }, 502, headers);
  }
  return json({ ok: true, action: action, table: table, rows: rows }, upstream.status === 204 ? 200 : upstream.status, headers);
}

async function handleApi(request, env, origin) {
  const url = new URL(request.url);
  const headers = corsHeaders(origin);

  if (request.method === "GET" && url.pathname === "/api/health") {
    return json({
      ok: true,
      service: "halla-api",
      aiEnabled: env.AI_ENABLED === "true",
      aiCouncilSupported: true,
      authConfigured: Boolean(env.SUPABASE_URL && env.SUPABASE_PUBLISHABLE_KEY),
      geminiConfigured: Boolean(env.GEMINI_API_KEY),
      openaiConfigured: Boolean(env.OPENAI_API_KEY),
      rateLimiterConfigured: Boolean(env.AI_RATE_LIMITER),
    }, 200, headers);
  }

  if (!["GET", "POST", "PATCH", "DELETE"].includes(request.method)) return json({ error: "الطريقة غير مدعومة." }, 405, headers);
  const member = await verifyMember(request, env);
  if (!member.ok) return json({ error: member.error }, member.status, headers);

  if (request.method === "GET" && url.pathname === "/api/me") return json({ authenticated: true, role: member.role }, 200, headers);

  const bulkMatch = url.pathname.match(/^\/api\/data\/bulk\/([a-z_]+)$/);
  if (request.method === "POST" && bulkMatch) {
    const table = bulkMatch[1];
    if (!Object.prototype.hasOwnProperty.call(DATA_TABLES, table)) return json({ error: "جدول المزامنة غير مسموح به." }, 404, headers);
    return handleBulkDataWrite(request, env, member, origin, table);
  }

  if (request.method === "GET" && url.pathname === "/api/data/snapshot") {
    return handleDataRead(request, env, member, origin, "snapshot");
  }

  const dataMatch = url.pathname.match(/^\/api\/data\/([a-z_]+)(?:\/([0-9]+))?$/);
  if (dataMatch) {
    const table = dataMatch[1];
    const rowKey = typeof dataMatch[2] === "string" ? dataMatch[2] : null;
    if (!Object.prototype.hasOwnProperty.call(DATA_TABLES, table)) return json({ error: "جدول البيانات غير مسموح به." }, 404, headers);
    if (request.method === "GET" && rowKey === null) return handleDataRead(request, env, member, origin, table);
    return handleDataWrite(request, env, member, origin, table, rowKey);
  }

  if (request.method === "POST" && url.pathname === "/api/ai/chat") {
    if (env.AI_ENABLED !== "true") return json({ error: "مساعد Halla غير مفعّل على الخادم بعد." }, 503, headers);
    const limited = await rateLimit(env, member.userId);
    if (!limited.ok) return json({ error: limited.error }, limited.status, headers);
    const parsed = await readBody(request);
    if (parsed.error) return json({ error: parsed.error }, 400, headers);
    const validated = validateMessages(parsed.value);
    if (validated.error) return json({ error: validated.error }, 400, headers);
    const result = validated.value.provider === "ensemble"
      ? await callEnsemble(validated.value.messages, env)
      : validated.value.provider === "gemini"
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