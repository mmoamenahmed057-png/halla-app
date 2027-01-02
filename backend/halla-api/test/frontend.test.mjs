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

test("background animation pauses while hidden and resumes without polling the theme icon", () => {
  assert.match(html, /function draw\(\)\s*\{[\s\S]{0,500}if \(document\.hidden\) return;/);
  assert.match(html, /addEventListener\("visibilitychange", function\(\)\{[\s\S]{0,120}requestAnimationFrame\(draw\)/);
  assert.doesNotMatch(html, /setInterval\(function\(\)\{ if \(!document\.hidden\) renderBtn\(\); \}, 1000\)/);
  assert.match(html, /if\(!btn \|\| btn\.dataset\.v59bound\) return;/);
  assert.match(html, /function applyTheme\(\)[\s\S]{0,500}renderBtn\(\);/);
});

test("existing authentication and cloud sync guards remain present", () => {
  assert.match(html, /if \(syncBusy\) return;/);
  assert.match(html, /if \(snapshotBusy\) return window\.hallaCloudSnapshot;/);
  assert.match(html, /button\.disabled = true/);
  assert.match(html, /addEventListener\("unhandledrejection"/);
  assert.match(html, /addEventListener\("error"/);
});

test("admin panel requires sign-in and reveals management tools only to admins", () => {
  assert.match(html, /id="adminLockView" class="v43-auth-shell"/);
  assert.match(html, /id="hallaAuthEmail"/);
  assert.match(html, /id="hallaAuthPassword"/);
  assert.match(html, /id="btnAdminUnlock"/);
  assert.match(html, /id="btnForgotPassword"/);
  assert.match(html, /id="hallaRecoveryPanel"/);
  assert.doesNotMatch(html, /لوحة الأدمن بدون شاشة دخول/);
  assert.match(html, /if \(lock\) lock\.style\.display = role \? "none" : "block";/);
  assert.match(html, /if \(open\) open\.style\.display = role === "admin" \? "block" : "none";/);
  assert.match(html, /if \(staff\) staff\.style\.display = role === "staff" \? "block" : "none";/);
});

test("light theme uses a warm, non-glare palette instead of a white canvas", () => {
  assert.match(html, /--surface:rgba\(248,244,234,\.97\)/);
  assert.match(html, /background:#EEE9DE !important/);
  assert.match(html, /linear-gradient\(180deg,#F0EBDD,#E7E0D1 55%,#F3EFE5\)/);
  assert.doesNotMatch(html, /body\.halla59-light\{[^}]*background:#FFFFFF/);
});

test("corridor city selector drives the hotel results and AI search", () => {
  assert.equal((html.match(/id="selFilterCity"/g) || []).length, 1);
  assert.match(html, /function getDestinationCitiesForCorridor\(line\)/);
  assert.match(html, /const cities = getDestinationCitiesForCorridor\(state\.corridor\)/);
  assert.match(html, /if \(requestedCity && requestedCity !== "ALL" && h\.city !== requestedCity\) continue;/);
  assert.match(html, /"مدن الخط المتاحة: " \+ JSON\.stringify\(getDestinationCitiesForCorridor\(state\.corridor\)\)/);
  assert.match(html, /if \(state\.filterCity && state\.filterCity !== "ALL" && resolveHallaHotelCity\(hObj\[0\], hObj\[2\]\) !== state\.filterCity\) continue;/);
});

test("hotel city mapping separates the combined destination regions", () => {
  const resolver = html.match(/function resolveHallaHotelCity\(name, region\) \{[\s\S]*?\n\}/);
  assert.ok(resolver, "city resolver should exist");
  const sandbox = {};
  vm.runInNewContext(resolver[0] + "\nthis.resolve = resolveHallaHotelCity;", sandbox);
  assert.equal(sandbox.resolve("Tropitel Dahab Oasis", "دهب ونويبع وطابا"), "دهب");
  assert.equal(sandbox.resolve("Steigenberger Taba & Nelson Village", "دهب ونويبع وطابا"), "طابا");
  assert.equal(sandbox.resolve("Retac Qunay", "دهب ونويبع وطابا"), "دهب");
  assert.equal(sandbox.resolve("Fiord Club Resort & Spa", "دهب ونويبع وطابا"), "نويبع");
  assert.equal(sandbox.resolve("JAZ Elite Asteria", "الغردقة"), "سهل حشيش");
  assert.equal(sandbox.resolve("Pickalbatros Sands Port Ghalib", "مرسى علم والقصير"), "بورت غالب");
  assert.equal(sandbox.resolve("JAZ Elite Riviera", "مرسى علم والقصير"), "بورت غالب");
  assert.equal(sandbox.resolve("Malikia Resort Abu Dabbab", "مرسى علم والقصير"), "أبو دباب");
  assert.equal(sandbox.resolve("Creek El Gouna", "سهل حشيش والجونة"), "الجونة");
});

test("city detection handles overlapping names and multi-city requests safely", () => {
  const normalizer = html.match(/function normalizeHallaSearchText\(value\) \{[\s\S]*?\n\}/);
  const detector = html.match(/function detectCity\(q\) \{[\s\S]*?\n  \}/);
  assert.ok(normalizer && detector, "city search helpers should exist");
  const sandbox = {
    state: { corridor: "خط شرم الشيخ وجنوب سيناء" },
    getDestinationCitiesForCorridor(line) {
      if (line === "خط شرم الشيخ وجنوب سيناء") return ["شرم الشيخ", "دهب", "نويبع", "طابا"];
      if (line === "خط الغردقة والبحر الأحمر") return ["الغردقة", "مكادي باي", "سوما باي", "سهل حشيش", "الجونة"];
      return ["الأقصر", "أسوان", "الأقصر وأسوان"];
    }
  };
  vm.runInNewContext(normalizer[0] + "\n" + detector[0] + "\nthis.detect = detectCity;", sandbox);
  assert.equal(sandbox.detect("أفضل فنادق في دهب"), "دهب");
  sandbox.state.corridor = "خط الغردقة والبحر الأحمر";
  assert.equal(sandbox.detect("قارن سهل حشيش والجونة"), "");
  assert.equal(sandbox.detect("فنادق في مكادي وسوما باي"), "");
  sandbox.state.corridor = "خط الأقصر وأسوان والنايل كروز";
  assert.equal(sandbox.detect("فنادق الأقصر وأسوان"), "الأقصر وأسوان");
  assert.equal(sandbox.detect("فنادق أسوان"), "أسوان");
});

test("AI copilot sends conversation history and renders selectable package recommendations", () => {
  assert.match(html, /window\.hallaSendChatMessage = async function\(question, context\)/);
  assert.match(html, /hallaAiChatHistory\.slice\(-8\)/);
  assert.match(html, /content:cleanQuestion/);
  assert.match(html, /\]\)\.slice\(-10\)/);
  assert.match(html, /body:JSON\.stringify\(\{provider:selectedProvider,messages:messages\}\)/);
  assert.match(html, /data-ai-pick=.*data-ai-append=/);
  assert.match(html, /appendToPackage: true/);
  assert.match(html, /state\.stops\.push\(\{ region: hRegion, hId: id, rIdx: 0/);
  assert.doesNotMatch(html, /tryExternalAi\(inp \? String\(inp\.value\|\|""\)\.trim\(\) : ""\)/);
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
  assert.ok(html.includes("body.halla59-light{--surface:rgba(248,244,234,.97)"));
  assert.ok(html.includes("body.halla59-light .card{background:var(--surface)"));
  assert.ok(!html.includes("body.halla59-light .card,body.halla59-light .panel,body.halla59-light .box,body.halla59-light section"));
  assert.ok(html.includes("body.halla59-light .card-head.teal{"));
  assert.ok(html.includes("body.halla59-light .card-head.gold{"));
});

test("V59 warm theme removes the legacy opaque V52 background layer", () => {
  const v59 = html.slice(html.indexOf("/* ===== Halla V59:"));
  assert.match(v59, /var legacyBackground = document\.getElementById\("hallaBg52"\)/);
  assert.match(v59, /if \(legacyBackground && legacyBackground !== wrap\) legacyBackground\.remove\(\)/);
});

test("V58 no longer overwrites the V59 theme toggle icon on an interval", () => {
  const v58Start = html.indexOf("/* ===== Halla V58:");
  const v59Start = html.indexOf("/* ===== Halla V59:");
  assert.ok(v58Start >= 0 && v59Start > v58Start);
  const v58 = html.slice(v58Start, v59Start);
  assert.doesNotMatch(v58, /setInterval\(render,\s*900\)/);
});

test("hotel cheapest-date suggestions use selected room, rate boundaries and full stay total", () => {
  const calcStart = html.indexOf("function calcRoomMix(");
  const dateStart = html.indexOf("function hallaIsValidIsoDate(", calcStart);
  const cheapestStart = html.indexOf("function cheapestDates47(");
  const cheapestEnd = html.indexOf("\n  function hotelName47(", cheapestStart);
  assert.ok(calcStart >= 0 && dateStart > calcStart && cheapestStart >= 0 && cheapestEnd > cheapestStart,
    "pricing helpers should exist");
  const calcSource = html.slice(calcStart, dateStart);
  const cheapestSource = html.slice(cheapestStart, cheapestEnd);
  const addDays = (iso, days) => {
    const date = new Date(iso + "T12:00:00Z");
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  };
  const prices = [
    { rIdx: 0, from: "2027-01-05", to: "2027-01-05", sgl: 100, dbl: 100, tpl: 150 },
    { rIdx: 0, from: "2027-01-06", to: "2027-01-06", sgl: 200, dbl: 200, tpl: 250 },
    { rIdx: 0, from: "2027-01-07", to: "2027-01-08", sgl: 150, dbl: 150, tpl: 200 },
    { rIdx: 1, from: "2027-01-05", to: "2027-01-08", sgl: 1, dbl: 1, tpl: 1 }
  ];
  const sandbox = {
    DB: { prices: [] },
    PRICES_BY_HOTEL: { 1: prices },
    state: { mode: "single", singleNights: 2, adults: 2, roomMix: "auto", startDate: "2027-01-05",
      stops: [{ hId: 1, rIdx: 0, nights: 2, customNightAdj: 10 }] },
    HOTEL_MAP: { 1: { basis: "للغرفة في الليلة", rooms: ["Standard", "Deluxe"] } },
    addDays,
    window: {},
    console: { error() {} },
    Set, Date, Number, Math, Array
  };
  vm.runInNewContext(calcSource + "\nthis.calcRoomMix = calcRoomMix;", sandbox);
  sandbox.hallaIsValidIsoDate = value => /^\d{4}-\d{2}-\d{2}$/.test(String(value));
  sandbox.window.checkStayNightCoverage = (id, roomIndex, start, nights) => {
    const covered = [], missing = [], ambiguousDates = [];
    for (let i = 0; i < nights; i++) {
      const day = addDays(start, i);
      const matches = sandbox.PRICES_BY_HOTEL[id].filter(p => p.rIdx === roomIndex && p.from <= day && p.to >= day);
      if (!matches.length) missing.push(day);
      else if (matches.length > 1) ambiguousDates.push(day);
      else covered.push({ date: day, row: matches[0] });
    }
    return { allCovered: !missing.length && !ambiguousDates.length, ambiguousRates: !!ambiguousDates.length,
      covered, missingDates: missing, ambiguousDates, rateChangedMidStay: covered.length > 1 &&
        covered.some(x => x.row !== covered[0].row) };
  };
  vm.runInNewContext(cheapestSource + "\nthis.result = cheapestDates47(1, 8, 0);", sandbox);
  assert.equal(sandbox.result.length, 3);
  assert.equal(sandbox.result[0].from, "2027-01-05");
  assert.equal(sandbox.result[0].price, 320);
  assert.equal(sandbox.result[0].to, "2027-01-07");
  assert.equal(sandbox.result[1].from, "2027-01-07");
  assert.equal(sandbox.result[1].price, 320);
  assert.ok(sandbox.result.every(row => row.roomIndex === 0), "do not mix another room's cheaper rates");
  assert.ok(sandbox.result.some(row => row.from === "2027-01-07"),
    "include a best date at the end of a multi-day rate range");

  prices.push({ rIdx: 0, from: "2027-01-05", to: "2027-01-05", sgl: 50, dbl: 50, tpl: 50 });
  vm.runInNewContext(cheapestSource + "\nthis.result = cheapestDates47(1, 8, 0);", sandbox);
  assert.ok(!sandbox.result.some(row => row.from === "2027-01-05"),
    "reject overlapping prices for any night");
});

test("hotel cheapest-date suggestions reject incomplete and overlapping price coverage", () => {
  const start = html.indexOf("function cheapestDates47(");
  const end = html.indexOf("\n  function hotelName47(", start);
  assert.ok(start >= 0 && end > start, "cheapest-date engine should exist");
  const cheapest = html.slice(start, end);
  assert.match(cheapest, /coverage\.ambiguousRates/);
  assert.match(cheapest, /coverage\.covered\.length !== pricedNights/);
  assert.match(cheapest, /Number\(row\.rIdx\) !== roomIndex/);
  assert.match(cheapest, /addDays\(boundary, -pricedNights - 1\)/);
});


test("health dashboard avoids anon-role requests and parallelizes cloud counts", () => {
  const start = html.indexOf("async function openHealth47()");
  const end = html.indexOf("/* ----------", start + 1);
  assert.ok(start >= 0 && end > start, "health dashboard function should exist");
  const health = html.slice(start, end);
  assert.doesNotMatch(health, /supaGet\("hotels\?select=id&limit=1"\)/);
  assert.match(health, /if \(!token\)/);
  assert.match(health, /"Authorization": "Bearer " \+ token/);
  assert.match(health, /Promise\.all\(\["hotels","prices","staff","staff_invites","activity_log"\]\.map\(count47\)\)/);
});


test("staff invite uses cryptographically generated code and sends the same code to Supabase", () => {
  const start = html.indexOf("function genInviteCode47()");
  const end = html.indexOf("async function openStaff47()", start);
  assert.ok(start >= 0 && end > start, "staff invite generator should exist");
  const generator = html.slice(start, end);
  assert.match(generator, /window\.crypto\.getRandomValues\(buf\)/);
  assert.doesNotMatch(generator, /Math\.random/);
  assert.match(html, /supaRpc\("create_staff_invite", \{ p_label: label, p_days: days, p_code: code \}\)/);
});
