#!/usr/bin/env node
"use strict";

/*
 * Independent 60-day standalone performance study of all six live engine votes.
 * This does NOT modify or invoke the live scanner and never places orders. It independently tests the six engine votes against subsequent price action.
 */
const fs = require("node:fs");

const WORKER = (process.env.WORKER_URL || "https://shakil.m1358613m.workers.dev").replace(/\/$/, "");
const API = "https://api.mexc.com/api/v1/contract";
const SYMBOL_INPUT = (process.env.SYMBOLS || "BTC_USDT,ETH_USDT,SOL_USDT,XRP_USDT,BNB_USDT,DOGE_USDT,ADA_USDT,AVAX_USDT,LINK_USDT,LTC_USDT,BCH_USDT,DOT_USDT,UNI_USDT,APT_USDT,SUI_USDT,NEAR_USDT,ARB_USDT,OP_USDT,INJ_USDT,FIL_USDT,ETC_USDT,ATOM_USDT,TRX_USDT,TON_USDT,SEI_USDT,TIA_USDT,WIF_USDT,PEPE_USDT,SHIB_USDT,HBAR_USDT,XLM_USDT,ICP_USDT,RUNE_USDT,AAVE_USDT,MKR_USDT,CRV_USDT,FET_USDT,GALA_USDT,SAND_USDT,MANA_USDT").trim();
const AUTO_MOVERS = /^AUTO_MOVERS_40$/i.test(SYMBOL_INPUT);
let SYMBOLS = AUTO_MOVERS ? [] : SYMBOL_INPUT.split(",").map(x => x.trim().toUpperCase()).filter(Boolean);
let UNIVERSE_SELECTION = null;
const DAYS = Math.max(7, Math.min(60, Number(process.env.DAYS) || 60));
const FEE = 0.0006;       // 0.06% per side, matching live scanner default
const SLIPPAGE = 0.0002;  // conservative 0.02% per side execution allowance
const MAX_HOLD_BARS = 576; // 48 hours on 5m
const CHUNK_BARS = 450;
const FIVE_MIN = 300;
const START = Math.floor(Date.now() / 1000) - (DAYS + 10) * 86400;
const END = Math.floor(Date.now() / 1000);

function parseRows(raw) {
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw?.data)) return raw.data;
  if (Array.isArray(raw?.data?.list)) return raw.data.list;
  if (Array.isArray(raw?.result)) return raw.result;
  const d = raw?.data ?? raw;
  if (d && typeof d === "object" && Array.isArray(d.time || d.t)) {
    const ts = d.time || d.t;
    return ts.map((time, i) => ({
      time,
      open: (d.open || d.o || [])[i],
      close: (d.close || d.c || [])[i],
      high: (d.high || d.h || [])[i],
      low: (d.low || d.l || [])[i],
      vol: (d.vol || d.volume || d.v || [])[i] || 0
    }));
  }
  return [];
}
function normalize(raw) {
  return parseRows(raw).map(x => {
    if (Array.isArray(x)) return { time: Number(x[0]), open: Number(x[1]), close: Number(x[2]), high: Number(x[3]), low: Number(x[4]), vol: Number(x[5] || 0) };
    return { time: Number(x.time ?? x.t ?? x.timestamp), open: Number(x.open ?? x.o), close: Number(x.close ?? x.c), high: Number(x.high ?? x.h), low: Number(x.low ?? x.l), vol: Number(x.vol ?? x.volume ?? x.v ?? 0) };
  }).map(x => ({ ...x, time: x.time < 1e12 ? x.time * 1000 : x.time }))
    .filter(x => Number.isFinite(x.time) && [x.open,x.close,x.high,x.low,x.vol].every(Number.isFinite) &&
      x.open > 0 && x.close > 0 && x.low > 0 && x.high >= Math.max(x.open,x.close,x.low) &&
      x.low <= Math.min(x.open,x.close,x.high) && x.vol >= 0)
    .sort((a,b) => a.time-b.time)
    .filter((x,i,a) => !i || x.time !== a[i-1].time);
}
const REQUEST_INTERVAL_MS = 1200;
const RATE_LIMIT_RETRIES = 5;
let nextRequestAt = 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitForRequestSlot() {
  const wait = Math.max(0, nextRequestAt - Date.now());
  if (wait) await sleep(wait);
  nextRequestAt = Date.now() + REQUEST_INTERVAL_MS;
}
function isRateLimitError(message) {
  return /too frequent|rate.?limit|429|too many requests|frequency|请求过于频繁/i.test(String(message || ""));
}
async function getChunk(symbol, from, to) {
  const url = API + "/kline/" + encodeURIComponent(symbol) +
    "?interval=Min5&start=" + from + "&end=" + to;
  let lastError;
  for (let attempt = 0; attempt <= RATE_LIMIT_RETRIES; attempt++) {
    await waitForRequestSlot();
    try {
      const response = await fetch(WORKER + "?url=" + encodeURIComponent(url), {
        headers: { accept: "application/json" }, signal: AbortSignal.timeout(45000)
      });
      const body = await response.text();
      let json = null;
      try { json = JSON.parse(body); } catch {}
      if (!response.ok) {
        const message = "HTTP " + response.status + (body ? ": " + body.slice(0, 240) : "");
        if (isRateLimitError(message) && attempt < RATE_LIMIT_RETRIES) {
          const delay = Math.min(60000, 5000 * (2 ** attempt));
          console.warn("Rate limited", symbol, "retry", attempt + 1, "after", delay + "ms");
          await sleep(delay);
          lastError = new Error(message);
          continue;
        }
        throw new Error(message);
      }
      if (!json) throw new Error("Invalid JSON response: " + body.slice(0, 240));
      if (json?.success === false) {
        const message = json.message || json.msg || "MEXC success=false";
        if (isRateLimitError(message) && attempt < RATE_LIMIT_RETRIES) {
          const delay = Math.min(60000, 5000 * (2 ** attempt));
          console.warn("Rate limited", symbol, "retry", attempt + 1, "after", delay + "ms");
          await sleep(delay);
          lastError = new Error(message);
          continue;
        }
        throw new Error(message);
      }
      return normalize(json);
    } catch (error) {
      if (isRateLimitError(error?.message) && attempt < RATE_LIMIT_RETRIES) {
        const delay = Math.min(60000, 5000 * (2 ** attempt));
        console.warn("Rate limited", symbol, "retry", attempt + 1, "after", delay + "ms");
        await sleep(delay);
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  throw lastError || new Error("Kline request failed after retries");
}
async function loadTickerUniverse() {
  const url = API + "/ticker";
  const response = await fetch(WORKER + "?url=" + encodeURIComponent(url), {
    headers: { accept: "application/json" }, signal: AbortSignal.timeout(45000)
  });
  if (!response.ok) throw new Error("Ticker HTTP " + response.status);
  const json = await response.json();
  if (json?.success === false) throw new Error(json.message || json.msg || "MEXC ticker success=false");
  const rows = parseRows(json);
  const candidates = rows.map(x => {
    const symbol = String(x.symbol ?? x.s ?? "").toUpperCase();
    const rate = Number(x.riseFallRate ?? x.priceChangePercent ?? x.changeRate);
    const lastPrice = Number(x.lastPrice ?? x.last ?? x.close);
    const volume24 = Number(x.volume24 ?? x.amount24 ?? x.volume ?? 0);
    return { symbol, rate, lastPrice, volume24 };
  }).filter(x => /^[A-Z0-9]+_USDT$/.test(x.symbol) &&
    Number.isFinite(x.rate) && Number.isFinite(x.lastPrice) && x.lastPrice > 0 &&
    Number.isFinite(x.volume24) && x.volume24 > 0);
  if (candidates.length < 40) throw new Error("Only " + candidates.length + " eligible USDT contracts in 24h ticker; 40 required.");
  const gainers = candidates.filter(x => x.rate > 0).sort((a,b) => b.rate-a.rate || a.symbol.localeCompare(b.symbol)).slice(0,20);
  const losers = candidates.filter(x => x.rate < 0).sort((a,b) => a.rate-b.rate || a.symbol.localeCompare(b.symbol)).slice(0,20);
  if (gainers.length !== 20 || losers.length !== 20) {
    throw new Error("Could not form 20 positive movers and 20 negative movers. Gainers=" + gainers.length + ", losers=" + losers.length);
  }
  const selected = [...gainers, ...losers];
  const unique = [...new Map(selected.map(x => [x.symbol,x])).values()];
  if (unique.length !== 40) throw new Error("Mover selection produced " + unique.length + " unique symbols, not 40.");
  UNIVERSE_SELECTION = {
    method: "top_20_gainers_plus_top_20_losers_by_24h_percentage_change",
    source: "MEXC contract ticker riseFallRate",
    eligibleUsdtContracts: candidates.length,
    gainers: gainers.map(x => ({symbol:x.symbol,change24hPct:+(x.rate*100).toFixed(4)})),
    losers: losers.map(x => ({symbol:x.symbol,change24hPct:+(x.rate*100).toFixed(4)}))
  };
  return unique.map(x => x.symbol);
}
async function loadHistory(symbol) {
  const all = new Map();
  const chunkSeconds = CHUNK_BARS * FIVE_MIN;
  for (let from = START; from < END; from += chunkSeconds) {
    const part = await getChunk(symbol, from, Math.min(END, from + chunkSeconds));
    for (const c of part) if (c.time / 1000 >= START && c.time / 1000 < END) all.set(c.time, c);
    // Global request pacing in getChunk() controls API load across all symbols and chunks.
  }
  const now = Date.now();
  const currentBucket = Math.floor(now / 300000) * 300000;
  return [...all.values()].filter(c => c.time < currentBucket).sort((a,b) => a.time-b.time);
}
function aggregate(candles, seconds) {
  const ms = seconds * 1000, groups = new Map();
  for (const c of candles) {
    const bucket = Math.floor(c.time / ms) * ms;
    let g = groups.get(bucket);
    if (!g) { g = { time: bucket, open: c.open, high: c.high, low: c.low, close: c.close, vol: 0, count: 0 }; groups.set(bucket,g); }
    g.high = Math.max(g.high,c.high); g.low = Math.min(g.low,c.low); g.close = c.close; g.vol += c.vol; g.count++;
  }
  return [...groups.values()].filter(g => g.count === seconds / FIVE_MIN).sort((a,b) => a.time-b.time);
}
function ema(values, period) {
  if (values.length < period) return [];
  const k = 2 / (period + 1);
  let p = values.slice(0,period).reduce((a,b)=>a+b,0) / period;
  const out = Array(period-1).fill(null); out.push(p);
  for (let i=period;i<values.length;i++) { p = values[i]*k + p*(1-k); out.push(p); }
  return out;
}
function atr(c, period=14) {
  if (c.length < period+1) return 0;
  const tr=[];
  for(let i=1;i<c.length;i++) tr.push(Math.max(c[i].high-c[i].low,Math.abs(c[i].high-c[i-1].close),Math.abs(c[i].low-c[i-1].close)));
  const a=tr.slice(-period);
  return a.reduce((x,y)=>x+y,0)/a.length;
}
function bodyRatio(x) { return Math.abs(x.close-x.open)/Math.max(x.high-x.low,1e-12); }
function average(a) { return a.length ? a.reduce((x,y)=>x+y,0)/a.length : 0; }
function indicators(c) {
  const closes=c.map(x=>x.close), e20=ema(closes,20), e50=ema(closes,50);
  return { close:closes.at(-1), ema20:e20.at(-1), ema50:e50.at(-1), ema20prev:e20.at(-2), atr:atr(c), rsi:rsi(closes) };
}
function rsi(v, period=14) {
  if(v.length<period+2) return 50;
  let gains=0,losses=0;
  for(let i=v.length-period;i<v.length;i++){const d=v[i]-v[i-1];if(d>0)gains+=d;else losses-=d;}
  if(!losses)return 100;
  const rs=(gains/period)/(losses/period); return 100-100/(1+rs);
}


function countClosed(arr, decisionEnd, durationMs) {
  let lo=0,hi=arr.length;
  while(lo<hi){const m=(lo+hi)>>1;if(arr[m].time+durationMs<=decisionEnd)lo=m+1;else hi=m;}
  return lo;
}
function simulateTrade(entry, sl, tp1, tp2, candles, startIndex, direction) {
  const end=Math.min(candles.length-1,startIndex+MAX_HOLD_BARS);
  let tp1Hit=false,exitPrice=null,outcome="",exitIndex=end;
  for(let i=startIndex;i<=end;i++){
    const c=candles[i];
    const slHit=direction==="LONG"?c.low<=sl:c.high>=sl;
    const oneHit=direction==="LONG"?c.high>=tp1:c.low<=tp1;
    const twoHit=direction==="LONG"?c.high>=tp2:c.low<=tp2;
    if(slHit){exitPrice=sl;outcome=tp1Hit?"TP1_THEN_SL":"SL";exitIndex=i;break;}
    if(twoHit){tp1Hit=true;exitPrice=tp2;outcome="TP2";exitIndex=i;break;}
    if(oneHit)tp1Hit=true;
  }
  if(exitPrice===null){exitPrice=candles[end].close;outcome=tp1Hit?"TP1_ONLY_TIME":"TIME";exitIndex=end;}
  const sign=direction==="LONG"?1:-1;
  let gross,weightedExit;
  if(outcome==="TP2"){gross=.5*(tp1-entry)*sign/entry+.5*(tp2-entry)*sign/entry;weightedExit=.5*tp1+.5*tp2;}
  else if(outcome==="TP1_THEN_SL"){gross=.5*(tp1-entry)*sign/entry+.5*(sl-entry)*sign/entry;weightedExit=.5*tp1+.5*sl;}
  else if(outcome==="TP1_ONLY_TIME"){gross=.5*(tp1-entry)*sign/entry+.5*(exitPrice-entry)*sign/entry;weightedExit=.5*tp1+.5*exitPrice;}
  else {gross=(exitPrice-entry)*sign/entry;weightedExit=exitPrice;}
  const cost=(FEE+SLIPPAGE)*(1+weightedExit/entry);
  return {pnl:gross-cost,outcome,exitIndex,holdBars:exitIndex-startIndex,tp1Hit,tp2Hit:outcome==="TP2",slHit:outcome==="SL"||outcome==="TP1_THEN_SL"};
}
function stats(trades) {
  const n=trades.length,wins=trades.filter(t=>t.pnl>0).length,losses=trades.filter(t=>t.pnl<0).length;
  const gw=trades.filter(t=>t.pnl>0).reduce((a,t)=>a+t.pnl,0);
  const gl=trades.filter(t=>t.pnl<0).reduce((a,t)=>a+Math.abs(t.pnl),0);
  const exits={};for(const t of trades)exits[t.outcome]=(exits[t.outcome]||0)+1;
  const tp1=trades.filter(t=>t.tp1Hit).length,tp2=trades.filter(t=>t.tp2Hit).length,sl=trades.filter(t=>t.slHit).length;
  return {trades:n,wins,losses,winRatePct:n?+(wins/n*100).toFixed(2):0,
    tp1Hits:tp1,tp1RatePct:n?+(tp1/n*100).toFixed(2):0,tp2Hits:tp2,tp2RatePct:n?+(tp2/n*100).toFixed(2):0,
    slHits:sl,slRatePct:n?+(sl/n*100).toFixed(2):0,tp1ThenSl:exits.TP1_THEN_SL||0,
    profitFactor:gl?+(gw/gl).toFixed(3):gw?null:0,
    netReturnPct:+(trades.reduce((a,t)=>a+t.pnl,0)*100).toFixed(2),
    avgTradePct:n?+(trades.reduce((a,t)=>a+t.pnl,0)/n*100).toFixed(3):0,
    avgHoldHours:n?+(trades.reduce((a,t)=>a+t.holdBars,0)*5/60/n).toFixed(2):0,
    exitCounts:exits};
}
const TEST_START = END - DAYS * 86400;
const STRATEGIES=["RS_RAW","RS_BTC_REGIME"];
function runStudy(universe) {
  const btc=universe.get("BTC_USDT");
  if(!btc)throw new Error("BTC_USDT history is required as the market benchmark.");
  const btc4=btc.c4,btcEma50=ema(btc4.map(x=>x.close),50);
  const btcIndex=new Map(btc4.map((x,i)=>[x.time,i]));
  const strategyTrades={RS_RAW:[],RS_BTC_REGIME:[]};
  const strategySignals={RS_RAW:0,RS_BTC_REGIME:0};
  const blocked={RS_RAW:0,RS_BTC_REGIME:0};
  const lastExit={RS_RAW:new Map(),RS_BTC_REGIME:new Map()};
  const signalDiagnostics={timestampsChecked:0,eligibleCrossSections:0,meanUniverseSize:0,missingAlignedBars:0};
  const allTimes=btc4.map(x=>x.time);
  for(const time of allTimes){
    const bi=btcIndex.get(time);
    if(bi==null||bi<55)continue;
    const btcBar=btc4[bi],btcReturn=btcBar.close/btc4[bi-6].close-1;
    const regime=btcBar.close>btcEma50[bi]?"BULL":btcBar.close<btcEma50[bi]?"BEAR":"NEUTRAL";
    const decisionEnd=time+14400000;
    if(decisionEnd<TEST_START*1000||decisionEnd>END*1000)continue;
    const candidates=[];
    for(const [symbol,data] of universe){
      const idx=data.c4Index.get(time);
      if(idx==null||idx<6||data.c4[idx-6].time!==time-6*14400000){signalDiagnostics.missingAlignedBars++;continue;}
      const bar=data.c4[idx],ret=bar.close/data.c4[idx-6].close-1;
      const score=ret-btcReturn;
      const j15=countClosed(data.c15,decisionEnd,900000);
      if(j15<20)continue;
      candidates.push({symbol,idx,ret,score,bar,atr15:atr(data.c15.slice(0,j15))});
    }
    if(candidates.length<10)continue;
    signalDiagnostics.timestampsChecked++;
    signalDiagnostics.eligibleCrossSections++;
    signalDiagnostics.meanUniverseSize+=candidates.length;
    const sorted=[...candidates].sort((a,b)=>a.score-b.score||a.symbol.localeCompare(b.symbol));
    const k=Math.max(1,Math.ceil(sorted.length*.20));
    const bottom=sorted.slice(0,k),top=sorted.slice(-k);
    const picks=[];
    for(const x of top)if(x.score>0&&x.ret>0)picks.push({...x,direction:"LONG"});
    for(const x of bottom)if(x.score<0&&x.ret<0)picks.push({...x,direction:"SHORT"});
    for(const strategy of STRATEGIES){
      for(const pick of picks){
        if(strategy==="RS_BTC_REGIME"&&
          !((regime==="BULL"&&pick.direction==="LONG")||(regime==="BEAR"&&pick.direction==="SHORT")))continue;
        strategySignals[strategy]++;
        const data=universe.get(pick.symbol);
        const entryIndex=data.c5Index.get(decisionEnd);
        if(entryIndex==null||entryIndex>=data.c5.length-2||!(pick.atr15>0))continue;
        if(entryIndex<=(lastExit[strategy].get(pick.symbol)??-1)){blocked[strategy]++;continue;}
        const entry=data.c5[entryIndex].open;
        const stopDistance=Math.max(pick.atr15*1.5,entry*.002);
        const sl=pick.direction==="LONG"?entry-stopDistance:entry+stopDistance;
        const tp1=pick.direction==="LONG"?entry+stopDistance:entry-stopDistance;
        const tp2=pick.direction==="LONG"?entry+2*stopDistance:entry-2*stopDistance;
        const result=simulateTrade(entry,sl,tp1,tp2,data.c5,entryIndex,pick.direction);
        strategyTrades[strategy].push({symbol:pick.symbol,direction:pick.direction,
          signalTime:new Date(decisionEnd).toISOString(),entryTime:new Date(data.c5[entryIndex].time).toISOString(),
          relativeStrengthPct:+(pick.score*100).toFixed(4),assetReturn24hPct:+(pick.ret*100).toFixed(4),
          btcReturn24hPct:+(btcReturn*100).toFixed(4),btcRegime:regime,entry,sl,tp1,tp2,
          pnl:result.pnl,outcome:result.outcome,tp1Hit:result.tp1Hit,tp2Hit:result.tp2Hit,
          slHit:result.slHit,holdBars:result.holdBars});
        lastExit[strategy].set(pick.symbol,result.exitIndex);
      }
    }
  }
  signalDiagnostics.meanUniverseSize=signalDiagnostics.eligibleCrossSections?
    +(signalDiagnostics.meanUniverseSize/signalDiagnostics.eligibleCrossSections).toFixed(2):0;
  const results={};
  for(const id of STRATEGIES){
    const trades=strategyTrades[id];
    const ordered=[...trades].sort((a,b)=>a.entryTime.localeCompare(b.entryTime));
    const split=TEST_START*1000+30*86400000;
    results[id]={...stats(ordered),
      signalsSelected:strategySignals[id],blockedByOpenTrade:blocked[id],
      long:stats(ordered.filter(t=>t.direction==="LONG")),
      short:stats(ordered.filter(t=>t.direction==="SHORT")),
      first30Days:stats(ordered.filter(t=>Date.parse(t.entryTime)<split)),
      last30Days:stats(ordered.filter(t=>Date.parse(t.entryTime)>=split)),
      symbols:[...new Set(ordered.map(t=>t.symbol))].length,
      perSymbol:Object.fromEntries([...new Set(ordered.map(t=>t.symbol))].sort().map(sym=>[sym,stats(ordered.filter(t=>t.symbol===sym))])),
      trades:ordered};
  }
  return {results,signalDiagnostics};
}
async function main(){
  const report={experiment:"INDEPENDENT_RELATIVE_STRENGTH_BTC_REGIME_60D",version:1,
    createdAt:new Date().toISOString(),periodDays:DAYS,dataWindowDays:DAYS+10,start:new Date(TEST_START*1000).toISOString(),
    end:new Date(END*1000).toISOString(),symbols:SYMBOLS,universeSelection:{method:"fixed_predeclared_40_symbol_universe",symbols:SYMBOLS},
    assumptions:{
      hypothesis:"A cross-sectional relative-strength factor: rank each fixed-universe contract by its trailing 24h return minus BTC's trailing 24h return. Long only positive-return top-quintile leaders; short only negative-return bottom-quintile laggards. Compare raw ranking with a BTC 4h EMA50 regime filter.",
      cadence:"Re-rank once per fully closed 4h candle. Entry is the next 5m candle open. No future candles are used for ranking or regime.",
      risk:"Common conservative comparison model: stop distance=max(1.5 x closed 15m ATR, 0.20% of entry); TP1=1R, TP2=2R; 50% at TP1 and 50% at TP2/final exit; maximum hold 48h; no overlapping trade in the same symbol within each strategy.",
      feePerSidePct:0.06,slippagePerSidePct:0.02,
      sameCandle:"If stop and target occur in the same 5m candle, stop is assumed first. Costs are charged on entry and weighted exit.",
      variants:"RS_RAW trades the top/bottom quintile without a BTC regime filter. RS_BTC_REGIME permits top-quintile longs only when BTC is above its 4h EMA50 and bottom-quintile shorts only when BTC is below its 4h EMA50.",
      pnl:"Unlevered net percentage return after estimated fees and slippage; no leverage applied."
    },
    results:null,signalDiagnostics:null,symbolErrors:[],completedSymbols:0,failedSymbols:0,status:"running",
    limitations:[
      "This is a new independent relative-strength factor study, not one of the six live engine votes and not a replay of the full live scanner.",
      "The 40-symbol universe is fixed before replay, reducing current-mover selection bias, but it still has survivorship/universe-selection bias and is not point-in-time all-contract replay.",
      "The 24h relative-return ranking is tested at 4h intervals. The BTC EMA50 is a broad-market risk filter, not evidence that the factor itself is profitable.",
      "Signals are executed at the next 5m open; actual historical limit fills, spread, funding, liquidation, and correlated portfolio exposure are not modeled.",
      "The same-candle stop-first rule is conservative. Results are diagnostic and should be validated on a later untouched period before any live integration."
    ]};
  const universe=new Map();
  for(const symbol of SYMBOLS){
    try{
      console.log("Downloading",symbol);
      const c5=await loadHistory(symbol);
      if(c5.length<300)throw new Error("Insufficient 5m history: "+c5.length+" candles");
      const c15=aggregate(c5,900),c4=aggregate(c5,14400);
      if(c4.length<60)throw new Error("Insufficient 4h history: "+c4.length+" candles");
      universe.set(symbol,{c5,c15,c4,c4Index:new Map(c4.map((x,i)=>[x.time,i])),c5Index:new Map(c5.map((x,i)=>[x.time,i]))});
      console.log("Loaded",symbol,"5m",c5.length,"4h",c4.length);
    }catch(e){report.failedSymbols++;report.symbolErrors.push({symbol,error:String(e?.message||e)});console.error("Failed",symbol,e.message);}
  }
  report.completedSymbols=universe.size;
  if(!universe.has("BTC_USDT"))throw new Error("BTC_USDT benchmark unavailable; cannot run relative-strength study.");
  const study=runStudy(universe);
  report.results=study.results;
  report.signalDiagnostics=study.signalDiagnostics;
  report.status=universe.size>=30?"completed":"insufficient_universe";
  report.failedSymbols=SYMBOLS.length-universe.size;
  report.universeLoaded=[...universe.keys()];
  fs.writeFileSync(process.env.OUTPUT_FILE||"relative-strength-regime-backtest.json",JSON.stringify(report,null,2)+"\n");
  console.log("Study complete",JSON.stringify({status:report.status,completedSymbols:report.completedSymbols,
    failedSymbols:report.failedSymbols,strategies:Object.fromEntries(Object.entries(report.results).map(([k,v])=>[k,{trades:v.trades,winRatePct:v.winRatePct,profitFactor:v.profitFactor,netReturnPct:v.netReturnPct}]))}));
}
main().catch(e=>{console.error(e);process.exitCode=1;});
