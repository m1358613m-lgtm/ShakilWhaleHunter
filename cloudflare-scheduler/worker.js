/**
 * SHAKIL WHALE HUNTER — 5-minute scheduler + Telegram signal alerts
 * Separate Worker: shakil-scheduler. Never replace the market-data Worker.
 *
 * Required settings:
 * Secrets: GH_TOKEN, TELEGRAM_BOT_TOKEN
 * Variables: GH_OWNER, GH_REPO, GH_WORKFLOW, GH_REF, TELEGRAM_CHAT_ID
 * KV binding: ALERT_STATE -> namespace "shakil"
 */
const API_VERSION = "2022-11-28";
const REPORT_URL = "https://m1358613m-lgtm.github.io/ShakilWhaleHunter/scheduled-status.json";
const MAX_REPORT_AGE_MS = 10 * 60 * 1000;
const ALERT_COOLDOWN_SECONDS = 6 * 60 * 60;

export default {
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(runScheduledCycle(env));
  },

  async fetch(request, env) {
    if (request.method !== "GET") return new Response("Method Not Allowed", { status: 405 });
    const ready = Boolean(env.GH_TOKEN && env.GH_OWNER && env.GH_REPO && env.GH_WORKFLOW && env.GH_REF);
    return Response.json({
      service: "SHAKIL WHALE HUNTER scheduler",
      ready,
      schedule: "*/5 * * * *",
      telegramReady: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
      alertStorageReady: Boolean(env.ALERT_STATE),
      note: "Health check only. Scheduled scans and qualified Telegram alerts run on the Cron Trigger."
    }, { status: ready ? 200 : 503 });
  }
};

async function runScheduledCycle(env) {
  // Process the completed report first; then dispatch the next scan.
  try {
    await processLatestReport(env);
  } catch (error) {
    console.error("Alert processing error:", error?.stack || error);
  }
  await dispatchScan(env);
}

async function processLatestReport(env) {
  if (!env.ALERT_STATE || !env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    console.log("Telegram alerts not configured; scheduler scan remains active.");
    return;
  }

  // Send one private setup confirmation, only once per KV namespace.
  const testKey = "telegram_setup_test_v1";
  if (await env.ALERT_STATE.get(testKey) !== "sent") {
    await sendTelegram(env, "✅ SHAKIL WHALE HUNTER: اتصال تلگرام برقرار شد. از این پس فقط سیگنال‌های تأییدشده و واجد فیلترهای اصلی ارسال می‌شوند؛ هشدارها صرفاً اطلاع‌رسانی هستند و هیچ سفارشی اجرا نمی‌شود.");
    await env.ALERT_STATE.put(testKey, "sent");
  }

  const response = await fetch(REPORT_URL + "?v=" + Date.now(), {
    headers: { "Accept": "application/json", "Cache-Control": "no-cache" }
  });
  if (!response.ok) throw new Error("Could not read latest scan report: HTTP " + response.status);
  const report = await response.json();

  if (report.status !== "success" || !report.scannedAt || !Array.isArray(report.rows)) return;
  const scannedAt = Date.parse(report.scannedAt);
  if (!Number.isFinite(scannedAt) || Date.now() - scannedAt > MAX_REPORT_AGE_MS || scannedAt > Date.now() + 60000) {
    console.log("Ignoring stale or invalid scan report.");
    return;
  }

  const reportKey = "processed_report:" + String(report.runId || report.scannedAt);
  if (await env.ALERT_STATE.get(reportKey)) return;

  for (const row of report.rows) {
    const signal = validateSignalRow(row);
    if (!signal) continue;

    const dedupeKey = "signal:" + signal.symbol + ":" + signal.direction;
    const previousRaw = await env.ALERT_STATE.get(dedupeKey);
    if (previousRaw) {
      try {
        const previous = JSON.parse(previousRaw);
        const sameEntry = Math.abs(signal.entry - previous.entry) / previous.entry * 100 <= 0.30;
        const recent = Date.now() - previous.sentAt < ALERT_COOLDOWN_SECONDS * 1000;
        if (sameEntry && recent) continue;
      } catch (_) {}
    }

    await sendTelegram(env, formatSignalMessage(signal, report.scannedAt));
    await env.ALERT_STATE.put(dedupeKey, JSON.stringify({ entry: signal.entry, sentAt: Date.now() }), {
      expirationTtl: ALERT_COOLDOWN_SECONDS
    });
  }

  await env.ALERT_STATE.put(reportKey, "done", { expirationTtl: 24 * 60 * 60 });
}

function validateSignalRow(row) {
  if (!Array.isArray(row) || row.length < 13) return null;
  const symbol = String(row[0] || "").trim();
  const direction = String(row[1] || "").trim().toUpperCase();
  if (!symbol || !["LONG", "SHORT"].includes(direction)) return null;

  const agreement = String(row[2] || "");
  const familyCount = Number((agreement.match(/(\d+)\s*خانواده/) || [])[1] || 0);
  if (familyCount < 2 || !agreement.includes("فعال: 3/3")) return null;

  const familyText = String(row[3] || "").toUpperCase();
  const familyDirections = ["VOLUME", "STRUCTURE", "TREND"]
    .map(name => {
      const match = familyText.match(new RegExp(name + "\\s*:\\s*(LONG|SHORT|WAIT|CONFLICT)"));
      return match ? match[1] : "MISSING";
    });
  if (familyDirections.includes("CONFLICT") || familyDirections.includes("MISSING")) return null;
  if (familyDirections.includes(direction === "LONG" ? "SHORT" : "LONG")) return null;
  if (familyDirections.filter(value => value === direction).length < 2) return null;

  const strength = parseNumber(row[10]);
  if (!Number.isFinite(strength) || strength < 60) return null;
  const reason = String(row[11] || "").toUpperCase();
  if (reason.includes("CONFLICT") || reason.includes("NO SETUP") || reason.includes("DATA")) return null;

  const entry = parseNumber(row[5]);
  const stop = parseNumber(row[6]);
  const tp1 = parseNumber(row[7]);
  const tp2 = parseNumber(row[8]);
  if (![entry, stop, tp1, tp2].every(value => Number.isFinite(value) && value > 0)) return null;

  return {
    symbol, direction, strength, entry, stop, tp1, tp2,
    price: parseNumber(row[4]),
    agreement: String(row[2]),
    families: familyDirections.join(" / "),
    reason: String(row[11] || "").slice(0, 240)
  };
}

function parseNumber(value) {
  const normalized = String(value ?? "")
    .replace(/[۰-۹]/g, digit => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)))
    .replace(/[٠-٩]/g, digit => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)))
    .replace(/,/g, "")
    .replace(/[^0-9.\-]/g, "");
  const number = Number(normalized);
  return normalized && Number.isFinite(number) ? number : NaN;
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
    "فقط هشدار اطلاع‌رسانی است؛ ورود و اجرای سفارش با تأیید خودت انجام می‌شود."
  ].join("\n");
}

async function sendTelegram(env, message) {
  const url = "https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage";
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: env.TELEGRAM_CHAT_ID,
      text: message,
      disable_web_page_preview: true
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.ok !== true) {
    throw new Error("Telegram sendMessage failed: HTTP " + response.status + " " + JSON.stringify(result).slice(0, 500));
  }
}

async function dispatchScan(env) {
  const required = ["GH_TOKEN", "GH_OWNER", "GH_REPO", "GH_WORKFLOW", "GH_REF"];
  const missing = required.filter(key => !env[key]);
  if (missing.length) throw new Error("Missing Cloudflare Worker settings: " + missing.join(", "));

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
    body: JSON.stringify({ ref: env.GH_REF })
  });

  if (response.status !== 204) {
    const details = await response.text();
    throw new Error("GitHub workflow dispatch failed (" + response.status + "): " + details.slice(0, 1000));
  }
  console.log("Successfully dispatched SHAKIL WHALE HUNTER scan at " + new Date().toISOString());
}
