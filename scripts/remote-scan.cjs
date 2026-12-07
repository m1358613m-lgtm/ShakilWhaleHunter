const { chromium } = require("playwright");
const fs = require("node:fs");

const PAGE_URL = process.env.PAGES_URL || "https://m1358613m-lgtm.github.io/ShakilWhaleHunter/";
const OUTPUT = "scheduled-status.json";

function nextScheduledSlot(date = new Date()) {
  const slots = [7, 22, 37, 52];
  const d = new Date(date);
  d.setUTCSeconds(0, 0);
  const next = slots.find(minute => minute > d.getUTCMinutes());
  if (next !== undefined) {
    d.setUTCMinutes(next);
  } else {
    d.setUTCHours(d.getUTCHours() + 1);
    d.setUTCMinutes(slots[0]);
  }
  return d.toISOString();
}

(async () => {
  const startedAt = new Date();
  const eventName = process.env.GITHUB_EVENT_NAME || "unknown";
  const triggerType = eventName === "schedule" ? "schedule" :
    eventName === "workflow_dispatch" ? "manual" :
    eventName === "push" ? "push" : "other";
  let browser;
  const report = {
    runStartedAt: startedAt.toISOString(),
    scannedAt: startedAt.toISOString(),
    nextScheduledAt: nextScheduledSlot(startedAt),
    triggerType,
    eventName,
    runId: process.env.GITHUB_RUN_ID || null,
    runNumber: process.env.GITHUB_RUN_NUMBER || null,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT || null,
    schedule: "7,22,37,52 * * * * (UTC)",
    requestedSymbols: 15,
    status: "error",
    successfulSymbols: 0,
    errorCount: 0,
    signalCount: 0,
    errorDetails: [],
    rows: [],
    error: null
  };

  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(30000);

    await page.goto(PAGE_URL, { waitUntil: "domcontentloaded", timeout: 90000 });
    await page.locator("#connection").waitFor({ state: "visible", timeout: 90000 });
    await page.waitForFunction(() => {
      const t = document.querySelector("#connection")?.innerText || "";
      return t.includes("متصل") || t.includes("خطا") || t.includes("خطای");
    }, undefined, { timeout: 90000 });
    await page.waitForFunction(() => {
      const button = document.querySelector("#testConnection");
      return button && !button.disabled;
    }, undefined, { timeout: 30000 });

    await page.locator("#maxSymbols").fill("15");
    await page.locator("#minFamilies").selectOption("2");
    await page.locator("#scanInterval").fill("900");

    await page.locator("#scanBtn").click();
    await page.waitForFunction(() => {
      const t = document.querySelector("#scanStatus")?.innerText || "";
      return t.includes("پایان موفق") || t.includes("خطا:");
    }, undefined, { timeout: 12 * 60 * 1000 });

    const data = await page.evaluate(() => {
      const text = id => document.getElementById(id)?.innerText?.trim() || "";
      const rows = [...document.querySelectorAll("#results tr")].map(tr =>
        [...tr.querySelectorAll("td")].map(td => td.innerText.trim())
      ).filter(row => row.length);
      const nearHeaders = [...document.querySelectorAll("#nearSignalRows")][0]
        ?.closest("table")?.querySelectorAll("thead th");
      const nearHeaderNames = [...(nearHeaders || [])].map(th => th.innerText.trim());
      const nearIndex = name => nearHeaderNames.indexOf(name);
      const nearCandidates = [...document.querySelectorAll("#nearSignalRows tr")].map(tr => {
        const c = [...tr.querySelectorAll("td")].map(td => td.innerText.trim());
        if (c.length < 8 || !c[0] || c[0].includes("در این اسکن")) return null;
        const cell = name => {
          const i = nearIndex(name);
          return i >= 0 ? (c[i] || "") : "";
        };
        const numeric = value => {
          const n = Number(String(value || "").split("/")[0].replace(/[^0-9.]/g, ""));
          return Number.isFinite(n) ? n : 0;
        };
        return {
          symbol: cell("نماد") || c[0],
          direction: cell("جهت") || c[1],
          agreement: cell("توافق") || c[2],
          proximityScore: numeric(cell("امتیاز نزدیکی")),
          strength: numeric(cell("قدرت روند")),
          trendDirection: cell("رأی روند"),
          scalpDirection: cell("رأی SCALP"),
          stage: cell("وضعیت فرصت"),
          blockers: cell("شرط‌های باقی‌مانده")
        };
      }).filter(Boolean);
      const errorText = text("scanErrors");
      const errors = errorText && !errorText.includes("خطای داده ثبت نشد")
        ? errorText.split("\n").filter(Boolean) : [];
      return {
        scanStatus: text("scanStatus"),
        scanProgress: text("scanProgress"),
        requestedSymbols: Number(text("statSymbols")) || 15,
        successfulSymbols: rows.filter(r => r.length > 1 && !r.join(" ").includes("داده‌ای برای نمایش")).length,
        errorCount: Number(text("statErrors")) || errors.length,
        signalCount: Number(text("statSignals")) || 0,
        errorDetails: errors.slice(0, 20),
        nearCandidates: nearCandidates.slice(0, 15),
        rows: rows.slice(0, 15).map(r => r.slice(0, 13))
      };
    });

    Object.assign(report, data);
    report.scannedAt = new Date().toISOString();
    report.status = data.scanStatus.includes("پایان موفق") ? "success" : "error";
  } catch (error) {
    report.error = String(error?.stack || error);
    report.errorDetails = [String(error?.message || error)];
  } finally {
    if (browser) await browser.close().catch(() => {});
    fs.writeFileSync(OUTPUT, JSON.stringify(report, null, 2) + "\n");
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
