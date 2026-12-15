#!/usr/bin/env node
"use strict";

// Read-only diagnostic: fetches MEXC Spot exchangeInfo through the existing Worker.
// It does not fetch futures tickers, candles, order books, or run any market scan.

const WORKER_URL = (process.env.WORKER_URL || "https://shakil.m1358613m.workers.dev").replace(/\/$/, "");
const UPSTREAM_URL = "https://api.mexc.com/api/v3/exchangeInfo";

function fail(message) {
  console.error("VALIDATION_FAILED: " + message);
  process.exitCode = 1;
}

(async () => {
  const proxyUrl = WORKER_URL + "/?url=" + encodeURIComponent(UPSTREAM_URL);
  const response = await fetch(proxyUrl, {
    method: "GET",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(25000)
  });

  const raw = await response.text();
  if (!response.ok) {
    throw new Error("Worker HTTP " + response.status + ": " + raw.slice(0, 500));
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new Error("Worker response was not valid JSON: " + raw.slice(0, 300));
  }

  const symbols = Array.isArray(payload?.symbols) ? payload.symbols : null;
  if (!symbols) {
    throw new Error("JSON response has no symbols[] array. Top-level keys: " +
      Object.keys(payload || {}).slice(0, 30).join(", "));
  }

  const statusPresent = symbols.filter(s => s && s.status !== undefined && s.status !== null).length;
  const quotePresent = symbols.filter(s => s && s.quoteAsset !== undefined && s.quoteAsset !== null).length;
  const basePresent = symbols.filter(s => s && s.baseAsset !== undefined && s.baseAsset !== null).length;
  const permissionArrayPresent = symbols.filter(s => s && Array.isArray(s.permissions)).length;
  const spotBooleanPresent = symbols.filter(s => s && typeof s.isSpotTradingAllowed === "boolean").length;

  // Mirror the proposed PR #27 predicate exactly; this is a schema/compatibility check,
  // not a market-universe scan.
  const eligible = symbols.filter(s => {
    const active = String(s?.status) === "1";
    const quote = String(s?.quoteAsset || "").toUpperCase() === "USDT";
    const spotPermission = Array.isArray(s?.permissions)
      ? s.permissions.includes("SPOT")
      : s?.isSpotTradingAllowed === true;
    return active && quote && spotPermission && Boolean(String(s?.baseAsset || "").trim());
  });

  const qualifiedBases = [...new Set(eligible.map(s => String(s.baseAsset).toUpperCase()))];
  const statusValues = [...new Set(symbols.map(s => String(s?.status ?? "(missing)")))].slice(0, 12);
  const permissionSamples = symbols.slice(0, 5).map(s => ({
    symbol: s?.symbol || null,
    status: s?.status ?? null,
    quoteAsset: s?.quoteAsset ?? null,
    baseAsset: s?.baseAsset ?? null,
    permissions: Array.isArray(s?.permissions) ? s.permissions : null,
    isSpotTradingAllowed: typeof s?.isSpotTradingAllowed === "boolean" ? s.isSpotTradingAllowed : null
  }));

  const report = {
    checkedAt: new Date().toISOString(),
    test: "MEXC Spot exchangeInfo schema only",
    workerHttpStatus: response.status,
    upstream: UPSTREAM_URL,
    symbolsCount: symbols.length,
    fields: {
      statusPresent: statusPresent,
      quoteAssetPresent: quotePresent,
      baseAssetPresent: basePresent,
      permissionsArrayPresent: permissionArrayPresent,
      isSpotTradingAllowedBooleanPresent: spotBooleanPresent
    },
    distinctStatusValues: statusValues,
    proposedPr27Predicate: {
      activeUsdtSpotMarkets: eligible.length,
      distinctQualifiedBaseAssets: qualifiedBases.length,
      sampleBaseAssets: qualifiedBases.slice(0, 12)
    },
    sampleRecords: permissionSamples
  };

  console.log(JSON.stringify(report, null, 2));

  if (!symbols.length) return fail("symbols[] is empty.");
  if (!statusPresent || !quotePresent || !basePresent) {
    return fail("One or more required fields (status, quoteAsset, baseAsset) are missing from all records.");
  }
  if (!permissionArrayPresent && !spotBooleanPresent) {
    return fail("Neither permissions[] nor isSpotTradingAllowed boolean exists in the response.");
  }
  if (!eligible.length || !qualifiedBases.length) {
    return fail("No records satisfy the exact Spot USDT predicate currently used by PR #27.");
  }

  console.log("VALIDATION_PASSED: live response shape supports the PR #27 Spot USDT predicate.");
})().catch(error => {
  fail(error?.stack || String(error));
});
