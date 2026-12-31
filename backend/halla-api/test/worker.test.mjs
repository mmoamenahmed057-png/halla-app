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
      assert.match(url, /models\/gemini-3\.8-flash:generateContent$/);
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
    assert.equal(body.model, "gemini-3.8-flash");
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