/**
 * SHAKIL WHALE HUNTER — scheduler + Telegram alerts
 * Deploy only to the separate "shakil-scheduler" Worker.
 * Keep the market-data Worker named "shakil" untouched.
 */
const API_VERSION = "2022-11-28";
const REPORT_URL = "https://m1358613m-lgtm.github.io/ShakilWhaleHunter/scheduled-status.json";
const MAX_REPORT_AGE_MS = 15 * 60 * 1000;
const ALERT_COOLDOWN_SECONDS = 6 * 60 * 60;
const MAX_ENTRY_DEVIATION_PCT = 0.30;

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runScheduledCycle(env));
  },

  async fetch(request, env) {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405 });
    }
    const ready = Boolean(env.GH_TOKEN && env.GH_OWNER && env.GH_REPO && env.GH_WORKFLOW && env.GH_REF);
    return Response.json({
      service: "SHAKIL WHALE HUNTER Scheduler",
      ready,
      schedule: "*/5 * * * *",
      telegramReady: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
      alertStorageReady: Boolean(env.ALERT_STATE),
      note: "Health check only. Cron runs scans and processes qualified alerts."
    }, { status: ready ? 200 : 503 });
  }
};

async function runScheduledCycle(env) {
  console.log("Scheduler cycle started; processing the latest published report before dispatching the next scan.");
  try {
    await processLatestReport(env);
  } catch (error) {
    console.error("Telegram/report processing failed:", error && error.stack ? error.stack : error);
  }
  await dispatchScan(env);
}

async function processLatestReport(env) {
  if (!env.ALERT_STATE || !env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    console.error("Telegram processing skipped: required Telegram settings or ALERT_STATE binding are missing.");
    return;
  }

  console.log("Telegram report processing started.");
  const setupKey = "telegram_setup_test_v2";
  if (await env.ALERT_STATE.get(setupKey) !== "sent") {
    console.log("Telegram setup test is not marked as sent; sending the one-time setup message.");
    await sendTelegram(env, "✅ اتصال تلگرام SHAKIL WHALE HUNTER برقرار شد. از این پس فقط سیگنال‌های تأییدشده ارسال می‌شوند. این ربات هیچ سفارشی اجرا نمی‌کند.");
    await env.ALERT_STATE.put(setupKey, "sent");
  } else {
    console.log("Telegram setup test was already sent; skipping the one-time message.");
  }

  const response = await fetch(REPORT_URL + "?v=" + Date.now(), {
    headers: { "Accept": "application/json", "Cache-Control": "no-cache" }
  });
  if (!response.ok) throw new Error("Report HTTP " + response.status);
  const report = await response.json();

  console.log("Latest report received: " + JSON.stringify({
    runId: report.runId || null,
    runNumber: report.runNumber || null,
    triggerType: report.triggerType || null,
    scannedAt: report.scannedAt || null,
    status: report.status || null,
    rowCount: Array.isArray(report.rows) ? report.rows.length : 0,
    nearCandidateCount: Array.isArray(report.nearCandidates) ? report.nearCandidates.length : 0
  }));

  if (report.status !== "success" || !report.scannedAt || !Array.isArray(report.rows)) {
    console.log("Report ignored: status, scannedAt, or rows are missing/invalid.");
    return;
  }
  const scannedAt = Date.parse(report.scannedAt);
  const reportAgeMs = Date.now() - scannedAt;
  if (!Number.isFinite(scannedAt) || reportAgeMs > MAX_REPORT_AGE_MS || scannedAt > Date.now() + 60000) {
    console.log("Ignoring stale/invalid report. AgeMs=" + reportAgeMs);
    return;
  }

  const reportKey = "processed_report:" + String(report.runId || report.scannedAt);
  if (await env.ALERT_STATE.get(reportKey)) {
    console.log("Report already processed; no duplicate alert check. runId=" + String(report.runId || "unknown"));
    return;
  }

  const stats = { rows: report.rows.length, directionalRows: 0, qualified: 0, sent: 0, deduped: 0, rejected: {} };
  for (const row of report.rows) {
    const direction = Array.isArray(row) ? String(row[1] || "").trim().toUpperCase() : "";
    if (direction === "LONG" || direction === "SHORT") stats.directionalRows++;

    const signal = validateSignalRow(row);
    if (!signal) {
      const reason = getSignalRejectionReason(row);
      stats.rejected[reason] = (stats.rejected[reason] || 0) + 1;
      continue;
    }
    stats.qualified++;

    const dedupeKey = "signal:" + signal.symbol + ":" + signal.direction;
    const previousRaw = await env.ALERT_STATE.get(dedupeKey);
    if (previousRaw) {
      try {
        const previous = JSON.parse(previousRaw);
        const sameEntry = previous.entry > 0 &&
          Math.abs(signal.entry - previous.entry) / previous.entry * 100 <= MAX_ENTRY_DEVIATION_PCT;
        const recent = Date.now() - previous.sentAt < ALERT_COOLDOWN_SECONDS * 1000;
        if (sameEntry && recent) {
          stats.deduped++;
          continue;
        }
      } catch (error) {
        console.log("Ignoring unreadable dedupe state for " + signal.symbol + ".");
      }
    }

    await sendTelegram(env, formatSignalMessage(signal, report.scannedAt));
    stats.sent++;
    await env.ALERT_STATE.put(dedupeKey, JSON.stringify({
      entry: signal.entry,
      sentAt: Date.now()
    }), { expirationTtl: ALERT_COOLDOWN_SECONDS });
  }

  await env.ALERT_STATE.put(reportKey, "done", { expirationTtl: 24 * 60 * 60 });
  console.log("Telegram report processing complete: " + JSON.stringify(stats));
  if (Array.isArray(report.nearCandidates) && report.nearCandidates.length) {
    console.log("Near candidates are informational only and are not sent as alerts: " +
      report.nearCandidates.map(function(item) {
        return String(item.symbol || "?") + " " + String(item.direction || "?") +
          " agreement=" + String(item.agreement || "?") + " stage=" + String(item.stage || "?");
      }).join(" | "));
  }
}

function getSignalRejectionReason(row) {
  if (!Array.isArray(row) || row.length < 13) return "malformed_row";
  const symbol = String(row[0] || "").trim() || "unknown";
  const direction = String(row[1] || "").trim().toUpperCase();
  if (direction !== "LONG" && direction !== "SHORT") {
    const reason = String(row[11] || "").toUpperCase();
    if (reason.includes("CONFLICT")) return "not_final_CONFLICT:" + symbol;
    if (reason.includes("NO SETUP")) return "not_final_NO_SETUP:" + symbol;
    if (reason.includes("DATA")) return "not_final_DATA:" + symbol;
    return "not_final_" + (direction || "EMPTY") + ":" + symbol;
  }

  const agreement = String(row[2] || "");
  const familyMatch = agreement.match(/(\d+)\s*خانواده/);
  const familyCount = familyMatch ? Number(familyMatch[1]) : 0;
  if (familyCount < 2) return "family_agreement_below_2:" + symbol;
  if (!agreement.includes("فعال: 3/3")) return "not_all_families_active:" + symbol;

  const familyText = String(row[3] || "").toUpperCase();
  const names = ["VOLUME", "STRUCTURE", "TREND"];
  const familyDirections = names.map(function(name) {
    const match = familyText.match(new RegExp(name + "\\s*:\\s*(LONG|SHORT|WAIT|CONFLICT)"));
    return match ? match[1] : "MISSING";
  });
  if (familyDirections.indexOf("MISSING") !== -1) return "missing_family_vote:" + symbol;
  if (familyDirections.indexOf("CONFLICT") !== -1) return "family_conflict:" + symbol;
  const opposite = direction === "LONG" ? "SHORT" : "LONG";
  if (familyDirections.indexOf(opposite) !== -1) return "opposing_family_vote:" + symbol;
  if (familyDirections.filter(function(value) { return value === direction; }).length < 2) return "fewer_than_2_aligned_families:" + symbol;

  const strength = parseLeadingNumber(row[10]);
  if (!Number.isFinite(strength) || strength < 60) return "trend_strength_below_60:" + symbol;
  const reason = String(row[11] || "").toUpperCase();
  if (reason.includes("CONFLICT")) return "conflict_reason:" + symbol;
  if (reason.includes("NO SETUP")) return "no_setup_reason:" + symbol;
  if (reason.includes("DATA")) return "data_reason:" + symbol;

  const entry = parseLeadingNumber(row[5]);
  const price = parseLeadingNumber(row[4]);
  if (!Number.isFinite(price) || price <= 0) return "invalid_market_price:" + symbol;
  const entryDeviationPct = Math.abs(entry - price) / price * 100;
  if (!Number.isFinite(entryDeviationPct) || entryDeviationPct > MAX_ENTRY_DEVIATION_PCT) return "entry_deviation_over_0.30pct:" + symbol;

  const stop = parseLeadingNumber(row[6]);
  const tp1 = parseLeadingNumber(row[7]);
  const tp2 = parseLeadingNumber(row[8]);
  if (![entry, stop, tp1, tp2].every(function(value) { return Number.isFinite(value) && value > 0; })) return "missing_or_invalid_entry_SL_TP:" + symbol;
  return "validation_failed_other:" + symbol;
}

function validateSignalRow(row) {
  if (!Array.isArray(row) || row.length < 13) return null;

  const symbol = String(row[0] || "").trim();
  const direction = String(row[1] || "").trim().toUpperCase();
  if (!symbol || (direction !== "LONG" && direction !== "SHORT")) return null;

  const agreement = String(row[2] || "");
  const familyMatch = agreement.match(/(\d+)\s*خانواده/);
  const familyCount = familyMatch ? Number(familyMatch[1]) : 0;
  if (familyCount < 2 || !agreement.includes("فعال: 3/3")) return null;

  const familyText = String(row[3] || "").toUpperCase();
  const names = ["VOLUME", "STRUCTURE", "TREND"];
  const familyDirections = names.map(function(name) {
    const match = familyText.match(new RegExp(name + "\\s*:\\s*(LONG|SHORT|WAIT|CONFLICT)"));
    return match ? match[1] : "MISSING";
  });
  if (familyDirections.indexOf("MISSING") !== -1 || familyDirections.indexOf("CONFLICT") !== -1) return null;
  const opposite = direction === "LONG" ? "SHORT" : "LONG";
  if (familyDirections.indexOf(opposite) !== -1) return null;
  if (familyDirections.filter(function(value) { return value === direction; }).length < 2) return null;

  const strength = parseLeadingNumber(row[10]);
  if (!Number.isFinite(strength) || strength < 60) return null;

  const reason = String(row[11] || "").toUpperCase();
  if (reason.includes("CONFLICT") || reason.includes("NO SETUP") || reason.includes("DATA")) return null;

  const entry = parseLeadingNumber(row[5]);
  const price = parseLeadingNumber(row[4]);
  if (!Number.isFinite(price) || price <= 0) return null;
  const entryDeviationPct = Math.abs(entry - price) / price * 100;
  if (!Number.isFinite(entryDeviationPct) || entryDeviationPct > MAX_ENTRY_DEVIATION_PCT) return null;

  const stop = parseLeadingNumber(row[6]);
  const tp1 = parseLeadingNumber(row[7]);
  const tp2 = parseLeadingNumber(row[8]);
  if (![entry, stop, tp1, tp2].every(function(value) { return Number.isFinite(value) && value > 0; })) return null;

  return {
    symbol: symbol,
    direction: direction,
    strength: strength,
    entry: entry,
    stop: stop,
    tp1: tp1,
    tp2: tp2,
    price: price,
    entryDeviationPct: entryDeviationPct,
    agreement: agreement,
    families: names.map(function(name, index) { return name + ":" + familyDirections[index]; }).join(" / ")
  };
}

function parseLeadingNumber(value) {
  const text = String(value === null || value === undefined ? "" : value)
    .replace(/[۰-۹]/g, function(digit) { return String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)); })
    .replace(/[٠-٩]/g, function(digit) { return String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)); })
    .replace(/,/g, "")
    .trim();
  const match = text.match(/^-?\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : NaN;
}

function formatSignalMessage(signal, scannedAt) {
  const time = new Date(scannedAt).toLocaleString("fa-IR", { timeZone: "Asia/Tehran" });
  return [
    "🚨 SHAKIL WHALE HUNTER — سیگنال تأییدشده",
    "",
    "نماد: " + signal.symbol,
    "جهت: " + (signal.direction === "LONG" ? "🟢 LONG" : "🔴 SHORT"),
    "قیمت بازار: " + (Number.isFinite(signal.price) ? signal.price : "—"),
    "ورود Limit: " + signal.entry,
    "حد ضرر: " + signal.stop,
    "هدف ۱: " + signal.tp1,
    "هدف ۲: " + signal.tp2,
    "قدرت روند: " + signal.strength + "/100",
    "توافق: " + signal.agreement,
    "خانواده‌ها: " + signal.families,
    "",
    "زمان اسکن: " + time,
    "هشدار اطلاع‌رسانی است؛ اجرای سفارش فقط با تأیید خودت انجام می‌شود."
  ].join("\n");
}

async function sendTelegram(env, message) {
  const response = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: env.TELEGRAM_CHAT_ID,
      text: message,
      disable_web_page_preview: true
    })
  });
  const result = await response.json().catch(function() { return {}; });
  if (!response.ok || result.ok !== true) {
    throw new Error("Telegram sendMessage failed: HTTP " + response.status + " " + JSON.stringify(result).slice(0, 400));
  }
  console.log("Telegram sendMessage succeeded.");
}

async function dispatchScan(env) {
  const required = ["GH_TOKEN", "GH_OWNER", "GH_REPO", "GH_WORKFLOW", "GH_REF"];
  const missing = required.filter(function(key) { return !env[key]; });
  if (missing.length) throw new Error("Missing settings: " + missing.join(", "));

  const url = "https://api.github.com/repos/" +
    encodeURIComponent(env.GH_OWNER) + "/" + encodeURIComponent(env.GH_REPO) +
    "/actions/workflows/" + encodeURIComponent(env.GH_WORKFLOW) + "/dispatches";

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Accept": "application/vnd.github+json",
      "Authorization": "Bearer " + env.GH_TOKEN,
      "X-GitHub-Api-Version": API_VERSION,
      "Content-Type": "application/json",
      "User-Agent": "shakil-whale-hunter-cloudflare-scheduler"
    },
    body: JSON.stringify({ ref: env.GH_REF, inputs: { trigger_source: "cloudflare_scheduler" } })
  });

  if (response.status !== 204) {
    const details = await response.text();
    throw new Error("GitHub workflow dispatch failed (" + response.status + "): " + details.slice(0, 700));
  }
  console.log("Dispatched SHAKIL WHALE HUNTER scan at " + new Date().toISOString());
}
