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
const START = Math.floor(Date.now() / 1000) - DAYS * 86400;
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

function appInd(c) {
  const close=c.map(x=>x.close), e9=ema(close,9), e20=ema(close,20), e50=ema(close,50);
  return {close:close.at(-1),prev:close.at(-2),ema9:e9.at(-1),ema20:e20.at(-1),ema50:e50.at(-1),
    ema20prev:e20.at(-2),atr:atr(c),rsi:rsi(close),candles:c};
}
function candleDirection(c){return c.close>c.open?"LONG":c.close<c.open?"SHORT":"WAIT";}
function closeLocation(c){const x=c.at(-1);return (x.close-x.low)/Math.max(x.high-x.low,1e-12);}
function volumeRatio(c){return c.at(-1).vol/Math.max(average(c.slice(-21,-1).map(x=>x.vol)),1e-12);}
function engineWhale(c){
  const x=c.at(-1),vr=volumeRatio(c),loc=closeLocation(c),body=bodyRatio(x),d=candleDirection(x);
  if(vr<1.65||body<.30)return "WAIT";
  if(d==="LONG"&&loc>.70)return "LONG";
  if(d==="SHORT"&&loc<.30)return "SHORT";
  return "WAIT";
}
function engineFlow(c){
  const recent=c.slice(-12);let signed=0,total=0;
  for(const x of recent){const loc=(x.close-x.low)/Math.max(x.high-x.low,1e-12);signed+=(loc*2-1)*x.vol;total+=x.vol;}
  const imbalance=signed/Math.max(total,1e-12);
  return imbalance>.18?"LONG":imbalance<-.18?"SHORT":"WAIT";
}
function engineLiquidity(c){
  const last=c.at(-1),prior=c.slice(-13,-1),high=Math.max(...prior.map(x=>x.high)),low=Math.min(...prior.map(x=>x.low)),a=atr(c);
  const sweptLow=last.low<low,reclaimedLow=sweptLow&&last.close>low;
  const sweptHigh=last.high>high,reclaimedHigh=sweptHigh&&last.close<high;
  if(reclaimedLow&&last.close>last.open&&bodyRatio(last)>.25&&a>0)return "LONG";
  if(reclaimedHigh&&last.close<last.open&&bodyRatio(last)>.25&&a>0)return "SHORT";
  return "WAIT";
}
function engineSMC(c){
  const last=c.at(-1),prior=c.slice(-16,-1),high=Math.max(...prior.map(x=>x.high)),low=Math.min(...prior.map(x=>x.low)),a=atr(c);
  const displacement=a?Math.abs(last.close-last.open)/a:0;
  if(a&&last.close>high&&last.close>last.open&&displacement>.45)return "LONG";
  if(a&&last.close<low&&last.close<last.open&&displacement>.45)return "SHORT";
  return "WAIT";
}
function engineTrend(c4,c1,c15){
  const states=[c4,c1,c15].map(c=>{const z=appInd(c);return z.close>z.ema20&&z.ema20>z.ema50?"LONG":z.close<z.ema20&&z.ema20<z.ema50?"SHORT":"WAIT";});
  const longs=states.filter(x=>x==="LONG").length,shorts=states.filter(x=>x==="SHORT").length;
  if(longs>=2&&shorts===0)return "LONG";
  if(shorts>=2&&longs===0)return "SHORT";
  return "WAIT";
}
function engineScalp(c5,c15){
  const a=appInd(c5),b=appInd(c15);
  if(!a.ema9||!a.ema20||!b.ema20||c5.length<4)return "WAIT";
  const momentum=a.close-c5.at(-4).close;
  const emaBull=a.ema9>a.ema20,emaBear=a.ema9<a.ema20;
  const momentumBull=momentum>0,momentumBear=momentum<0;
  const price15Bull=b.close>b.ema20,price15Bear=b.close<b.ema20;
  if(emaBull&&momentumBull&&price15Bull)return "LONG";
  if(emaBear&&momentumBear&&price15Bear)return "SHORT";
  return "WAIT";
}
const ENGINE_META={
  WHALE:{name:"Whale Tracker",timeframe:"15m",role:"حجم غیرعادی و جهت بسته‌شدن کندل"},
  FLOW:{name:"Order Flow",timeframe:"5m",role:"عدم‌تعادل فشار خرید و فروش"},
  LIQ:{name:"Liquidity Hunter",timeframe:"15m",role:"شکار نقدینگی و بازپس‌گیری سطح"},
  SMC:{name:"Smart Money / ICT",timeframe:"15m",role:"شکست ساختار و جابه‌جایی"},
  TREND:{name:"Trend Hunter",timeframe:"4h/1h/15m",role:"هم‌راستایی چندتایم‌فریمی"},
  SCALP:{name:"Precision Scalper",timeframe:"5m/15m",role:"تأیید مومنتوم و EMA؛ در اپ موتور خانواده مستقل نیست"}
};
const ENGINE_IDS=Object.keys(ENGINE_META);
function simulateIndependent(trade,candles,startIndex,d){
  const end=Math.min(candles.length-1,startIndex+MAX_HOLD_BARS);
  let tp1Hit=false,exitPrice=null,outcome="",exitIndex=end;
  for(let i=startIndex;i<=end;i++){
    const c=candles[i],slHit=d==="LONG"?c.low<=trade.sl:c.high>=trade.sl;
    const oneHit=d==="LONG"?c.high>=trade.tp1:c.low<=trade.tp1;
    const twoHit=d==="LONG"?c.high>=trade.tp2:c.low<=trade.tp2;
    if(slHit){
      exitPrice=trade.sl;outcome=tp1Hit?"TP1_THEN_SL":"SL";exitIndex=i;break;
    }
    if(twoHit){
      tp1Hit=true;exitPrice=trade.tp2;outcome="TP2";exitIndex=i;break;
    }
    if(oneHit)tp1Hit=true;
  }
  if(exitPrice===null){exitPrice=candles[end].close;outcome=tp1Hit?"TP1_ONLY_TIME":"TIME";exitIndex=end;}
  const sign=d==="LONG"?1:-1;
  let gross,weightedExit;
  if(outcome==="TP2"){gross=.5*(trade.tp1-trade.entry)*sign/trade.entry+.5*(trade.tp2-trade.entry)*sign/trade.entry;weightedExit=.5*trade.tp1+.5*trade.tp2;}
  else if(outcome==="TP1_THEN_SL"){gross=.5*(trade.tp1-trade.entry)*sign/trade.entry+.5*(trade.sl-trade.entry)*sign/trade.entry;weightedExit=.5*trade.tp1+.5*trade.sl;}
  else if(outcome==="TP1_ONLY_TIME"){gross=.5*(trade.tp1-trade.entry)*sign/trade.entry+.5*(exitPrice-trade.entry)*sign/trade.entry;weightedExit=.5*trade.tp1+.5*exitPrice;}
  else {gross=(exitPrice-trade.entry)*sign/trade.entry;weightedExit=exitPrice;}
  const cost=(FEE+SLIPPAGE)*(1+weightedExit/trade.entry);
  return {pnl:gross-cost,outcome,exitIndex,holdBars:exitIndex-startIndex,tp1Hit,tp2Hit:outcome==="TP2",slHit:outcome==="SL"||outcome==="TP1_THEN_SL"};
}
function engineStats(trades){
  const n=trades.length,wins=trades.filter(t=>t.pnl>0).length,losses=trades.filter(t=>t.pnl<0).length,be=n-wins-losses;
  const grossWin=trades.filter(t=>t.pnl>0).reduce((a,t)=>a+t.pnl,0),grossLoss=trades.filter(t=>t.pnl<0).reduce((a,t)=>a+Math.abs(t.pnl),0);
  const exits={};for(const t of trades)exits[t.outcome]=(exits[t.outcome]||0)+1;
  const tp1=trades.filter(t=>t.tp1Hit).length,tp2=trades.filter(t=>t.tp2Hit).length,sl=trades.filter(t=>t.slHit).length;
  return {trades:n,wins,losses,breakeven:be,winRatePct:n?+(wins/n*100).toFixed(2):0,lossRatePct:n?+(losses/n*100).toFixed(2):0,
    tp1Hits:tp1,tp1HitRatePct:n?+(tp1/n*100).toFixed(2):0,tp2Hits:tp2,tp2HitRatePct:n?+(tp2/n*100).toFixed(2):0,
    slHits:sl,slHitRatePct:n?+(sl/n*100).toFixed(2):0,tp1ThenSl:exits.TP1_THEN_SL||0,
    profitFactor:grossLoss?+(grossWin/grossLoss).toFixed(3):grossWin?null:0,
    netReturnPct:+(trades.reduce((a,t)=>a+t.pnl,0)*100).toFixed(2),
    avgTradePct:n?+(trades.reduce((a,t)=>a+t.pnl,0)/n*100).toFixed(3):0,
    avgHoldHours:n?+(trades.reduce((a,t)=>a+t.holdBars,0)*5/60/n).toFixed(2):0,exitCounts:exits};
}
function runOneEngine(symbol,c5,c15,c1,c4,engineId){
  const trades=[],signals=[],diagnostics={barsChecked:0,waitVotes:0,longVotes:0,shortVotes:0,blockedWhileTradeOpen:0,insufficientHistory:0};
  let lastExit=-1;
  for(let i=140;i<c5.length-1;i++){
    const bar=c5[i],decisionEnd=bar.time+300000;
    const j15=countClosed(c15,decisionEnd,900000),j1=countClosed(c1,decisionEnd,3600000),j4=countClosed(c4,decisionEnd,14400000);
    if(j15<55||j1<55||j4<55){diagnostics.insufficientHistory++;continue;}
    const is15mClose=decisionEnd%900000===0;
    if(["WHALE","LIQ","SMC","TREND"].includes(engineId)&&!is15mClose)continue;
    const s15=c15.slice(Math.max(0,j15-140),j15),s1=c1.slice(Math.max(0,j1-140),j1),s4=c4.slice(Math.max(0,j4-140),j4),s5=c5.slice(Math.max(0,i-139),i+1);
    diagnostics.barsChecked++;
    let d="WAIT";
    if(engineId==="WHALE")d=engineWhale(s15);
    else if(engineId==="FLOW")d=engineFlow(s5);
    else if(engineId==="LIQ")d=engineLiquidity(s15);
    else if(engineId==="SMC")d=engineSMC(s15);
    else if(engineId==="TREND")d=engineTrend(s4,s1,s15);
    else if(engineId==="SCALP")d=engineScalp(s5,s15);
    if(d==="WAIT"){diagnostics.waitVotes++;continue;}
    if(d==="LONG")diagnostics.longVotes++;else diagnostics.shortVotes++;
    const signal={symbol,engine:engineId,direction:d,signalTime:new Date(decisionEnd).toISOString()};
    signals.push(signal);
    const entryIndex=i+1;
    if(entryIndex<=lastExit){diagnostics.blockedWhileTradeOpen++;continue;}
    const entry=c5[entryIndex].open,atr15=atr(s15);
    if(!(entry>0&&atr15>0))continue;
    const stopDistance=Math.max(atr15*1.5,entry*.002);
    const sl=d==="LONG"?entry-stopDistance:entry+stopDistance;
    const tp1=d==="LONG"?entry+stopDistance:entry-stopDistance;
    const tp2=d==="LONG"?entry+2*stopDistance:entry-2*stopDistance;
    const trade={entry,sl,tp1,tp2};
    const result=simulateIndependent(trade,c5,entryIndex,d);
    trades.push({...signal,entryTime:new Date(c5[entryIndex].time).toISOString(),entry,sl,tp1,tp2,
      pnl:result.pnl,outcome:result.outcome,tp1Hit:result.tp1Hit,tp2Hit:result.tp2Hit,slHit:result.slHit,holdBars:result.holdBars});
    lastExit=result.exitIndex;
  }
  return {diagnostics,stats:engineStats(trades),trades,signals};
}


function familyDirection(ids, signalMaps, key){
  const directions=ids.map(id=>signalMaps[id].get(key)||"WAIT");
  const hasLong=directions.includes("LONG"),hasShort=directions.includes("SHORT");
  if(hasLong&&hasShort)return "CONFLICT";
  if(hasLong)return "LONG";
  if(hasShort)return "SHORT";
  return "WAIT";
}
function runFamilyConsensus(symbol,c5,c15,c1,c4,engineResults){
  const signalMaps={};
  for(const id of ENGINE_IDS) signalMaps[id]=new Map((engineResults[id]?.signals||[]).map(x=>[x.signalTime,x.direction]));
  const defs={FAMILY_2OF3:"2 of 3 families",FAMILY_2OF3_TREND:"2 of 3 + trend alignment",FAMILY_3OF3_TREND:"3 of 3 + trend alignment"};
  const states={};
  for(const [id,label] of Object.entries(defs)) states[id]={label,trades:[],signals:[],diagnostics:{barsChecked:0,eligible:0,conflicts:0,blockedWhileTradeOpen:0,trendMisaligned:0},lastExit:-1};
  for(let i=140;i<c5.length-1;i++){
    const decisionEnd=c5[i].time+300000;
    if(decisionEnd%900000!==0)continue;
    const j15=countClosed(c15,decisionEnd,900000),j1=countClosed(c1,decisionEnd,3600000),j4=countClosed(c4,decisionEnd,14400000);
    if(j15<55||j1<55||j4<55)continue;
    const key=new Date(decisionEnd).toISOString();
    const familyVotes={
      VOLUME:familyDirection(["WHALE","FLOW"],signalMaps,key),
      STRUCTURE:familyDirection(["LIQ","SMC"],signalMaps,key),
      TREND:signalMaps.TREND.get(key)||"WAIT"
    };
    const directional=Object.values(familyVotes).filter(x=>x==="LONG"||x==="SHORT");
    const longs=directional.filter(x=>x==="LONG").length,shorts=directional.filter(x=>x==="SHORT").length;
    const conflict=Object.values(familyVotes).includes("CONFLICT")||(longs>0&&shorts>0);
    const familyCount=Math.max(longs,shorts);
    const direction=conflict||longs===shorts?"WAIT":longs>shorts?"LONG":"SHORT";
    const trendAligned=direction!=="WAIT"&&familyVotes.TREND===direction;
    const s15=c15.slice(Math.max(0,j15-140),j15);
    const entryIndex=i+1,entry=c5[entryIndex]?.open,atr15=atr(s15);
    for(const [id,state] of Object.entries(states)){
      state.diagnostics.barsChecked++;
      if(conflict){state.diagnostics.conflicts++;continue;}
      const twoOfThree=direction!=="WAIT"&&familyCount>=2;
      const threeOfThree=direction!=="WAIT"&&familyCount===3;
      let eligible=false;
      if(id==="FAMILY_2OF3")eligible=twoOfThree;
      if(id==="FAMILY_2OF3_TREND")eligible=twoOfThree&&trendAligned;
      if(id==="FAMILY_3OF3_TREND")eligible=threeOfThree&&trendAligned;
      if(!eligible){
        if(twoOfThree&&!trendAligned&&id!=="FAMILY_2OF3")state.diagnostics.trendMisaligned++;
        continue;
      }
      state.diagnostics.eligible++;
      const signal={symbol,engine:id,direction,signalTime:key,familyVotes:{...familyVotes},familyCount,trendAligned};
      state.signals.push(signal);
      if(entryIndex<=state.lastExit){state.diagnostics.blockedWhileTradeOpen++;continue;}
      if(!(entry>0&&atr15>0))continue;
      const stopDistance=Math.max(atr15*1.5,entry*.002);
      const sl=direction==="LONG"?entry-stopDistance:entry+stopDistance;
      const tp1=direction==="LONG"?entry+stopDistance:entry-stopDistance;
      const tp2=direction==="LONG"?entry+2*stopDistance:entry-2*stopDistance;
      const result=simulateIndependent({entry,sl,tp1,tp2},c5,entryIndex,direction);
      state.trades.push({...signal,entryTime:new Date(c5[entryIndex].time).toISOString(),entry,sl,tp1,tp2,
        pnl:result.pnl,outcome:result.outcome,tp1Hit:result.tp1Hit,tp2Hit:result.tp2Hit,slHit:result.slHit,holdBars:result.holdBars});
      state.lastExit=result.exitIndex;
    }
  }
  const out={};
  for(const [id,state] of Object.entries(states)) out[id]={label:state.label,diagnostics:state.diagnostics,...engineStats(state.trades),rawConsensusSignals:state.signals.length,trades:state.trades,signals:state.signals};
  return out;
}

function upperBound(arr, maxEnd) {
  let lo=0,hi=arr.length;
  while(lo<hi){const mid=(lo+hi)>>1;if(arr[mid].time+({900:900000,3600:3600000,14400:14400000}[arr[mid].tf]||0)<=maxEnd)lo=mid+1;else hi=mid;}
  return lo;
}
// Candle arrays are already closed; find bars whose close timestamp is <= the decision time.
function countClosed(arr, decisionEnd, durationMs) {
  let lo=0,hi=arr.length;
  while(lo<hi){const m=(lo+hi)>>1;if(arr[m].time+durationMs<=decisionEnd)lo=m+1;else hi=m;}
  return lo;
}

async function main(){
  const report={experiment:"FAMILY_CONSENSUS_60D_REPLAY",version:1,createdAt:new Date().toISOString(),periodDays:DAYS,
    start:new Date(START*1000).toISOString(),end:new Date(END*1000).toISOString(),symbols:SYMBOLS,
    universeSelection:{method:"fixed_predeclared_symbol_list",symbols:SYMBOLS},
    engineDefinitions:ENGINE_META,
    assumptions:{
      signalRules:"Each of the six engine vote functions is independently reconstructed from the deployed data-quality-fix/index.html source. Family consensus and minimum trend-strength gate are intentionally not applied, so this measures each engine's standalone directional contribution.",
      cadence:"WHALE/LIQ/SMC/TREND evaluated once per newly closed 15m bar; FLOW/SCALP evaluated on each newly closed 5m bar. Entry is the next 5m candle open.",
      risk:"Common comparison model for all engines: stop distance=max(1.5 x closed 15m ATR, 0.20% of entry); TP1=1R, TP2=2R; 50% position at TP1 and 50% at TP2/final exit; maximum hold 48h.",
      feePerSidePct:.06,slippagePerSidePct:.02,
      sameCandle:"If SL and a target are both touched in one candle, SL is assumed first. If TP1 was already reached, then the remaining half is stopped.",
      pnl:"Unlevered percentage return after estimated entry and weighted exit fee/slippage; no leverage applied."
    },
    results:[],aggregate:{engines:{},families:{}},completedSymbols:0,failedSymbols:0,status:"running",
    limitations:[
      "Family consensus is replayed separately from standalone engines. Variants compare 2-of-3, 2-of-3 with trend alignment, and 3-of-3 with trend alignment. The trend-strength score, 4/5/6-bar breakout, 0.20 ATR body, Limit fill, and full reward/risk gate are not applied.",
      "SCALP is an entry-confirmation engine in the live app and does not count as an independent evidence family; its standalone result is diagnostic only.",
      "The six functions are reconstructed from the deployed browser source, not executed byte-for-byte from the browser app. Candle aggregation from 5m data may differ slightly from MEXC's native higher-timeframe candles.",
      "Signals are evaluated only on fully closed candles; execution is approximated at the next 5m candle open. Historical limit-order fills and spread cannot be reconstructed exactly.",
      "The fixed 40-symbol universe reduces today's-mover selection bias but still has survivorship/universe-selection bias and is not point-in-time all-contract replay.",
      "Family strategies are isolated one-trade-at-a-time per symbol and strategy. Aggregate returns are diagnostic, not a portfolio backtest and do not model capital allocation, leverage, liquidation, funding, or correlated exposure."
    ]};
  for(const symbol of SYMBOLS){
    try{
      console.log("Downloading",symbol);
      const c5=await loadHistory(symbol);
      if(c5.length<300)throw new Error("Insufficient 5m history: "+c5.length+" candles");
      const c15=aggregate(c5,900),c1=aggregate(c5,3600),c4=aggregate(c5,14400);
      const engines={};
      for(const id of ENGINE_IDS){
        const r=runOneEngine(symbol,c5,c15,c1,c4,id);
        engines[id]={diagnostics:r.diagnostics,...r.stats,rawDirectionalSignals:r.signals.length,
          rawLongVotes:r.diagnostics.longVotes,rawShortVotes:r.diagnostics.shortVotes,trades:r.trades,signals:r.signals};
        console.log("Finished",symbol,id,"trades",r.stats.trades,"winRate",r.stats.winRatePct,"PF",r.stats.profitFactor);
      }
      const families=runFamilyConsensus(symbol,c5,c15,c1,c4,engines);
      for(const [id,r] of Object.entries(families)) console.log("Finished",symbol,id,"trades",r.trades,"winRate",r.winRatePct,"PF",r.profitFactor);
      report.results.push({symbol,candles5m:c5.length,firstCandle:new Date(c5[0].time).toISOString(),lastCandle:new Date(c5.at(-1).time).toISOString(),engines,families});
    }catch(e){report.results.push({symbol,error:String(e?.message||e)});console.error("Failed",symbol,e.message);}
  }
  const valid=report.results.filter(x=>!x.error);
  for(const id of ENGINE_IDS){
    const trades=valid.flatMap(x=>x.engines[id].trades).sort((a,b)=>a.entryTime.localeCompare(b.entryTime));
    report.aggregate.engines[id]={...engineStats(trades),
      rawDirectionalSignals:valid.reduce((a,x)=>a+x.engines[id].rawDirectionalSignals,0),
      rawLongVotes:valid.reduce((a,x)=>a+x.engines[id].rawLongVotes,0),
      rawShortVotes:valid.reduce((a,x)=>a+x.engines[id].rawShortVotes,0),
      long:engineStats(trades.filter(t=>t.direction==="LONG")),
      short:engineStats(trades.filter(t=>t.direction==="SHORT")),
      symbolsWithRawSignals:valid.filter(x=>x.engines[id].rawDirectionalSignals>0).length,
      rawDirectionalVotes:valid.reduce((a,x)=>a+x.engines[id].diagnostics.longVotes+x.engines[id].diagnostics.shortVotes,0),
      blockedWhileTradeOpen:valid.reduce((a,x)=>a+x.engines[id].diagnostics.blockedWhileTradeOpen,0)};
  }
  for(const id of Object.keys(valid.find(x=>x.families)?.families||{})){
    const trades=valid.flatMap(x=>x.families[id].trades).sort((a,b)=>a.entryTime.localeCompare(b.entryTime));
    report.aggregate.families[id]={...engineStats(trades),rawConsensusSignals:valid.reduce((a,x)=>a+x.families[id].rawConsensusSignals,0),
      eligible:valid.reduce((a,x)=>a+x.families[id].diagnostics.eligible,0),
      conflicts:valid.reduce((a,x)=>a+x.families[id].diagnostics.conflicts,0),
      trendMisaligned:valid.reduce((a,x)=>a+x.families[id].diagnostics.trendMisaligned,0),
      blockedWhileTradeOpen:valid.reduce((a,x)=>a+x.families[id].diagnostics.blockedWhileTradeOpen,0)};
  }
  report.completedSymbols=valid.length;
  report.failedSymbols=report.results.length-valid.length;
  report.status=valid.length?"completed":"failed";
  fs.writeFileSync(process.env.OUTPUT_FILE||"six-engine-backtest.json",JSON.stringify(report,null,2)+"\n");
}
main().catch(e=>{console.error(e);process.exitCode=1;});
