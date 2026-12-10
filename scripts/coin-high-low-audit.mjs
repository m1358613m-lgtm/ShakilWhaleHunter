import fs from "node:fs";

const symbols = [
  "MARA","SAPIEN","ZHIPU","SUSHI","MU","GUA","CBRS","AMC","VVV","SYN","MUU",
  "FET","VKTX","ZCAT","STONKBROKER","SHELL","SKYAI","FIGHT","XTEN","WOO","APE","KITE",
  "CATI","SPACE","LYN","WET","FF","IOTX","FHE","FIG","CNPY","PREDICT","RIVN","TRIA","ARX","ADBE","CLAUDIA"
];

const BASE = "https://contract.mexc.com/api/v1/contract";
const START = Math.floor(Date.UTC(2026, 9, 21, 0, 0, 0) / 1000);
const END = Math.floor(Date.now() / 1000);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function get(url) {
  let last;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, {headers: {"User-Agent":"ShakilWhaleHunter-Research/1.0"}});
      if (res.status === 429 || res.status >= 500) {
        await sleep(900 * (attempt + 1));
        continue;
      }
      if (!res.ok) throw new Error("HTTP " + res.status);
      return await res.json();
    } catch (e) {
      last = e;
      await sleep(500 * (attempt + 1));
    }
  }
  throw last || new Error("request failed");
}

const rows = [];
for (const base of symbols) {
  const symbol = base + "_USDT";
  await sleep(125);
  try {
    const j = await get(`${BASE}/kline/${symbol}?interval=Day1&start=${START}&end=${END}`);
    const d = j && j.data;
    if (!j.success || !d || !Array.isArray(d.high) || !Array.isArray(d.low) || !d.high.length || !d.low.length) {
      rows.push({symbol:base+"USDT",contract:symbol,status:"NO_DATA",high:null,low:null,changePct:null,candles:0,firstDate:null,lastDate:null,error:j && (j.msg || j.message || j.code) || "empty response"});
      continue;
    }
    const highs = d.high.map(Number).filter(Number.isFinite);
    const lows = d.low.map(Number).filter(Number.isFinite);
    const times = (d.time || []).map(Number).filter(Number.isFinite);
    const high = Math.max(...highs);
    const low = Math.min(...lows);
    rows.push({
      symbol:base+"USDT",contract:symbol,status:"OK",high,low,
      changePct:low > 0 ? (high-low)/low*100 : null,
      candles:Math.min(highs.length,lows.length),
      firstDate:times.length ? new Date(Math.min(...times)*1000).toISOString().slice(0,10) : null,
      lastDate:times.length ? new Date(Math.max(...times)*1000).toISOString().slice(0,10) : null,
      error:null
    });
  } catch (e) {
    rows.push({symbol:base+"USDT",contract:symbol,status:"ERROR",high:null,low:null,changePct:null,candles:0,firstDate:null,lastDate:null,error:String(e.message || e)});
  }
}
const report = {
  title:"MEXC Futures historical high/low audit",
  source:"MEXC public futures contract K-line API",
  interval:"Day1",
  startUtc:new Date(START*1000).toISOString(),
  endUtc:new Date(END*1000).toISOString(),
  generatedAt:new Date().toISOString(),
  requestedSymbols:symbols.length,
  successful:rows.filter(x=>x.status==="OK").length,
  unavailable:rows.filter(x=>x.status!=="OK").length,
  rows
};
fs.mkdirSync("reports",{recursive:true});
fs.writeFileSync("reports/coin-high-low-2026-10-21-to-now.json",JSON.stringify(report,null,2));
const csv = ["symbol,status,highest_price,lowest_price,change_from_low_to_high_pct,daily_candles,first_candle_utc,last_candle_utc,error",
  ...rows.map(x=>[x.symbol,x.status,x.high ?? "",x.low ?? "",x.changePct ?? "",x.candles,x.firstDate ?? "",x.lastDate ?? "",(x.error||"").replaceAll('"','""')].map(v=>String(v).includes(",") ? '"'+String(v)+'"' : v).join(","))].join("\n");
fs.writeFileSync("reports/coin-high-low-2026-10-21-to-now.csv",csv);
console.log(JSON.stringify({requested:report.requestedSymbols,successful:report.successful,unavailable:report.unavailable,rows},null,2));
