const { chromium } = require("playwright");
const fs = require("node:fs");

const PAGE_URL = process.env.PAGES_URL || "https://m1358613m-lgtm.github.io/ShakilWhaleHunter/";
const OUTPUT = process.env.OUTPUT_FILE || "scheduled-status.json";
const SCAN_SYMBOLS = Math.max(5, Math.min(100, Number(process.env.SCAN_SYMBOLS) || 100));
const SCAN_UNIVERSE = process.env.SCAN_UNIVERSE || "volume100";

function nextScheduledSlot(date = new Date()) {
  const d = new Date(date);
  d.setUTCSeconds(0, 0);
  const nextMinute = (Math.floor(d.getUTCMinutes() / 5) + 1) * 5;
  if (nextMinute < 60) {
    d.setUTCMinutes(nextMinute);
  } else {
    d.setUTCHours(d.getUTCHours() + 1);
    d.setUTCMinutes(0);
  }
  return d.toISOString();
}

(async () => {
  const startedAt = new Date();
  const eventName = process.env.GITHUB_EVENT_NAME || "unknown";
  const triggerSource = process.env.SCAN_TRIGGER_SOURCE || "unspecified";
  const triggerType = triggerSource === "cloudflare_scheduler" ? "automatic" :
    triggerSource === "manual" ? "manual" :
    eventName === "schedule" ? "schedule" :
    eventName === "workflow_dispatch" ? "manual" :
    eventName === "push" ? "push" : "other";
  let browser;
  const report = {
    runStartedAt: startedAt.toISOString(),
    scannedAt: startedAt.toISOString(),
    nextScheduledAt: nextScheduledSlot(startedAt),
    triggerType,
    triggerSource,
    eventName,
    runId: process.env.GITHUB_RUN_ID || null,
    runNumber: process.env.GITHUB_RUN_NUMBER || null,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT || null,
    schedule: "*/5 * * * * (UTC)",
    requestedSymbols: SCAN_SYMBOLS,
    universeMode: SCAN_UNIVERSE,
    marketSelection: null,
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

    await page.locator("#maxSymbols").fill(String(SCAN_SYMBOLS));
    await page.locator("#minFamilies").selectOption("2");
    await page.locator("#scanInterval").fill("900");

    await page.evaluate(() => { window.__WH_BREAKOUT_456 = []; window.__WH_VOTE_AUDIT = []; });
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
      const ema20TouchAlerts = [...document.querySelectorAll("#ema20AlertRows tr")].map(tr => {
        const c = [...tr.querySelectorAll("td")].map(td => td.innerText.trim());
        if (c.length < 7 || !c[1] || c[1].includes("هنوز برخورد")) return null;
        return {
          recordedAt: c[0],
          symbol: c[1],
          direction: c[2],
          candlePrice: c[3],
          ema20: c[4],
          candleCloseTime: c[5],
          status: c[6]
        };
      }).filter(Boolean);
      const breakoutComparison = Array.isArray(window.__WH_BREAKOUT_456) ? window.__WH_BREAKOUT_456 : [];
      const voteAudit = Array.isArray(window.__WH_VOTE_AUDIT) ? window.__WH_VOTE_AUDIT : [];
      const errorText = text("scanErrors");
      const errors = errorText && !errorText.includes("خطای داده ثبت نشد")
        ? errorText.split("\n").filter(Boolean) : [];
      return {
        scanStatus: text("scanStatus"),
        marketSelection: window.__WH_MOVER_META || null,
        scanProgress: text("scanProgress"),
        requestedSymbols: Number(text("statSymbols")) || 100,
        successfulSymbols: rows.filter(r => r.length > 1 && !r.join(" ").includes("داده‌ای برای نمایش")).length,
        errorCount: Number(text("statErrors")) || errors.length,
        signalCount: Number(text("statSignals")) || 0,
        errorDetails: errors.slice(0, 20),
        nearCandidates: nearCandidates.slice(0, 100),
        breakoutComparisonCount: breakoutComparison.length,
        breakoutComparison: breakoutComparison.slice(0, 100),
        voteAuditCount: voteAudit.length,
        voteAudit: voteAudit.slice(0, 100),
        ema20TouchAlertCount: ema20TouchAlerts.length,
        ema20TouchAlerts: ema20TouchAlerts.slice(0, 100),
        rows: rows.slice(0, 100).map(r => r.slice(0, 13))
      };
    });

    Object.assign(report, data);
    const variants = ["four", "five", "six"];
    report.breakoutABCSummary = Object.fromEntries(variants.map(key => {
      const records = (data.breakoutComparison || []).filter(row => row && row[key]);
      const count = predicate => records.filter(row => predicate(row[key])).length;
      const reasons = {};
      for (const row of records) {
        const reason = String(row[key].reason || "بدون دلیل ثبت‌شده");
        reasons[reason] = (reasons[reason] || 0) + 1;
      }
      return [key, {
        evaluated: records.length,
        breakout: count(v => v.breakout === true),
        bodyPass: count(v => v.bodyPass === true),
        accepted: count(v => v.status === "LONG" || v.status === "SHORT"),
        rejectedOrWait: count(v => v.status !== "LONG" && v.status !== "SHORT"),
        reasons
      }];
    }));
    report.breakoutABCCheck = {
      comparisonRecords: (data.breakoutComparison || []).length,
      sameClosedCandleAcrossVariants: (data.breakoutComparison || []).every(row =>
        row?.four?.candleTime && row.four.candleTime === row.five?.candleTime &&
        row.four.candleTime === row.six?.candleTime
      ),
      allThreeVariantsPresent: (data.breakoutComparison || []).every(row =>
        !!row?.four && !!row?.five && !!row?.six
      )
    };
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
