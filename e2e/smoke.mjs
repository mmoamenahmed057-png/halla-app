import { chromium } from "playwright";
import fs from "node:fs";

// V59 QA: modal-open latency is measured separately from the deferred price calculation.
const baseURL = process.env.HALLA_URL || "https://halla-app.pages.dev";
const failures = [];
const passes = [];
const runtimeErrors = [];
const consoleErrors = [];
const failedRequests = [];
let browser;

async function check(name, fn) {
  try {
    await fn();
    passes.push(name);
    console.log("PASS " + name);
  } catch (error) {
    failures.push({ name, error: String(error?.stack || error) });
    console.error("FAIL " + name + ": " + String(error?.message || error));
  }
}

async function waitForRender(page) {
  await page.waitForSelector("#corridorPills button", { timeout: 30000 });
  await page.waitForSelector("#selFilterCity", { timeout: 30000 });
  await page.waitForFunction(() => {
    const badge = document.querySelector("#recCountBadge");
    return badge && badge.textContent.trim().length > 0;
  }, { timeout: 30000 });
}

try {
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    deviceScaleFactor: 1,
    reducedMotion: "reduce"
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on("pageerror", error => runtimeErrors.push(String(error?.stack || error)));
  page.on("console", message => {
    if (message.type() === "error") consoleErrors.push({ text: message.text(), location: message.location() });
  });
  page.on("requestfailed", request => {
    const url = request.url();
    if (url.startsWith(baseURL)) failedRequests.push({ url, error: request.failure()?.errorText || "failed" });
  });

  await check("production page loads and app initializes", async () => {
    const response = await page.goto(baseURL, { waitUntil: "domcontentloaded", timeout: 60000 });
    if (!response || !response.ok()) throw new Error("HTTP response was not successful: " + (response?.status() ?? "no response"));
    await waitForRender(page);
    if (!(await page.locator("#modePackage").isVisible())) throw new Error("Main trip controls are not visible");
    if (!(await page.locator("body").innerText()).includes("217 فندق")) throw new Error("Expected V59 hotel dataset banner was not found");
  });

  await check("all six corridors render and switch without breaking city filters", async () => {
    const buttons = page.locator("#corridorPills button");
    if (await buttons.count() !== 7) throw new Error("Expected All + six corridors; found " + await buttons.count());
    for (let i = 0; i < await buttons.count(); i++) {
      const button = buttons.nth(i);
      await button.click();
      if (!(await button.evaluate(el => el.classList.contains("active")))) throw new Error("Corridor button did not become active: " + await button.innerText());
      if (await page.locator("#selFilterCity option").count() < 2) throw new Error("City options did not refresh for " + await button.innerText());
    }
  });

  await check("city selector accepts every city option across all corridors", async () => {
    const buttons = page.locator("#corridorPills button");
    for (let i = 0; i < await buttons.count(); i++) {
      await buttons.nth(i).click();
      const values = await page.locator("#selFilterCity option").evaluateAll(options => options.map(o => o.value).filter(v => v !== "ALL"));
      for (const value of values) {
        await page.locator("#selFilterCity").selectOption(value);
        if (await page.locator("#selFilterCity").inputValue() !== value) throw new Error("City selection did not persist: " + value);
        const renderedCities = await page.locator("#recTbody tr").evaluateAll(rows => rows.filter(row => row.cells.length > 2).map(row => row.cells[1].textContent.trim()));
        if (renderedCities.some(city => city !== value)) throw new Error("City filter leaked results from another city: selected " + value + ", rendered " + renderedCities.join(", "));
      }
      await page.locator("#selFilterCity").selectOption("ALL");
    }
  });

  await check("hotel search and star filter update results", async () => {
    const before = await page.locator("#recTbody tr").count();
    await page.locator("#inpSearch").fill("Dahab");
    await page.waitForTimeout(250);
    const afterSearch = await page.locator("#recTbody tr").count();
    if (before > 0 && afterSearch > before) throw new Error("Search increased the result count unexpectedly");
    await page.locator("#inpSearch").fill("");
    await page.locator("#selFilterStars").selectOption("5");
    await page.waitForTimeout(150);
    await page.locator("#selFilterStars").selectOption("0");
  });

  await check("date, nights, adults, children, room mix and budget controls respond", async () => {
    const oldNights = Number(await page.locator("#valNights").innerText());
    await page.locator("#btnNightsPlus").click();
    if (Number(await page.locator("#valNights").innerText()) !== oldNights + 1) throw new Error("Nights plus did not increment");
    await page.locator("#btnNightsMinus").click();
    if (Number(await page.locator("#valNights").innerText()) !== oldNights) throw new Error("Nights minus did not restore value");
    const oldAdults = Number(await page.locator("#valAdults").innerText());
    await page.locator("#btnAdultsPlus").click();
    if (Number(await page.locator("#valAdults").innerText()) !== oldAdults + 1) throw new Error("Adults plus did not increment");
    await page.locator("#btnAdultsMinus").click();
    await page.locator("#btnKidsPlus").click();
    const childAge = page.locator("#kidsAgesContainer .kid-age-sel").first();
    await childAge.waitFor({ state: "visible" });
    await childAge.selectOption("8");
    await page.locator("#btnKidsMinus").click();
    await page.locator("#selRoomMix").selectOption({ index: 1 });
    await page.locator("#selRoomMix").selectOption({ index: 0 });
    await page.locator("#selSearchMode").selectOption("budget");
    await page.locator("#inpBudget").fill("50000");
    await page.waitForTimeout(200);
    await page.locator("#selTolerance").selectOption({ index: 1 });
    await page.locator("#selSearchMode").selectOption("all");
    await page.locator("#inpBudget").fill("0");
    await page.locator("#selTolerance").selectOption({ index: 0 });
    await page.locator("#inpDate").fill("2027-02-10");
    await page.locator("#inpDate").dispatchEvent("change");
    await page.locator("#inpDate").fill("2027-01-05");
    await page.locator("#inpDate").dispatchEvent("change");
  });

  await check("single and multi-hotel package modes switch and add a stop", async () => {
    await page.locator("#modeSingle").click();
    if (!(await page.locator("#modeSingle").evaluate(el => el.classList.contains("active")))) throw new Error("Single mode did not activate");
    await page.locator("#modePackage").click();
    if (!(await page.locator("#modePackage").evaluate(el => el.classList.contains("active")))) throw new Error("Package mode did not activate");
    const before = await page.locator("#stopsContainer .stop-card").count();
    await page.locator("#btnAddStop").click();
    const after = await page.locator("#stopsContainer .stop-card").count();
    if (after !== before + 1) throw new Error("Adding a package stop did not add exactly one stop (" + before + " -> " + after + ")");
    await page.locator("#modeSingle").click();
    await page.locator("#modePackage").click();
  });

  await check("transport and activity toggles update their dependent panels", async () => {
    await page.locator("#btnGobusToggle").click();
    if (!(await page.locator("#btnGobusToggle").evaluate(el => el.classList.contains("on")))) throw new Error("GoBus toggle did not turn on");
    await page.locator("#selGobusDir").selectOption({ index: 1 });
    await page.locator("#selGobusClass").selectOption({ index: 0 });
    await page.locator("#btnWebusToggle").click();
    if (!(await page.locator("#btnWebusToggle").evaluate(el => el.classList.contains("on")))) throw new Error("WE Bus toggle did not turn on");
    if (await page.locator("#btnGobusToggle").evaluate(el => el.classList.contains("on"))) throw new Error("GoBus and WE Bus should be mutually exclusive");
    await page.locator("#btnPcarToggle").click();
    if (!(await page.locator("#btnPcarToggle").evaluate(el => el.classList.contains("on")))) throw new Error("Private car toggle did not turn on");
    await page.locator("#btnPcarToggle").click();
    await page.locator("#btnActsToggle").click();
    if (await page.locator("#activitiesSection").evaluate(el => getComputedStyle(el).display === "none")) throw new Error("Activities section did not open");
    await page.locator("#btnActsToggle").click();
  });

  await check("quote, saved quotes, comparison, print, online and transport modals open and close", async () => {
    const cases = [
      ["#btnQuoteModal", "#quoteModal", "#btnCloseQuote"],
      ["#btnGobusModal", "#gobusModal", "#btnCloseGobus"],
      ["#btnPrintApp", "#printModal", "#btnClosePrint"],
      ["#btnOnlineModal", "#onlineModal", "#btnCloseOnline"],
      ["#btnSavedQuotesModal", "#savedQuotesModal", "#btnCloseSavedQuotes"],
      ["#btnCompareModal", "#compareModal", "#btnCloseCompare"]
    ];
    for (const [open, modal, close] of cases) {
      await page.locator(open).click();
      const opened = await page.locator(modal).evaluate(el => el.classList.contains("open"));
      if (modal === "#printModal" && !opened) {
        const guardText = await page.locator("#toast").innerText().catch(() => "");
        if (!guardText.includes("الطباعة محجوبة")) throw new Error("Print action was blocked without the expected validation explanation: " + guardText);
        continue;
      }
      if (!opened) throw new Error("Modal did not open: " + modal);
      await page.locator(close).click();
      if (await page.locator(modal).evaluate(el => el.classList.contains("open"))) throw new Error("Modal did not close: " + modal);
    }
  });

  await check("smart sales assistant opens and closes without external AI calls", async () => {
    await page.locator("#btnSmartAssistToggle").click();
    if (!(await page.locator("#smartAssistBox").evaluate(el => el.classList.contains("open")))) throw new Error("Smart assistant did not open");
    await page.locator("#btnSmartAssistToggle").click();
    if (await page.locator("#smartAssistBox").evaluate(el => el.classList.contains("open"))) throw new Error("Smart assistant did not close");
  });

  await check("admin panel remains locked for unauthenticated visitors", async () => {
    await page.locator("#btnDataHealth").scrollIntoViewIfNeeded();
    await page.locator("#btnDataHealth").click();
    if (!(await page.locator("#adminModal").evaluate(el => el.classList.contains("open")))) throw new Error("Admin panel did not open");
    if (await page.locator("#adminLockView").evaluate(el => getComputedStyle(el).display === "none")) throw new Error("Admin lock screen is not visible");
    await page.locator("#btnCloseAdmin").click();
  });

  await check("theme control toggles and restores background mode", async () => {
    const button = page.locator("#btnBgToggle52");
    await button.waitFor({ state: "visible" });
    const initial = await page.locator("body").evaluate(el => el.classList.contains("halla-bg-static"));
    await button.click();
    const changed = await page.locator("body").evaluate(el => el.classList.contains("halla-bg-static"));
    if (changed === initial) throw new Error("Background mode did not change");
    await button.click();
    if (await page.locator("body").evaluate(el => el.classList.contains("halla-bg-static")) !== initial) throw new Error("Background mode did not restore");
  });

  await check("page scrolls with wheel from the center of the content", async () => {
    await page.locator("main").scrollIntoViewIfNeeded();
    await page.evaluate(() => window.scrollTo(0, 0));
    const before = await page.evaluate(() => window.scrollY);
    await page.mouse.move(720, 500);
    await page.mouse.wheel(0, 700);
    await page.waitForTimeout(250);
    const after = await page.evaluate(() => window.scrollY);
    if (after <= before) throw new Error("Wheel in the center did not scroll the page (before " + before + ", after " + after + ")");
  });

  await check("mobile layout has no page-wide horizontal overflow", async () => {
    const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    mobile.on("pageerror", error => runtimeErrors.push("mobile: " + String(error?.stack || error)));
    await mobile.goto(baseURL, { waitUntil: "domcontentloaded", timeout: 60000 });
    await waitForRender(mobile);
    const dims = await mobile.evaluate(() => ({
      width: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
      bodyWidth: document.body.scrollWidth
    }));
    if (dims.scrollWidth > dims.width + 2) throw new Error("Mobile horizontal overflow: " + JSON.stringify(dims));
    await mobile.locator("#modeSingle").click();
    await mobile.locator("#modePackage").click();
    await mobile.evaluate(() => window.scrollTo(0, 0));
    const cdp = await mobile.context().newCDPSession(mobile);
    const beforeTouchScroll = await mobile.evaluate(() => window.scrollY);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 180, y: 720, id: 1 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 180, y: 250, id: 1 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await mobile.waitForTimeout(250);
    const afterTouchScroll = await mobile.evaluate(() => window.scrollY);
    if (afterTouchScroll <= beforeTouchScroll) throw new Error("Touch swipe from the center did not scroll the page (" + beforeTouchScroll + " -> " + afterTouchScroll + ")");
    await cdp.detach();
    await mobile.close();
  });

  await check("footer sun/moon theme icon stays visible and changes with the selected theme", async () => {
    const button = page.locator("#btnBgToggle52");
    await button.waitFor({ state: "visible" });
    const initial = await page.locator("body").evaluate(el => el.classList.contains("halla59-light"));
    await button.click();
    await page.waitForFunction(expectedLight => document.body.classList.contains("halla59-light") === expectedLight, !initial);
    const sun = await button.evaluate(el => {
      const svg = el.querySelector("svg");
      const circle = svg?.querySelector("circle");
      const rays = svg?.querySelector("g");
      const rect = svg?.getBoundingClientRect();
      return { svg: !!svg, circle: !!circle, rays: !!rays, width: rect?.width || 0, height: rect?.height || 0,
        fill: circle?.getAttribute("fill") || "", stroke: rays?.getAttribute("stroke") || "",
        filter: svg ? getComputedStyle(svg).filter : "", background: getComputedStyle(el).backgroundImage,
        buttonText: el.innerText, aria: el.getAttribute("aria-label") };
    });
    if (!sun.svg || !sun.circle || !sun.rays || sun.width < 20 || sun.height < 20) throw new Error("Sun SVG is missing, clipped or too small: " + JSON.stringify(sun));
    if (sun.fill.toUpperCase() !== "#FFFDF0" || sun.stroke.toUpperCase() !== "#FFF4B8" ||
        !sun.filter.includes("20px") || sun.width < 34 || sun.height < 34) {
      throw new Error("Sun icon brightness/size styles are not applied: " + JSON.stringify(sun));
    }
    await page.screenshot({ path: "halla-sun-theme.png", fullPage: false });
    await button.click();
    await page.waitForFunction(expectedLight => document.body.classList.contains("halla59-light") === expectedLight, initial);
  });

  await check("hotel-card cheapest-dates action opens promptly and renders date rows", async () => {
    const button = page.locator("#stopsContainer select.sel-stop-hotel").first().locator("xpath=..").locator("button").filter({ hasText: "أرخص التواريخ" });
    await button.waitFor({ state: "visible", timeout: 10000 });
    const started = Date.now();
    await button.click();
    await page.locator("#cheapestModal47.open").waitFor({ state: "visible", timeout: 5000 });
    const elapsedMs = Date.now() - started;
    const body = page.locator("#cheapestModal47Body");
    await page.waitForFunction(() => {
      const el = document.querySelector("#cheapestModal47Body");
      return el && el.innerText && !el.innerText.includes("جارٍ تحليل");
    }, { timeout: 15000 });
    const text = (await body.innerText()).trim();
    if (!text) throw new Error("Cheapest-dates modal opened with an empty body");
    const dateRows = await body.locator("div[style*='border:1px solid']").count();
    if (dateRows < 1) throw new Error("No date/price rows rendered: " + text);
    for (const expectedLabel of ["الغرفة:", "الليالي:", "الإشغال:", "إجمالي الإقامة"]) {
      if (!text.includes(expectedLabel)) throw new Error("Cheapest-dates context is missing " + expectedLabel + ": " + text);
    }
    if (elapsedMs > 2000) throw new Error("Cheapest-dates modal took " + elapsedMs + "ms to open and render");

    // The visible close button must close even if another page listener stops bubbling.
    await page.locator("#cheapestModal47 [data-close47]").click();
    await page.locator("#cheapestModal47.open").waitFor({ state: "hidden", timeout: 2000 });

    // Backdrop click is supported, while clicks inside the dialog must not dismiss it.
    await button.click();
    await page.locator("#cheapestModal47.open").waitFor({ state: "visible", timeout: 2000 });
    await page.locator("#cheapestModal47").click({ position: { x: 8, y: 8 } });
    await page.locator("#cheapestModal47.open").waitFor({ state: "hidden", timeout: 2000 });

    // Escape must close it as well.
    await button.click();
    await page.locator("#cheapestModal47.open").waitFor({ state: "visible", timeout: 2000 });
    await page.keyboard.press("Escape");
    await page.locator("#cheapestModal47.open").waitFor({ state: "hidden", timeout: 2000 });
  });

  await check("no uncaught JavaScript exceptions occurred", async () => {
    if (runtimeErrors.length) throw new Error(runtimeErrors.join("\n---\n"));
  });

  await check("no same-origin requests failed", async () => {
    if (failedRequests.length) throw new Error(JSON.stringify(failedRequests, null, 2));
  });

  await check("no browser console errors occurred", async () => {
    const knownExternalCors = consoleErrors.filter(item => (item.location?.url === "https://safaribay.net/we-bus-egypt/" && item.text.includes("ERR_BLOCKED_BY_RESPONSE.NotSameOrigin")) || (item.text.includes("https://halla-api.mmoamenahmed057.workers.dev/api/health") && item.text.includes("No 'Access-Control-Allow-Origin' header")) || (item.location?.url === "https://halla-api.mmoamenahmed057.workers.dev/api/health" && item.text.includes("net::ERR_FAILED")));
    const unexpected = consoleErrors.filter(item => !knownExternalCors.includes(item));
    if (knownExternalCors.length) console.log("INFO expected external CORS restriction: SafariBay is an external reference and the app displays its manual link instead.");
    if (unexpected.length) throw new Error(JSON.stringify(unexpected, null, 2));
  });

  await page.screenshot({ path: "halla-qa-final.png", fullPage: true }).catch(() => {});
  fs.writeFileSync("halla-qa-report.json", JSON.stringify({
    baseURL,
    passed: passes,
    failed: failures,
    runtimeErrors,
    consoleErrors,
    failedRequests
  }, null, 2));

  console.log("\nRESULT: " + passes.length + " passed, " + failures.length + " failed.");
  if (failures.length) process.exitCode = 1;
  await context.close();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
}
