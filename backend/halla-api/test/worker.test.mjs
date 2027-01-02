import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const ORIGIN = "https://halla-app.pages.dev";
const envBase = {
  SUPABASE_URL: "https://project.example",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
  AI_ENABLED: "false",
};

function req(path, options = {}) {
  const headers = { Origin: ORIGIN, ...(options.headers || {}) };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  return new Request("https://api.example" + path, {
    method: options.method || "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

async function mockFetch(handler, callback) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try { return await callback(); } finally { globalThis.fetch = original; }
}

function membershipMock(url) {
  if (url.endsWith("/auth/v1/user")) return Response.json({ id: "user-1" });
  if (url.includes("/rest/v1/admins?")) return Response.json([{ user_id: "user-1" }]);
  if (url.includes("/rest/v1/staff?")) return Response.json([]);
  throw new Error("Unexpected request: " + url);
}

test("health endpoint exposes boolean configuration only", async () => {
  const env = { ...envBase, GEMINI_API_KEY: "secret-value" };
  const response = await worker.fetch(req("/api/health"), env);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.service, "halla-api");
  assert.equal(body.aiEnabled, false);
  assert.equal(body.aiCouncilSupported, true);
  assert.equal(body.geminiConfigured, true);
  assert.equal(JSON.stringify(body).includes("secret-value"), false);
});

test("rejects unapproved origins", async () => {
  const response = await worker.fetch(new Request("https://api.example/api/health", {
    headers: { Origin: "https://attacker.example" },
  }), envBase);
  assert.equal(response.status, 403);
});

test("answers CORS preflight for the Halla origin", async () => {
  const response = await worker.fetch(req("/api/ai/chat", { method: "OPTIONS" }), envBase);
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), ORIGIN);
});

test("rejects API requests without a Supabase session", async () => {
  const response = await worker.fetch(req("/api/me"), envBase);
  assert.equal(response.status, 401);
});

test("accepts a verified admin and returns only role metadata", async () => {
  await mockFetch(async (input) => membershipMock(String(input)), async () => {
    const response = await worker.fetch(req("/api/me", {
      headers: { Authorization: "Bearer valid-session-token" },
    }), envBase);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { authenticated: true, role: "admin" });
  });
});

test("rejects authenticated users without Halla membership", async () => {
  await mockFetch(async (input) => {
    const url = String(input);
    if (url.endsWith("/auth/v1/user")) return Response.json({ id: "user-2" });
    if (url.includes("/rest/v1/admins?")) return Response.json([]);
    if (url.includes("/rest/v1/staff?")) return Response.json([]);
    throw new Error("Unexpected request: " + url);
  }, async () => {
    const response = await worker.fetch(req("/api/me", {
      headers: { Authorization: "Bearer valid-session-token" },
    }), envBase);
    assert.equal(response.status, 403);
  });
});

test("keeps AI disabled by default", async () => {
  await mockFetch(async (input) => membershipMock(String(input)), async () => {
    const response = await worker.fetch(req("/api/ai/chat", {
      method: "POST",
      headers: { Authorization: "Bearer valid-session-token" },
      body: { messages: [{ role: "user", content: "hello" }] },
    }), envBase);
    assert.equal(response.status, 503);
  });
});

test("enforces rate limit after authentication", async () => {
  const env = {
    ...envBase,
    AI_ENABLED: "true",
    AI_RATE_LIMITER: { limit: async () => ({ success: false }) },
  };
  await mockFetch(async (input) => membershipMock(String(input)), async () => {
    const response = await worker.fetch(req("/api/ai/chat", {
      method: "POST",
      headers: { Authorization: "Bearer valid-session-token" },
      body: { messages: [{ role: "user", content: "hello" }] },
    }), env);
    assert.equal(response.status, 429);
  });
});

test("Gemini uses the server-side key and expected stable model ID", async () => {
  const env = {
    ...envBase,
    AI_ENABLED: "true",
    GEMINI_API_KEY: "gemini-test-secret",
    AI_RATE_LIMITER: { limit: async () => ({ success: true }) },
  };
  await mockFetch(async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith("/auth/v1/user") || url.includes("/rest/v1/admins?") || url.includes("/rest/v1/staff?")) {
      return membershipMock(url);
    }
    if (url.includes("generativelanguage.googleapis.com")) {
      assert.equal(new Headers(init.headers).get("x-goog-api-key"), "gemini-test-secret");
      assert.match(url, /models\/gemini-3\.5-flash-lite:generateContent$/);
      return Response.json({
        candidates: [{ content: { parts: [{ text: "Hello from Gemini" }] } }],
        usageMetadata: { totalTokenCount: 12 },
      });
    }
    throw new Error("Unexpected URL: " + url);
  }, async () => {
    const response = await worker.fetch(req("/api/ai/chat", {
      method: "POST",
      headers: { Authorization: "Bearer valid-session-token" },
      body: { provider: "gemini", messages: [{ role: "user", content: "hello" }] },
    }), env);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.provider, "gemini");
    assert.equal(body.model, "gemini-3.5-flash-lite");
    assert.equal(body.text, "Hello from Gemini");
  });
});

test("rejects malformed and oversized conversations", async () => {
  const env = {
    ...envBase,
    AI_ENABLED: "true",
    AI_RATE_LIMITER: { limit: async () => ({ success: true }) },
  };
  await mockFetch(async (input) => membershipMock(String(input)), async () => {
    const tooMany = Array.from({ length: 25 }, () => ({ role: "user", content: "x" }));
    const response = await worker.fetch(req("/api/ai/chat", {
      method: "POST",
      headers: { Authorization: "Bearer valid-session-token" },
      body: { messages: tooMany },
    }), env);
    assert.equal(response.status, 400);
  });
});


test("authenticated admin can read a paginated Supabase data snapshot", async () => {
  const ranges = [];
  await mockFetch(async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/auth/v1/user")) return Response.json({ id: "user-1" });
    if (url.pathname.endsWith("/admins")) return Response.json([{ user_id: "user-1" }]);
    if (url.pathname.endsWith("/staff")) return Response.json([]);
    const table = url.pathname.split("/").pop();
    const headers = new Headers(init.headers || {});
    assert.equal(headers.get("Authorization"), "Bearer valid-session-token");
    if (table === "prices") {
      const range = headers.get("Range");
      ranges.push(range);
      if (range === "0-999") return Response.json(Array.from({ length: 1000 }, (_, i) => ({ id: i + 1 })));
      if (range === "1000-1999") return Response.json([{ id: 1001 }]);
    }
    if (table === "hotels") return Response.json([{ id: 1, name: "Hotel A", rooms: ["Standard"] }]);
    return Response.json([]);
  }, async () => {
    const response = await worker.fetch(req("/api/data/snapshot", {
      headers: { Authorization: "Bearer valid-session-token" },
    }), envBase);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.role, "admin");
    assert.equal(body.tables.hotels.length, 1);
    assert.equal(body.tables.prices.length, 1001);
    assert.deepEqual(ranges, ["0-999", "1000-1999"]);
  });
});

test("staff cannot write application data", async () => {
  let writeCalls = 0;
  await mockFetch(async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/auth/v1/user")) return Response.json({ id: "staff-1" });
    if (url.pathname.endsWith("/admins")) return Response.json([]);
    if (url.pathname.endsWith("/staff")) return Response.json([{ user_id: "staff-1", active: true }]);
    if (["POST", "PATCH", "DELETE"].includes(init.method)) writeCalls++;
    return Response.json([]);
  }, async () => {
    const response = await worker.fetch(req("/api/data/hotels", {
      method: "POST",
      headers: { Authorization: "Bearer valid-session-token" },
      body: { name: "Should not insert" },
    }), envBase);
    assert.equal(response.status, 403);
    assert.equal(writeCalls, 0);
  });
});

test("admin can insert a whitelisted hotel row using the user's Supabase token", async () => {
  let observed = null;
  await mockFetch(async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/auth/v1/user")) return Response.json({ id: "user-1" });
    if (url.pathname.endsWith("/admins")) return Response.json([{ user_id: "user-1" }]);
    if (url.pathname.endsWith("/staff")) return Response.json([]);
    if (url.pathname.endsWith("/rest/v1/hotels")) {
      observed = { method: init.method, headers: new Headers(init.headers), body: JSON.parse(init.body) };
      return Response.json([{ id: 212, name: "New Hotel" }], { status: 201 });
    }
    throw new Error("Unexpected request: " + url);
  }, async () => {
    const response = await worker.fetch(req("/api/data/hotels", {
      method: "POST",
      headers: { Authorization: "Bearer valid-session-token" },
      body: { id: 212, name: "New Hotel", rooms: ["Standard"] },
    }), envBase);
    assert.equal(response.status, 201);
    assert.equal(observed.method, "POST");
    assert.equal(observed.headers.get("Authorization"), "Bearer valid-session-token");
    assert.equal(observed.headers.get("Prefer"), "return=representation");
    assert.equal(observed.body.name, "New Hotel");
    assert.equal((await response.json()).rows[0].id, 212);
  });
});

test("admin writes reject unknown tables and columns before calling Supabase", async () => {
  let writes = 0;
  await mockFetch(async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/auth/v1/user")) return Response.json({ id: "user-1" });
    if (url.pathname.endsWith("/admins")) return Response.json([{ user_id: "user-1" }]);
    if (url.pathname.endsWith("/staff")) return Response.json([]);
    if (["POST", "PATCH", "DELETE"].includes(init.method)) writes++;
    return Response.json([]);
  }, async () => {
    const badTable = await worker.fetch(req("/api/data/private_company_code", {
      method: "POST",
      headers: { Authorization: "Bearer valid-session-token" },
      body: { id: 1 },
    }), envBase);
    assert.equal(badTable.status, 404);
    const badField = await worker.fetch(req("/api/data/hotels", {
      method: "POST",
      headers: { Authorization: "Bearer valid-session-token" },
      body: { name: "Hotel", service_role: "must-not-pass" },
    }), envBase);
    assert.equal(badField.status, 400);
    assert.equal(writes, 0);
  });
});


test("admin cannot delete a hotel master row because hotel IDs are array indexes in Halla", async () => {
  let deletes = 0;
  await mockFetch(async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/auth/v1/user")) return Response.json({ id: "user-1" });
    if (url.pathname.endsWith("/admins")) return Response.json([{ user_id: "user-1" }]);
    if (url.pathname.endsWith("/staff")) return Response.json([]);
    if (init.method === "DELETE") deletes++;
    return Response.json([]);
  }, async () => {
    const response = await worker.fetch(req("/api/data/hotels/212", {
      method: "DELETE",
      headers: { Authorization: "Bearer valid-session-token" },
    }), envBase);
    assert.equal(response.status, 409);
    assert.equal(deletes, 0);
  });
});


test("admin can bulk insert whitelisted price rows with one Supabase write", async () => {
  let observed = null;
  await mockFetch(async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/auth/v1/user")) return Response.json({ id: "user-1" });
    if (url.pathname.endsWith("/admins")) return Response.json([{ user_id: "user-1" }]);
    if (url.pathname.endsWith("/staff")) return Response.json([]);
    if (url.pathname.endsWith("/rest/v1/prices")) {
      observed = { method: init.method, headers: new Headers(init.headers), body: JSON.parse(init.body) };
      return Response.json(observed.body.map((row, i) => ({ id: 3970 + i, ...row })), { status: 201 });
    }
    throw new Error("Unexpected request: " + url);
  }, async () => {
    const response = await worker.fetch(req("/api/data/bulk/prices", {
      method: "POST",
      headers: { Authorization: "Bearer valid-session-token" },
      body: { rows: [
        { hotel_id: 212, room_idx: 0, date_from: "2027-01-01", date_to: "2027-01-01", sgl: 100, dbl: 100, tpl: 100, is_first: true, meal: "كروز" },
        { hotel_id: 212, room_idx: 1, date_from: "2027-01-04", date_to: "2027-01-04", sgl: 200, dbl: 200, tpl: 200, is_first: false, meal: "كروز" }
      ] },
    }), envBase);
    assert.equal(response.status, 201);
    assert.equal(observed.method, "POST");
    assert.equal(observed.body.length, 2);
    assert.equal(observed.headers.get("Authorization"), "Bearer valid-session-token");
    assert.equal((await response.json()).count, 2);
  });
});

test("staff cannot bulk write data", async () => {
  let writes = 0;
  await mockFetch(async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/auth/v1/user")) return Response.json({ id: "staff-1" });
    if (url.pathname.endsWith("/admins")) return Response.json([]);
    if (url.pathname.endsWith("/staff")) return Response.json([{ user_id: "staff-1", active: true }]);
    if (init.method === "POST") writes++;
    return Response.json([]);
  }, async () => {
    const response = await worker.fetch(req("/api/data/bulk/prices", {
      method: "POST",
      headers: { Authorization: "Bearer valid-session-token" },
      body: { rows: [{ hotel_id: 212, room_idx: 0, date_from: "2027-01-01", date_to: "2027-01-01", meal: "كروز" }] },
    }), envBase);
    assert.equal(response.status, 403);
    assert.equal(writes, 0);
  });
});

test("bulk writes reject rows with unknown columns before calling Supabase", async () => {
  let writes = 0;
  await mockFetch(async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/auth/v1/user")) return Response.json({ id: "user-1" });
    if (url.pathname.endsWith("/admins")) return Response.json([{ user_id: "user-1" }]);
    if (url.pathname.endsWith("/staff")) return Response.json([]);
    if (init.method === "POST") writes++;
    return Response.json([]);
  }, async () => {
    const response = await worker.fetch(req("/api/data/bulk/prices", {
      method: "POST",
      headers: { Authorization: "Bearer valid-session-token" },
      body: { rows: [{ hotel_id: 212, room_idx: 0, date_from: "2027-01-01", date_to: "2027-01-01", meal: "كروز", service_role: "nope" }] },
    }), envBase);
    assert.equal(response.status, 400);
    assert.equal(writes, 0);
  });
});


test("AI council uses the configured Gemini brain when OpenAI is not configured", async () => {
  const env = {
    ...envBase,
    AI_ENABLED: "true",
    GEMINI_API_KEY: "gemini-test-secret",
    AI_RATE_LIMITER: { limit: async () => ({ success: true }) },
  };
  await mockFetch(async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith("/auth/v1/user") || url.includes("/rest/v1/admins?") || url.includes("/rest/v1/staff?")) return membershipMock(url);
    if (url.includes("generativelanguage.googleapis.com")) {
      assert.equal(new Headers(init.headers).get("x-goog-api-key"), "gemini-test-secret");
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ search_terms: ["الغردقة"], stars: 5, region: "الغردقة", unsupported_terms: [] }) }] } }] });
    }
    throw new Error("Unexpected request: " + url);
  }, async () => {
    const response = await worker.fetch(req("/api/ai/chat", {
      method: "POST",
      headers: { Authorization: "Bearer valid-session-token" },
      body: { provider: "ensemble", messages: [{ role: "user", content: "ابحث عن فندق 5 نجوم في الغردقة" }] },
    }), env);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.provider, "ensemble");
    assert.equal(body.experts.length, 1);
    assert.equal(body.experts[0].provider, "gemini");
    assert.equal(body.partial, false);
    assert.match(body.text, /الغردقة/);
  });
});

test("AI council consults Gemini and OpenAI independently when both secrets exist", async () => {
  const calls = [];
  const env = {
    ...envBase,
    AI_ENABLED: "true",
    GEMINI_API_KEY: "gemini-test-secret",
    OPENAI_API_KEY: "openai-test-secret",
    AI_RATE_LIMITER: { limit: async () => ({ success: true }) },
  };
  await mockFetch(async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith("/auth/v1/user") || url.includes("/rest/v1/admins?") || url.includes("/rest/v1/staff?")) return membershipMock(url);
    if (url.includes("generativelanguage.googleapis.com")) {
      calls.push("gemini");
      return Response.json({ candidates: [{ content: { parts: [{ text: "تحليل البحث من Gemini" }] } }] });
    }
    if (url.includes("api.openai.com/v1/responses")) {
      calls.push("openai");
      assert.equal(new Headers(init.headers).get("Authorization"), "Bearer openai-test-secret");
      return Response.json({ output_text: "مراجعة مستقلة من OpenAI" });
    }
    throw new Error("Unexpected request: " + url);
  }, async () => {
    const response = await worker.fetch(req("/api/ai/chat", {
      method: "POST",
      headers: { Authorization: "Bearer valid-session-token" },
      body: { provider: "ensemble", messages: [{ role: "user", content: "قيّم طلب البحث" }] },
    }), env);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(calls.sort(), ["gemini", "openai"]);
    assert.equal(body.experts.length, 2);
    assert.equal(body.engines.length, 2);
    assert.match(body.text, /خبير البحث والنية/);
    assert.match(body.text, /المراجع المستقل/);
  });
});

test("AI council refuses to run when no provider secret is configured", async () => {
  const env = {
    ...envBase,
    AI_ENABLED: "true",
    AI_RATE_LIMITER: { limit: async () => ({ success: true }) },
  };
  await mockFetch(async input => membershipMock(String(input)), async () => {
    const response = await worker.fetch(req("/api/ai/chat", {
      method: "POST",
      headers: { Authorization: "Bearer valid-session-token" },
      body: { provider: "ensemble", messages: [{ role: "user", content: "حلل البحث" }] },
    }), env);
    assert.equal(response.status, 503);
  });
});
