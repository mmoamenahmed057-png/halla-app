import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const html = readFileSync(new URL("../../../index.html", import.meta.url), "utf8");

test("frontend remains on Halla V59 without a version bump", () => {
  assert.match(html, /Halla Premium V59/);
  assert.match(html, /var CURRENT = "V59"/);
  assert.doesNotMatch(html, /Halla Premium V60/);
});

test("all inline JavaScript blocks parse", () => {
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]
    .filter(([, attributes]) => !/\bsrc\s*=/.test(attributes) && !/\btype\s*=\s*["']application\/json/i.test(attributes));
  assert.ok(scripts.length >= 10, "expected the existing inline application scripts");
  for (const [index, match] of scripts.entries()) {
    const code = match[2].trim();
    if (code) assert.doesNotThrow(() => new vm.Script(code, { filename: `index.html:inline-${index + 1}` }));
  }
});

test("search and budget inputs use the coalescing render scheduler", () => {
  assert.match(html, /function scheduleHallaRender\(\)[\s\S]{0,700}\}, 100\);/);
  assert.match(html, /getElementById\("inpBudget"\)\.addEventListener\("input", e => \{[^}]*scheduleHallaRender\(\);/);
  assert.match(html, /getElementById\("inpSearch"\)\.addEventListener\("input", e => \{[\s\S]{0,260}?scheduleHallaRender\(\);/);
});

test("render scheduler collapses rapid updates into one render", () => {
  const match = html.match(/let hallaRenderTimer = 0;[\s\S]*?function scheduleHallaRender\(\) \{[\s\S]*?\n\}/);
  assert.ok(match, "scheduler source should exist");
  let nextId = 0;
  const timers = new Map();
  let renders = 0;
  const sandbox = {
    setTimeout(fn, delay) { const id = ++nextId; timers.set(id, { fn, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    renderAll() { renders++; },
    console: { error() {} }
  };
  vm.runInNewContext(match[0] + "\nscheduleHallaRender(); scheduleHallaRender();", sandbox);
  assert.equal(timers.size, 1);
  const [timer] = [...timers.values()];
  assert.equal(timer.delay, 100);
  timer.fn();
  assert.equal(renders, 1);
});

test("AI requests reject concurrent submissions and always release the lock", () => {
  assert.match(html, /var externalAiRequestPending = false;/);
  assert.match(html, /if\(externalAiRequestPending\) return \{ok:false,error:/);
  assert.match(html, /finally \{[\s\S]{0,100}externalAiRequestPending = false;/);
  assert.match(html, /let result;[\s\S]{0,500}catch \(error\)[\s\S]{0,180}result = \{ ok: false/);
});

test("background animation pauses while hidden and resumes when visible", () => {
  assert.match(html, /function draw\(\)\s*\{[\s\S]{0,500}if \(document\.hidden\) return;/);
  assert.match(html, /addEventListener\("visibilitychange", function\(\)\{[\s\S]{0,120}requestAnimationFrame\(draw\)/);
  assert.match(html, /setInterval\(function\(\)\{ if \(!document\.hidden\) renderBtn\(\); \}, 1000\)/);
});

test("existing authentication and cloud sync guards remain present", () => {
  assert.match(html, /if \(syncBusy\) return;/);
  assert.match(html, /if \(snapshotBusy\) return window\.hallaCloudSnapshot;/);
  assert.match(html, /button\.disabled = true/);
  assert.match(html, /addEventListener\("unhandledrejection"/);
  assert.match(html, /addEventListener\("error"/);
});

test("frontend source stays within the 1.15 MB maintenance budget", () => {
  assert.ok(Buffer.byteLength(html, "utf8") < 1_150_000, "unexpected frontend bundle growth");
});

test("cloud sync locks before its first network wait and always unlocks", () => {
  const start = html.indexOf("async function syncAdditions()");
  assert.ok(start >= 0, "syncAdditions should exist");
  const end = html.indexOf("\n  }", start);
  assert.ok(end > start, "syncAdditions should have a closing boundary");
  const source = html.slice(start, end);
  const lock = source.indexOf("syncBusy = true");
  const firstWait = source.indexOf("await fetchSnapshot(true)");
  assert.ok(lock >= 0 && firstWait > lock, "sync lock must be set before the first network wait");
  assert.match(source, /button\.disabled = true/);
  assert.match(source, /finally[\s\S]*syncBusy = false/);
});

test("light theme preserves section and component-specific colors", () => {
  assert.match(html, /body\\.halla59-light\\{[^}]*--surface:rgba\\(255,255,255/);
  assert.match(html, /body\\.halla59-light \\.card\\{background:var\\(--surface\\)/);
  assert.doesNotMatch(html, /body\\.halla59-light \\.card,body\\.halla59-light \\.panel,body\\.halla59-light \\.box,body\\.halla59-light section/);
  assert.match(html, /body\\.halla59-light \\.card-head\\.teal\\{/);
  assert.match(html, /body\\.halla59-light \\.card-head\\.gold\\{/);
});
