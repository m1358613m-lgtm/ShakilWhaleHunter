const { chromium } = require("playwright");
const fs = require("node:fs");

const PAGE_URL = process.env.PAGES_URL || "https://m1358613m-lgtm.github.io/ShakilWhaleHunter/";
const OUTPUT = process.env.OUTPUT_FILE || "scheduled-status.json";
const SCAN_SYMBOLS = Math.max(5, Math.min(100, Number(process.env.SCAN_SYMBOLS) || 100));
const SCAN_UNIVERSE = process.env.SCAN_UNIVERSE || "volume100";

function nextScheduledSlot(date = new Date()) {
  const d = new Date(date);
  d.setUTCSeconds(0, 0);
  const nextMinute = (Math.floor(d.getUTCMinutes() / 15) + 1) * 15;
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
  let browser, page;
  const browserDiagnostics = { pageErrors: [], consoleErrors: [], requestFailures: [] };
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
    schedule: "*/15 * * * * (UTC)",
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
    page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(30000);
    page.on("pageerror", error => browserDiagnostics.pageErrors.push(String(error?.stack || error).slice(0, 1000)));
    page.on("console", message => {
      if (message.type() === "error") browserDiagnostics.consoleErrors.push(message.text().slice(0, 500));
    });
    page.on("requestfailed", request => {
      browserDiagnostics.requestFailures.push({
        url: request.url().slice(0, 300),
        error: request.failure()?.errorText || "request failed"
      });
    });

    await page.goto(PAGE_URL, { waitUntil: "domcontentloaded", timeout: 90000 });
    await page.locator("#connection").waitFor({ state: "visible", timeout: 90000 });
    await page.locator('button[data-page="diagnostics"]').click();
    await page.locator("#testConnection").waitFor({ state: "visible", timeout: 30000 });
    await page.locator("#testConnection").click();
    await page.waitForFunction(() => {
      const button = document.querySelector("#testConnection");
      const summary = document.querySelector("#diagSummary")?.innerText || "";
      const pending = summary.includes("در انتظار بررسی") || summary.includes("در حال بررسی مسیرهای واقعی");
      return button && !button.disabled && summary.trim().length > 0 && !pending;
    }, undefined, { timeout: 90000 });

    report.connectionDiagnostic = await page.evaluate(() => ({
      connection: document.querySelector("#connection")?.innerText || "",
      summary: document.querySelector("#diagSummary")?.innerText || "",
      logTail: (document.querySelector("#log")?.innerText || "").slice(-4000)
    }));
    report.browserDiagnostics = browserDiagnostics;

    const connectionText = [report.connectionDiagnostic.connection, report.connectionDiagnostic.summary].join(" | ");
    if (/ناموفق|خطا|failed|timeout/i.test(connectionText)) {
      throw new Error("Pre-scan connection check failed: " + connectionText.slice(0, 1200));
    }

    // The connection test runs on the diagnostics page. Return to the dashboard
    // before interacting with scan controls, which are hidden on other pages.
    await page.locator('button[data-page="dashboard"]').click();
    await page.locator("#maxSymbols").waitFor({ state: "visible", timeout: 30000 });
    await page.locator("#minFamilies").waitFor({ state: "visible", timeout: 30000 });
    await page.locator("#scanInterval").waitFor({ state: "visible", timeout: 30000 });

    await page.locator("#maxSymbols").fill(String(SCAN_SYMBOLS));
    await page.locator("#minFamilies").selectOption("2");
    await page.locator("#scanInterval").fill("900");

    await page.locator("#scanBtn").click();
    await page.waitForFunction(() => {
      const t = document.querySelector("#scanStatus")?.innerText || "";
      return t.includes("پایان موفق") ||
        t.includes("پایان با خطا/داده ناقص") ||
        t.includes("خطا:");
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
        ? errorText.split("\n").filter(Boolean).filter(message => !message.includes("هنوز اسکن انجام نشده است")) : [];
      const terminalStatus = text("scanStatus");
      const scanCompleted = terminalStatus.includes("پایان موفق");
      const scanFinished = scanCompleted || terminalStatus.includes("پایان با خطا/داده ناقص");
      const staleDepthAges = errors.map(message => {
        const match = String(message).match(/snapshot برابر (-?\d+(?:\.\d+)?)ms/);
        return match ? Number(match[1]) : null;
      }).filter(Number.isFinite).sort((a, b) => a - b);
      const staleTradeAges = errors.map(message => {
        const match = String(message).match(/سن آخرین معامله برابر (-?\d+(?:\.\d+)?)ms/);
        return match ? Number(match[1]) : null;
      }).filter(Number.isFinite).sort((a, b) => a - b);
      const errorBreakdown = {};
      for (const message of errors) {
        const clean = String(message).replace(/^\d+\.\s*[^:]+:\s*/, "");
        const category = clean.startsWith("دفتر سفارش") ? "STALE_OR_INVALID_DEPTH" :
          clean.startsWith("آخرین معامله") ? "STALE_OR_INVALID_TICKER" :
          clean.startsWith("TIMEOUT") ? "TIMEOUT" :
          clean.startsWith("DATA") ? "DATA_QUALITY" : "OTHER";
        errorBreakdown[category] = (errorBreakdown[category] || 0) + 1;
      }
      const rawResults = typeof results !== "undefined" && Array.isArray(results) ? results : [];
      const quoteAudit = rawResults
        .filter(x => x && (x.status === "LONG" || x.status === "SHORT" ||
          (Number(x.familyCount) >= 2 && Number(x.strength) >= 60)))
        .sort((a, b) => {
          const rank = x => x.status === "LONG" || x.status === "SHORT" ? 3 : 2;
          return rank(b) - rank(a) || Number(b.strength || 0) - Number(a.strength || 0);
        })
        .slice(0, 25)
        .map(x => ({
          symbol: x.symbol,
          status: x.status,
          consensusDirection: x.consensusDirection,
          price: x.price,
          signalPrice: x.signalPrice,
          levels: x.levels,
          rewardRisk: x.rewardRisk,
          familyCount: x.familyCount,
          activeFamilyCount: x.activeFamilyCount,
          strength: x.strength,
          reason: x.reason,
          families: x.families,
          votes: x.votes,
          confirm: x.confirm ? {
            ok: x.confirm.ok, reason: x.confirm.reason, trigger: x.confirm.trigger,
            breakout: x.confirm.breakout, bodyPass: x.confirm.bodyPass, ratio: x.confirm.ratio,
            atr: x.confirm.atr, limitEntry: x.confirm.limitEntry, limitGapPct: x.confirm.limitGapPct,
            limitDistanceATR: x.confirm.limitDistanceATR, limitSideValid: x.confirm.limitSideValid,
            limitReachable: x.confirm.limitReachable, entryZone: x.confirm.entryZone,
            diagnosticSummary: x.confirm.diagnosticSummary, diagnosticReasons: x.confirm.diagnosticReasons,
            shadowPriorCandleCount: x.confirm.shadowPriorCandleCount,
            shadowBreakout6: x.confirm.shadowBreakout6,
            shadowRequiredBodyATR: x.confirm.shadowRequiredBodyATR,
            shadowBodyPass20: x.confirm.shadowBodyPass20,
            shadowLimitEntry6: x.confirm.shadowLimitEntry6,
            shadowLimitGapPct6: x.confirm.shadowLimitGapPct6,
            shadowLimitDistanceATR6: x.confirm.shadowLimitDistanceATR6,
            shadow6BarWouldPass: x.confirm.shadow6BarWouldPass
          } : null,
          quoteSnapshot: x.quoteSnapshot || null,
          dataCheckedAt: x.dataCheckedAt || null
        }));
      const shadowCandidates = rawResults
        .filter(x => x?.confirm?.shadowBreakout6 && x?.confirm?.shadowBodyPass20)
        .slice(0, 20)
        .map(x => ({
          symbol: x.symbol, status: x.status, direction: x.consensusDirection,
          familyCount: x.familyCount, strength: x.strength,
          trendAligned: x.confirm?.trendAligned, minStrength: x.confirm?.minStrength,
          scalpDirection: x.confirm?.scalpDirection,
          limitSideValid: x.confirm?.shadowLimitSideValid6,
          limitReachable: x.confirm?.shadowLimitReachable6,
          limitGapPct: x.confirm?.shadowLimitGapPct6,
          limitDistanceATR: x.confirm?.shadowLimitDistanceATR6,
          reason: x.confirm?.reason || x.reason,
          quoteAgeMs: x.quoteSnapshot?.ageAtReceiptMs
        }));
      const shadow6BarBreakoutCount = rawResults.filter(x => x?.confirm?.shadowBreakout6 && x?.confirm?.shadowBodyPass20).length;
      const shadow6BarWouldPassCount = rawResults.filter(x => x?.confirm?.shadow6BarWouldPass).length;
      return {
        scanStatus: text("scanStatus"),
        shadow6BarBreakoutCount: scanFinished ? shadow6BarBreakoutCount : 0,
        shadow6BarWouldPassCount: scanFinished ? shadow6BarWouldPassCount : 0,
        shadowCandidates: scanFinished ? shadowCandidates : [],
        quoteAuditCount: scanFinished ? quoteAudit.length : 0,
        quoteAudit: scanFinished ? quoteAudit : [],
        marketSelection: window.__WH_MOVER_META || null,
        scanProgress: text("scanProgress"),
        requestedSymbols: Number(text("statSymbols")) || 100,
        successfulSymbols: scanFinished ? rows.filter(r => r.length > 1 && !r.join(" ").includes("داده‌ای برای نمایش")).length : 0,
        errorCount: scanFinished ? (Number(text("statErrors")) || errors.length) : Math.max(1, errors.length),
        signalCount: scanFinished ? (Number(text("statSignals")) || 0) : 0,
        errorDetails: errors.length ? errors.slice(0, 100) : (scanFinished ? [] : [text("scanProgress") || text("scanStatus") || "اسکن کامل نشد"]),
        errorBreakdown,
        staleDepthAgeStats: staleDepthAges.length ? {
          count: staleDepthAges.length,
          minMs: staleDepthAges[0],
          medianMs: staleDepthAges[Math.floor(staleDepthAges.length / 2)],
          maxMs: staleDepthAges[staleDepthAges.length - 1]
        } : null,
        staleTradeAgeStats: staleTradeAges.length ? {
          count: staleTradeAges.length,
          minMs: staleTradeAges[0],
          medianMs: staleTradeAges[Math.floor(staleTradeAges.length / 2)],
          maxMs: staleTradeAges[staleTradeAges.length - 1]
        } : null,
        nearCandidates: scanFinished ? nearCandidates.slice(0, 100) : [],
        rows: scanFinished ? rows.slice(0, 100).map(r => r.slice(0, 13)) : []
      };
    });

    Object.assign(report, data);
    report.scannedAt = new Date().toISOString();
    report.status = data.scanStatus.includes("پایان موفق") ? "success" : "error";
  } catch (error) {
    report.error = String(error?.stack || error);
    report.errorDetails = [String(error?.message || error)];
    report.browserDiagnostics = browserDiagnostics;
    report.requestedSymbols = SCAN_SYMBOLS;
    report.successfulSymbols = 0;
    report.errorCount = 1;
    report.signalCount = 0;
    report.nearCandidates = [];
    report.quoteAudit = [];
    report.quoteAuditCount = 0;
    report.shadowCandidates = [];
    report.shadow6BarBreakoutCount = 0;
    report.shadow6BarWouldPassCount = 0;
    report.rows = [];
    if (page) {
      report.connectionDiagnostic = await page.evaluate(() => ({
        connection: document.querySelector("#connection")?.innerText || "",
        summary: document.querySelector("#diagSummary")?.innerText || "",
        scanStatus: document.querySelector("#scanStatus")?.innerText || "",
        scanProgress: document.querySelector("#scanProgress")?.innerText || "",
        logTail: (document.querySelector("#log")?.innerText || "").slice(-5000)
      })).catch(e => ({ captureError: String(e) }));
      report.scanStatus = report.connectionDiagnostic.scanStatus || "اسکن اجرا نشد";
      report.scanProgress = report.connectionDiagnostic.scanProgress || report.errorDetails[0];
      report.errorDetails = [report.connectionDiagnostic.summary || report.connectionDiagnostic.connection || report.scanProgress || report.errorDetails[0]];
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    fs.writeFileSync(OUTPUT, JSON.stringify(report, null, 2) + "\n");
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
