"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const { runBreakoutRetestLab } = require("./breakout-retest-lab.cjs");
const { runFinalValidationLab } = require("./final-validation-lab.cjs");

const PORT = 4173;
const SYMBOLS = Math.max(5, Math.min(40, Number(process.env.SCAN_SYMBOLS) || 40));
const RUN_ID = process.env.GITHUB_RUN_ID || String(Date.now());
const REPORT_DIR = path.join(process.cwd(), "reports");
const REPORT_PATH = path.join(REPORT_DIR, "research-run-" + RUN_ID + ".json");
const PAGE_FILE = path.join(process.cwd(), "index.html");
const HORIZONS_MIN = [15, 30, 60];
const FEE_PER_SIDE_PCT = 0.06;

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function writeReport(report) {
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + "\n");
}
function numberFromText(value) {
  const m = String(value || "").replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
}
function pctMove(from, to) {
  if (!(Number(from) > 0) || !(Number(to) > 0)) return null;
  return (Number(to) / Number(from) - 1) * 100;
}
function bucketReasons(rows) {
  const stageCount = (stage, state) => rows.filter(row =>
    String(row.decisionStages || "").includes(stage + ": " + state)
  ).length;
  const counts = {
    stage1_consensus_approved: stageCount("۱ توافق خانواده‌ها", "تأیید"),
    stage1_consensus_rejected: rows.filter(row => /۱ توافق خانواده‌ها: رد/.test(row.decisionStages || "")).length,
    stage2_trigger_approved: stageCount("۲ آمادگی ماشه", "تأیید"),
    stage2_trigger_rejected: rows.filter(row => /۲ آمادگی ماشه: رد/.test(row.decisionStages || "")).length,
    stage2_not_evaluated: rows.filter(row => /۲ آمادگی ماشه: بررسی نشد/.test(row.decisionStages || "")).length,
    stage3_risk_approved: stageCount("۳ اعتبار ورود بازار و ریسک", "تأیید"),
    stage3_risk_rejected: rows.filter(row => /۳ اعتبار ورود بازار و ریسک: رد/.test(row.decisionStages || "")).length,
    stage3_not_evaluated: rows.filter(row => /۳ اعتبار ورود بازار و ریسک: بررسی نشد/.test(row.decisionStages || "")).length
  };
  const exact = {};
  for (const row of rows) {
    const reason = [row.reason, row.entryConfirmation, row.decisionStages].filter(Boolean).join(" | ").trim() || "علت ثبت نشده";
    exact[reason] = (exact[reason] || 0) + 1;
  }
  return {
    countingMethod: "Stage-based; downstream stages marked not_evaluated are not counted as rejections.",
    categoryCounts: counts,
    exactReasonCounts: Object.entries(exact)
      .sort((a, b) => b[1] - a[1])
      .map(([reason, count]) => ({ reason, count }))
  };
}

(async () => {
  if (!fs.existsSync(PAGE_FILE)) throw new Error("index.html در checkout شاخه تحقیقاتی پیدا نشد.");
  const server = http.createServer((req, res) => {
    const urlPath = new URL(req.url, "http://127.0.0.1").pathname;
    if (urlPath !== "/" && urlPath !== "/index.html") {
      res.writeHead(404); res.end("Not found"); return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    fs.createReadStream(PAGE_FILE).pipe(res);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PORT, "127.0.0.1", resolve);
  });

  let browser;
  const startedAt = new Date();
  const report = {
    schemaVersion: 1,
    experiment: "entry-body-0.20ATR_breakout-6-candles",
    sourceBranch: "research-entry-filters-020-6",
    sourceCommit: process.env.GITHUB_SHA || null,
    runId: RUN_ID,
    runNumber: process.env.GITHUB_RUN_NUMBER || null,
    startedAt: startedAt.toISOString(),
    finishedAt: null,
    scanSymbolsRequested: SYMBOLS,
    scanStatus: "not_started",
    status: "running",
    configuration: {
      entryMode: "MARKET",
      bodyThresholdATR: 0.20,
      breakoutPriorClosedCandles: 6,
      minIndependentFamilies: 2,
      minTrendStrength: 60,
      maxMarketGapATR: 0.50,
      feePerSidePct: FEE_PER_SIDE_PCT,
      horizonsMinutes: HORIZONS_MIN
    },
    summary: {},
    scanRows: [],
    nearCandidates: [],
    rejectionAnalysis: {},
    marketSnapshots: [],
    hypotheticalSignalPerformance: [],
    limitations: [
      "این آزمایش فقط تحلیل و ردیابی کاغذی است و سفارش واقعی ثبت نمی‌کند.",
      "ورود در این آزمایش با قیمت بازار ثبت می‌شود؛ هیچ سفارش واقعی اجرا نمی‌شود.",
      "بازده خالص فرضی فقط کارمزد رفت‌وبرگشت 0.12% را کم می‌کند؛ اسلیپیج و فاندینگ لحاظ نشده‌اند.",
      "ورود بازار فقط وقتی مجاز است که قیمت بیش از 0.50 ATR از بسته‌شدن کندل شکست فاصله نگرفته باشد و سطح شکست حفظ شده باشد.",
      "نمونه‌های 15/30/60 دقیقه‌ای قیمت لحظه‌ای تمام نمادهای انتخاب‌شده‌اند، نه اثبات ترتیب برخورد SL/TP درون کندل.",
      "فهرست Movers40 فقط وقتی معتبر است که universe=movers40 فعال باشد و metadata انتخاب 20 برنده/20 بازنده در گزارش ثبت شود."
    ],
    error: null
  };

  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
    page.setDefaultTimeout(45000);
    const browserDiagnostics = [];
    page.on("pageerror", error => browserDiagnostics.push({ type: "pageerror", message: String(error?.stack || error) }));
    page.on("console", message => {
      if (message.type() === "error") browserDiagnostics.push({ type: "console", message: message.text() });
    });
    page.on("requestfailed", request => browserDiagnostics.push({
      type: "requestfailed", url: request.url(), error: request.failure()?.errorText || "unknown"
    }));
    await page.goto("http://127.0.0.1:" + PORT + "/?universe=movers40", { waitUntil: "domcontentloaded", timeout: 30000 });

    // The UI's automatic connection test may not start if an earlier startup routine throws.
    // Wait briefly, then invoke the same public test function once as a controlled fallback.
    await page.waitForTimeout(12000);
    let readiness = await page.evaluate(() => ({
      connection: document.querySelector("#connection")?.innerText || "",
      testButtonExists: !!document.querySelector("#testConnection"),
      testButtonDisabled: !!document.querySelector("#testConnection")?.disabled,
      scanButtonExists: !!document.querySelector("#scanBtn"),
      testFunctionExists: typeof window.testConnection === "function",
      scanFunctionExists: typeof window.scanMarket === "function",
      readyState: document.readyState
    }));
    if (readiness.testFunctionExists && /در حال بررسی اتصال Worker/.test(readiness.connection)) {
      await page.evaluate(() => window.testConnection());
    }

    try {
      await page.waitForFunction(() => {
        const t = document.querySelector("#connection")?.innerText || "";
        return /متصل|برقرار|خطا/.test(t) && !/در حال آزمایش/.test(t);
      }, undefined, { timeout: 35000 });
    } catch (error) {
      const diagnosticState = await page.evaluate(() => ({
        connection: document.querySelector("#connection")?.innerText || "",
        scanStatus: document.querySelector("#scanStatus")?.innerText || "",
        testButtonDisabled: !!document.querySelector("#testConnection")?.disabled,
        scanButtonDisabled: !!document.querySelector("#scanBtn")?.disabled,
        testFunctionExists: typeof window.testConnection === "function",
        scanFunctionExists: typeof window.scanMarket === "function",
        readyState: document.readyState,
        pageText: (document.body?.innerText || "").slice(0, 2500)
      })).catch(e => ({ evaluationError: String(e) }));
      report.browserDiagnostics = browserDiagnostics;
      report.readinessDiagnostics = { initial: readiness, final: diagnosticState };
      throw new Error("برنامه در مرحله آماده‌سازی اتصال متوقف شد: " +
        JSON.stringify({ readiness: diagnosticState, browserDiagnostics }).slice(0, 12000) +
        " | Original: " + String(error?.message || error));
    }
    await page.waitForFunction(() => {
      const b = document.querySelector("#testConnection");
      return b && !b.disabled;
    }, undefined, { timeout: 45000 });
    report.browserDiagnostics = browserDiagnostics;
    report.readinessDiagnostics = { initial: readiness, final: await page.evaluate(() => ({
      connection: document.querySelector("#connection")?.innerText || "",
      testButtonDisabled: !!document.querySelector("#testConnection")?.disabled,
      scanButtonDisabled: !!document.querySelector("#scanBtn")?.disabled,
      readyState: document.readyState
    })) };

    await page.locator("#maxSymbols").fill(String(SYMBOLS));
    await page.locator("#minFamilies").selectOption("2");
    await page.locator("#minStrength").fill("60");
    await page.locator("#scanInterval").fill("900");
    await page.locator("#scanBtn").click();

    await page.waitForFunction(() => {
      const t = document.querySelector("#scanStatus")?.innerText || "";
      return t.includes("پایان موفق") || t.includes("خطا:");
    }, undefined, { timeout: 12 * 60 * 1000 });

    // Never scrape stale rows left in the UI when getMarket() fails before scan initialization.
    const terminalScanStatus = await page.locator("#scanStatus").innerText().catch(() => "");
    if (terminalScanStatus.includes("خطا:")) {
      const failedState = await page.evaluate(() => ({
        scanStatus: document.querySelector("#scanStatus")?.innerText || "",
        scanProgress: document.querySelector("#scanProgress")?.innerText || "",
        scanErrors: document.querySelector("#scanErrors")?.innerText || "",
        connection: document.querySelector("#connection")?.innerText || "",
        marketDiagnostics: window.__WH_MARKET_DIAGNOSTICS || null,
        universeMeta: window.__WH_MOVER_META || null
      }));
      report.scanStatus = failedState.scanStatus;
      report.status = "scan_error";
      report.summary = {
        requested: SYMBOLS, analyzed: 0, dataErrors: 1,
        confirmedSignals: 0, waitingOrRejected: 0, nearCandidates: 0,
        signalRatePct: 0
      };
      report.scanRows = [];
      report.nearCandidates = [];
      report.rejectionRows = [];
      report.signalRows = [];
      report.marketSnapshots = [];
      report.hypotheticalSignalPerformance = [];
      report.errorDetails = [failedState.scanErrors, failedState.marketDiagnostics].filter(Boolean);
      report.marketDiagnostics = failedState.marketDiagnostics;
      report.universeMeta = failedState.universeMeta;
      report.failureDiagnostics = failedState;
      report.scanCompletedAt = new Date().toISOString();
      writeReport(report);
      throw new Error("اسکن پیش از شروع تحلیل متوقف شد؛ ردیف‌های قدیمی UI عمداً نادیده گرفته شدند. " +
        JSON.stringify(failedState).slice(0, 10000));
    }

    const scanData = await page.evaluate(() => {
      const evidence = Array.isArray(window.__WH_LAST_SCAN_RESULTS) ? window.__WH_LAST_SCAN_RESULTS : [];
      const txt = id => document.getElementById(id)?.innerText?.trim() || "";
      const cells = selector => [...document.querySelectorAll(selector)].map(tr =>
        [...tr.querySelectorAll("td")].map(td => td.innerText.trim())
      ).filter(row => row.length);

      const scanRows = cells("#results tr").map(c => ({
        symbol: c[0] || "",
        status: c[1] || "",
        familyAgreement: c[2] || "",
        familyVotes: c[3] || "",
        marketPriceText: c[4] || "",
        entryPriceText: c[4] || "",
        stopText: c[5] || "",
        tp1Text: c[6] || "",
        tp2Text: c[7] || "",
        tp3Text: c[8] || "",
        trendStrength: c[9] || "",
        reason: c[10] || "",
        entryConfirmation: c[11] || "",
        decisionStages: c[12] || ""
      })).filter(r => r.symbol && !r.symbol.includes("داده‌ای برای نمایش"));

      const nearCandidates = cells("#nearSignalRows tr").map(c => ({
        symbol: c[0] || "",
        direction: c[1] || "",
        agreement: c[2] || "",
        proximityScore: c[3] || "",
        trendStrength: c[4] || "",
        trendVote: c[5] || "",
        scalpVote: c[6] || "",
        stage: c[7] || "",
        blockers: c[8] || ""
      })).filter(r => r.symbol && !r.symbol.includes("در این اسکن"));

      const errText = txt("scanErrors");
      const errorDetails = errText && !errText.includes("خطای داده ثبت نشد")
        ? errText.split("\n").filter(Boolean) : [];

      const number = value => {
        const m = String(value || "").replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
        return m ? Number(m[0]) : null;
      };
      for (const row of scanRows) {
        row.marketPrice = number(row.marketPriceText);
        row.entryPrice = number(row.entryPriceText);
        row.stop = number(row.stopText);
        row.tp1 = number(row.tp1Text);
        row.tp2 = number(row.tp2Text);
        row.tp3 = number(row.tp3Text);
        row.confirmedDirection = ["LONG", "SHORT"].includes(row.status) ? row.status : null;
      }
      const evidenceBySymbol=new Map(evidence.map(x=>[x.symbol,x]));
      for(const row of scanRows){
        const quote=evidenceBySymbol.get(row.symbol);
        row.quoteSnapshot=quote?.quoteSnapshot||null;
        if(Number(quote?.price)>0){
          row.marketPrice=Number(quote.price);
          row.entryPrice=Number(quote.price);
        }
      }
      const quoteRows=scanRows.map(row=>row.quoteSnapshot).filter(Boolean);
      const bookAges=quoteRows.map(q=>Number(q.ageAtReceiptMs)).filter(Number.isFinite);
      const tradeAges=quoteRows.map(q=>Number(q.lastTradeAgeAtReceiptMs)).filter(Number.isFinite);
      const quoteAudit={
        source:"MEXC_FUTURES_TICKER_PLUS_TIMESTAMPED_ORDER_BOOK",
        freshnessBasis:"orderBookTimestamp (MEXC system timestamp); ticker.timestamp is last trade time only",
        maxAllowedBookAgeMs:1000,
        totalAnalyzedRows:scanRows.length,
        freshOrderBookRows:quoteRows.length,
        missingOrderBookRows:scanRows.length-quoteRows.length,
        oldestOrderBookAgeMs:bookAges.length?Math.max(...bookAges):null,
        newestOrderBookAgeMs:bookAges.length?Math.min(...bookAges):null,
        oldestLastTradeAgeMs:tradeAges.length?Math.max(...tradeAges):null,
        newestLastTradeAgeMs:tradeAges.length?Math.min(...tradeAges):null,
        tickerDepthBidMatches:quoteRows.filter(q=>q.tickerVsDepthBidMatch===true).length,
        tickerDepthAskMatches:quoteRows.filter(q=>q.tickerVsDepthAskMatch===true).length,
        exchangeClock:window.__WH_QUOTE_CLOCK||null
      };
      const signals = scanRows.filter(r => r.confirmedDirection);
      const rejected = scanRows.filter(r => !r.confirmedDirection);
      return {
        connectionStatus: txt("connection"),
        scanStatus: txt("scanStatus"),
        scanProgress: txt("scanProgress"),
        requestedSymbols: Number(document.getElementById("maxSymbols")?.value) || SYMBOLS,
        successfulSymbols: scanRows.length,
        signalCount: signals.length,
        waitCount: rejected.length,
        errorCount: Number(txt("statErrors")) || errorDetails.length,
        errorDetails: errorDetails.slice(0, 40),
        scanRows,
        quoteAudit,
        nearCandidates,
        rejectionRows: rejected,
        signalRows: signals,
        universeMeta: window.__WH_MOVER_META || null,
        signalEvidence: evidence
      };
    });

    Object.assign(report, scanData);
    report.scanStatus = scanData.scanStatus;
    report.status = scanData.scanStatus.includes("پایان موفق") ? "scan_success_tracking" : "scan_error";
    report.rejectionAnalysis = bucketReasons(scanData.scanRows);
    report.signalEvidence = scanData.signalEvidence || [];
    report.breakoutRetestLab = runBreakoutRetestLab(scanData.signalEvidence || []);
    report.signalEvidenceCapturedAt = new Date().toISOString();
    report.summary = {
      requested: scanData.requestedSymbols,
      analyzed: scanData.successfulSymbols,
      dataErrors: scanData.errorCount,
      confirmedSignals: scanData.signalCount,
      waitingOrRejected: scanData.waitCount,
      nearCandidates: scanData.nearCandidates.length,
      signalRatePct: scanData.successfulSymbols
        ? Number((scanData.signalCount / scanData.successfulSymbols * 100).toFixed(2)) : 0
    };
    report.scanCompletedAt = new Date().toISOString();
    const trackingStartedAt = new Date();
    report.trackingStartedAt = trackingStartedAt.toISOString();
    writeReport(report);

    // Track the full selected universe, not only signals/candidates.
    // This lets us measure whether rejected setups later moved in their proposed direction.
    const tracked = new Map();
    for (const r of scanData.scanRows) {
      if (r.symbol && !tracked.has(r.symbol)) tracked.set(r.symbol, r);
    }
    const symbols = [...tracked.keys()].slice(0, SYMBOLS);

    for (const horizon of HORIZONS_MIN) {
      const target = trackingStartedAt.getTime() + horizon * 60 * 1000;
      const waitMs = target - Date.now();
      if (waitMs > 0) await sleep(waitMs);

      let prices = {};
      let priceError = null;
      let forwardCandles5m = {};
      let candleError = null;
      try {
        const captured = await page.evaluate(async ({ symbolsToRead, fromTime }) => {
          const raw = await api(API_BASE + "/ticker");
          const list = parseArray(raw);
          const map = {};
          for (const s of symbolsToRead) {
            const t = list.find(x => (x.symbol || x.contractCode) === s);
            const p = Number(t?.lastPrice ?? t?.last ?? t?.price);
            map[s] = Number.isFinite(p) && p > 0 ? p : null;
          }
          const candles = {};
          const evidenceRows = (window.__WH_LAST_SCAN_RESULTS || []).filter(x =>
            x.symbol && Object.values(x.votes || {}).some(v => ["LONG","SHORT"].includes(v?.direction))
          );
          for (const item of evidenceRows) {
            const s = item.symbol;
            const url = API_BASE + "/kline/" + encodeURIComponent(s) +
              "?interval=Min5&start=" + Math.floor(fromTime / 1000) +
              "&end=" + Math.floor(Date.now() / 1000);
            try {
              const k = closedCandles(normalizeKlines(await api(url)), "Min5");
              candles[s] = k.map(c => ({
                time:c.time,open:c.open,high:c.high,low:c.low,close:c.close,volume:c.vol
              }));
            } catch (e) {
              candles[s] = { error:String(e?.message || e) };
            }
          }
          return { prices:map, candles };
        }, { symbolsToRead:symbols, fromTime:trackingStartedAt.getTime() });
        prices = captured.prices || {};
        forwardCandles5m = captured.candles || {};
      } catch (e) {
        priceError = String(e?.message || e);
        candleError = priceError;
      }

      const sample = {
        horizonMinutes: horizon,
        sampledAt: new Date().toISOString(),
        prices,
        priceError,
        forwardCandles5m,
        candleError,
        marketMoves: [],
        hypotheticalSignalPerformance: [],
        engineVotePerformance: []
      };

      const marketBySymbol = new Map(scanData.scanRows.map(row => [row.symbol, row.marketPrice]));
      for (const r of scanData.scanRows) {
        const current = prices[r.symbol];
        const baseline = marketBySymbol.get(r.symbol) ?? null;
        const votes = String(r.familyVotes || "");
        const longVotes = (votes.match(/:LONG/g) || []).length;
        const shortVotes = (votes.match(/:SHORT/g) || []).length;
        const direction = r.confirmedDirection ||
          (longVotes > shortVotes ? "LONG" : shortVotes > longVotes ? "SHORT" : "WAIT");
        const move = pctMove(baseline, current);
        sample.marketMoves.push({
          symbol: r.symbol,
          status: r.status,
          direction,
          baselinePrice: baseline,
          currentPrice: current ?? null,
          priceMovePct: move,
          directionalMovePct: move === null || direction === "WAIT"
            ? null : Number((direction === "LONG" ? move : -move).toFixed(4))
        });
      }
      const evidenceBySymbol = new Map((scanData.signalEvidence || []).map(x => [x.symbol, x]));
      for (const r of scanData.scanRows) {
        const evidence = evidenceBySymbol.get(r.symbol);
        const current = prices[r.symbol];
        const path = Array.isArray(forwardCandles5m[r.symbol]) ? forwardCandles5m[r.symbol] : [];
        const base = Number(r.marketPrice);
        if (!evidence || !(base > 0)) continue;
        for (const [engine, vote] of Object.entries(evidence.votes || {})) {
          if (!vote || !["LONG","SHORT"].includes(vote.direction)) continue;
          const long = vote.direction === "LONG";
          const gross = current && current > 0
            ? ((long ? 1 : -1) * (current / base - 1) * 100) : null;
          const validPath = path.filter(c =>
            Number.isFinite(Number(c.high)) && Number.isFinite(Number(c.low)) &&
            Number(c.high) > 0 && Number(c.low) > 0
          ).sort((a,b) => Number(a.time) - Number(b.time));
          const expectedBars = Math.max(1, Math.floor(sample.horizonMinutes / 5) - 1);
          const candleTimes = validPath.map(c => {
            const t = Number(c.time);
            return t > 1e12 ? t : t * 1000;
          });
          const hasLargeGap = candleTimes.some((t,i) =>
            i > 0 && (t - candleTimes[i-1]) > 7.5 * 60 * 1000
          );
          const pathComplete = validPath.length >= expectedBars && !hasLargeGap && !candleError;
          // MFE/MAE are withheld unless the forward 5m path has minimum coverage.
          const mfe = pathComplete ? Math.max(0, ...validPath.map(c =>
            long
              ? (Number(c.high) / base - 1) * 100
              : ((base - Number(c.low)) / base) * 100
          )) : null;
          const mae = pathComplete ? Math.max(0, ...validPath.map(c =>
            long ? (1 - Number(c.low) / base) * 100 : (Number(c.high) / base - 1) * 100
          )) : null;
          sample.engineVotePerformance.push({
            symbol:r.symbol,engine,direction:vote.direction,
            baselinePrice:base,currentPrice:current ?? null,
            grossReturnPct:gross === null ? null : Number(gross.toFixed(4)),
            netReturnPctAfterFees:gross === null ? null : Number((gross - 2 * FEE_PER_SIDE_PCT).toFixed(4)),
            mfePct:mfe === null ? null : Number(mfe.toFixed(4)),
            maePct:mae === null ? null : Number(mae.toFixed(4)),
            closed5mCandles:validPath.length,
            expected5mCandles:expectedBars,
            candlePathComplete:pathComplete,
            measurement:"DIRECTIONAL_VOTE_FORWARD_MARK_TO_MARK; NOT A TRADE OR SL_TP SIMULATION"
          });
        }
      }
      for (const r of scanData.signalRows) {
        const current = prices[r.symbol];
        const entry = r.entryPrice;
        const gross = entry && current
          ? ((r.confirmedDirection === "LONG" ? 1 : -1) * (current / entry - 1) * 100)
          : null;
        const path = Array.isArray(forwardCandles5m[r.symbol]) ? forwardCandles5m[r.symbol] : [];
        const sl = r.stop, tp1 = r.tp1, tp2 = r.tp2, tp3 = r.tp3;
        let firstTouch = null;
        for (const candle of path) {
          const stopHit = r.confirmedDirection === "LONG" ? candle.low <= sl : candle.high >= sl;
          const tp1Hit = r.confirmedDirection === "LONG" ? candle.high >= tp1 : candle.low <= tp1;
          if (stopHit && tp1Hit) {
            firstTouch = { outcome:"AMBIGUOUS_SAME_5M_CANDLE", candleTime:candle.time, conservativeAssumption:"STOP_FIRST" };
            break;
          }
          if (stopHit) { firstTouch = { outcome:"STOP_LOSS", candleTime:candle.time }; break; }
          if (tp1Hit) { firstTouch = { outcome:"TP1", candleTime:candle.time }; break; }
        }
        sample.hypotheticalSignalPerformance.push({
          symbol: r.symbol,
          direction: r.confirmedDirection,
          proposedEntry: entry,
          stop:sl,tp1,tp2,tp3,
          currentPrice: current ?? null,
          grossReturnPct: gross === null ? null : Number(gross.toFixed(4)),
          netReturnPctAfterFees: gross === null ? null : Number((gross - 2 * FEE_PER_SIDE_PCT).toFixed(4)),
          forwardClosed5mCandleCount:path.length,
          firstTouch,
          fillStatus: "UNVERIFIED_NOT_AN_EXECUTED_ORDER",
          executionModel:"MARKET_ENTRY_ASSUMED; 5M OHLC; SAME_CANDLE_SL_TP_IS_AMBIGUOUS_AND_COUNTED_STOP_FIRST"
        });
      }
      report.marketSnapshots.push(sample);
      report.hypotheticalSignalPerformance = sample.hypotheticalSignalPerformance;
      report.status = report.scanStatus.includes("پایان موفق") ? "scan_success_tracking" : "scan_error";
      writeReport(report);
    }

    const engineBuckets = new Map();
    for (const sample of report.marketSnapshots) {
      for (const item of sample.engineVotePerformance || []) {
        const key = item.engine + "|" + sample.horizonMinutes;
        if (!engineBuckets.has(key)) engineBuckets.set(key, {
          engine:item.engine,horizonMinutes:sample.horizonMinutes,
          observations:0,positive:0,negative:0,flat:0,
          netReturns:[],grossReturns:[],mfe:[],mae:[],missing:0
        });
        const b = engineBuckets.get(key);
        if (item.netReturnPctAfterFees === null) { b.missing++; continue; }
        b.observations++;
        if (item.netReturnPctAfterFees > 0) b.positive++;
        else if (item.netReturnPctAfterFees < 0) b.negative++;
        else b.flat++;
        b.netReturns.push(item.netReturnPctAfterFees);
        b.grossReturns.push(item.grossReturnPct);
        if (item.mfePct !== null) b.mfe.push(item.mfePct);
        if (item.maePct !== null) b.mae.push(item.maePct);
      }
    }
    report.finalValidationLab = runFinalValidationLab(scanData.signalEvidence || [], report.marketSnapshots || []);
    report.engineScorecard = [...engineBuckets.values()].map(b => ({
      engine:b.engine,horizonMinutes:b.horizonMinutes,
      observations:b.observations,positive:b.positive,negative:b.negative,
      flat:b.flat,missing:b.missing,
      directionalHitRatePct:b.observations ? Number((b.positive / b.observations * 100).toFixed(2)) : null,
      avgGrossReturnPct:b.grossReturns.length ? Number((b.grossReturns.reduce((a,x)=>a+x,0)/b.grossReturns.length).toFixed(4)) : null,
      avgNetReturnPctAfterFees:b.netReturns.length ? Number((b.netReturns.reduce((a,x)=>a+x,0)/b.netReturns.length).toFixed(4)) : null,
      avgMfePct:b.mfe.length ? Number((b.mfe.reduce((a,x)=>a+x,0)/b.mfe.length).toFixed(4)) : null,
      avgMaePct:b.mae.length ? Number((b.mae.reduce((a,x)=>a+x,0)/b.mae.length).toFixed(4)) : null,
      methodology:"Each engine's directional vote measured independently from scan-time market price to horizon price; 0.12% round-trip fee deducted; not a filled trade."
    })).sort((a,b) => a.engine.localeCompare(b.engine) || a.horizonMinutes-b.horizonMinutes);
    report.status = report.scanStatus.includes("پایان موفق") ? "completed" : "scan_error";
  } catch (error) {
    report.error = String(error?.stack || error);
    report.status = "error";
  } finally {
    report.finishedAt = new Date().toISOString();
    writeReport(report);
    if (browser) await browser.close().catch(() => {});
    await new Promise(resolve => server.close(resolve));
  }

  console.log("Research report written: " + REPORT_PATH);
  console.log(JSON.stringify(report.summary || {}, null, 2));
  if (report.error) {
    console.error(report.error);
    process.exitCode = 1;
  }
})();