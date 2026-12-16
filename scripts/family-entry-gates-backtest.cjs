#!/usr/bin/env node
"use strict";

/*
 * Independent 60-day standalone performance study of all six live engine votes.
 * This does NOT modify or invoke the live scanner and never places orders. It independently tests the six engine votes against subsequent price action.
 */
const fs = require("node:fs");

const WORKER = (process.env.WORKER_URL || "https://shakil.m1358613m.workers.dev").replace(/\/$/, "");
const API = "https://contract.mexc.com/api/v1/contract";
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
const TF_SECONDS = { Min5:300, Min15:900, Min60:3600, Hour4:14400 };
const TF_ORDER = ["Min5","Min15","Min60","Hour4"];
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
async function getChunk(symbol, interval, from, to) {
  const url = API + "/kline/" + encodeURIComponent(symbol) +
    "?interval=" + encodeURIComponent(interval) + "&start=" + from + "&end=" + to;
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
async function loadHistory(symbol, interval) {
  const seconds = TF_SECONDS[interval];
  if (!seconds) throw new Error("Unsupported native MEXC interval: " + interval);
  const all = new Map();
  // Keep 140 native bars before the measured window so EMA/ATR warm-up matches
  // the live scanner's 140-candle request at every historical decision point.
  const fromStart = START - seconds * 140;
  const chunkSeconds = CHUNK_BARS * seconds;
  for (let from = fromStart; from < END; from += chunkSeconds) {
    const part = await getChunk(symbol, interval, from, Math.min(END, from + chunkSeconds));
    for (const c of part) {
      const openSeconds = c.time / 1000;
      if (openSeconds >= fromStart && openSeconds < END) all.set(c.time, c);
    }
  }
  const endMs = END * 1000;
  return [...all.values()]
    .filter(c => c.time + seconds * 1000 <= endMs)
    .sort((a,b) => a.time-b.time);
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
      const trade={entry,sl,tp1,tp2};
      const result=simulateIndependent(trade,c5,entryIndex,direction);
      const features=lossDiagnosticFeatures(direction,c5.slice(0,i+1),s15,
        c1.slice(0,j1),c4.slice(0,j4));
      const be=simulateExitVariant(trade,c5,entryIndex,direction,"BE_AFTER_TP1");
      const tp1Full=simulateExitVariant(trade,c5,entryIndex,direction,"TP1_FULL_EXIT");
      state.trades.push({...signal,entryTime:new Date(c5[entryIndex].time).toISOString(),entry,sl,tp1,tp2,
        features,exitVariants:{
          BE_AFTER_TP1:{pnl:be.pnl,outcome:be.outcome,holdBars:be.holdBars},
          TP1_FULL_EXIT:{pnl:tp1Full.pnl,outcome:tp1Full.outcome,holdBars:tp1Full.holdBars}
        },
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



function liveTrendStrength(direction,c4,c1,c15){
  const states=[c4,c1,c15].map(c=>{
    const z=indicators(c);
    return z.close>z.ema20&&z.ema20>z.ema50?"LONG":
      z.close<z.ema20&&z.ema20<z.ema50?"SHORT":"WAIT";
  });
  const longs=states.filter(x=>x==="LONG").length;
  const shorts=states.filter(x=>x==="SHORT").length;
  const trendDirection=longs>=2&&shorts===0?"LONG":shorts>=2&&longs===0?"SHORT":"WAIT";
  const alignedCount=direction==="LONG"?longs:shorts;
  const z=indicators(c15);
  if(!z.ema20||!z.ema50||!z.ema20prev||!z.atr||z.atr<=0)return {direction:trendDirection,score:0,states};
  let score=0;
  if(trendDirection===direction)score+=50;
  score+=Math.min(20,alignedCount*10);
  const separation=Math.abs(z.ema20-z.ema50)/Math.max(z.atr,1e-12);
  score+=Math.min(15,separation*8);
  const slope=z.ema20-z.ema20prev;
  if((direction==="LONG"&&slope>0)||(direction==="SHORT"&&slope<0))score+=5;
  if(direction==="LONG"&&z.rsi>50&&z.rsi<75)score+=10;
  if(direction==="SHORT"&&z.rsi<50&&z.rsi>25)score+=10;
  return {direction:trendDirection,score:Math.max(0,Math.min(100,Math.round(score))),states};
}


function atrWithPeriod(c,period=14){
  if(c.length<period+1)return 0;
  const tr=[];
  for(let i=1;i<c.length;i++)tr.push(Math.max(c[i].high-c[i].low,Math.abs(c[i].high-c[i-1].close),Math.abs(c[i].low-c[i-1].close)));
  return average(tr.slice(-period));
}
function lossDiagnosticFeatures(direction,c5,c15,c1,c4){
  const z15=appInd(c15),z1=appInd(c1),z4=appInd(c4);
  const trend=liveTrendStrength(direction,c4,c1,c15);
  const states=[z4,z1,z15].map(z=>z.close>z.ema20&&z.ema20>z.ema50?"UP":
    z.close<z.ema20&&z.ema20<z.ema50?"DOWN":"MIXED");
  const ups=states.filter(x=>x==="UP").length,downs=states.filter(x=>x==="DOWN").length;
  const regime=ups>=2&&downs===0?"TREND_UP":downs>=2&&ups===0?"TREND_DOWN":"MIXED_RANGE";
  const a14=atrWithPeriod(c15,14),a50=atrWithPeriod(c15,50);
  const volRatio=a50>0?a14/a50:null;
  const volatility=volRatio===null?"UNKNOWN":volRatio>=1.25?"HIGH":volRatio<=.80?"LOW":"NORMAL";
  const close=z15.close||c15.at(-1)?.close||0;
  return {
    marketRegime:regime,volatilityRegime:volatility,atr15Pct:close>0?a14/close*100:null,
    atr14To50Ratio:volRatio,trendScore:trend.score,trendDirection:trend.direction,
    alignedTimeframes:states.filter(x=>x===(direction==="LONG"?"UP":"DOWN")).length,
    emaSeparationATR:z15.atr>0?Math.abs(z15.ema20-z15.ema50)/z15.atr:null,
    rsi15:z15.rsi,ema1hDirection:states[1],ema4hDirection:states[0],
    signalDirection:direction
  };
}
function simulateExitVariant(trade,candles,startIndex,d,mode){
  const end=Math.min(candles.length-1,startIndex+MAX_HOLD_BARS);
  let tp1Hit=false,exitPrice=null,outcome="",exitIndex=end,weightedExit=0,gross=0;
  const sign=d==="LONG"?1:-1;
  for(let i=startIndex;i<=end;i++){
    const c=candles[i],slHit=d==="LONG"?c.low<=trade.sl:c.high>=trade.sl;
    const oneHit=d==="LONG"?c.high>=trade.tp1:c.low<=trade.tp1;
    const twoHit=d==="LONG"?c.high>=trade.tp2:c.low<=trade.tp2;
    if(mode==="TP1_FULL_EXIT"){
      if(slHit){exitPrice=trade.sl;outcome="SL";exitIndex=i;break;}
      if(oneHit){exitPrice=trade.tp1;outcome="TP1_FULL";exitIndex=i;break;}
      continue;
    }
    if(!tp1Hit){
      if(slHit){exitPrice=trade.sl;outcome="SL";exitIndex=i;break;}
      if(oneHit){tp1Hit=true;continue;}
    }else{
      const beHit=d==="LONG"?c.low<=trade.entry:c.high>=trade.entry;
      if(beHit){exitPrice=trade.entry;outcome="TP1_THEN_BE";exitIndex=i;break;}
      if(twoHit){exitPrice=trade.tp2;outcome="TP2";exitIndex=i;break;}
    }
  }
  if(mode==="TP1_FULL_EXIT"&&exitPrice!==null){
    gross=(exitPrice-trade.entry)*sign/trade.entry;weightedExit=exitPrice;
  }else if(exitPrice===null&&tp1Hit){
    exitPrice=candles[end].close;outcome="TP1_ONLY_TIME";exitIndex=end;
    gross=.5*(trade.tp1-trade.entry)*sign/trade.entry+.5*(exitPrice-trade.entry)*sign/trade.entry;
    weightedExit=.5*trade.tp1+.5*exitPrice;
  }else if(exitPrice===null){
    exitPrice=candles[end].close;outcome="TIME";exitIndex=end;
    gross=(exitPrice-trade.entry)*sign/trade.entry;weightedExit=exitPrice;
  }else if(outcome==="TP2"){
    gross=.5*(trade.tp1-trade.entry)*sign/trade.entry+.5*(trade.tp2-trade.entry)*sign/trade.entry;
    weightedExit=.5*trade.tp1+.5*trade.tp2;
  }else if(outcome==="TP1_THEN_BE"){
    gross=.5*(trade.tp1-trade.entry)*sign/trade.entry;
    weightedExit=.5*trade.tp1+.5*trade.entry;
  }else{
    gross=(exitPrice-trade.entry)*sign/trade.entry;weightedExit=exitPrice;
  }
  const cost=(FEE+SLIPPAGE)*(1+weightedExit/trade.entry);
  return {pnl:gross-cost,outcome,exitIndex,holdBars:exitIndex-startIndex,
    tp1Hit:mode==="TP1_FULL_EXIT"?outcome==="TP1_FULL":tp1Hit||outcome==="TP2",
    tp2Hit:outcome==="TP2",slHit:outcome==="SL"};
}

function liveEntryMetrics(direction,c5,c15,marketPrice){
  if(c5.length<30)return {bodyPass:false,breakout:false,limitValid:false,rrAccepted:false,reason:"insufficient_5m"};
  const last=c5.at(-1),a=atr(c5);
  if(!(a>0))return {bodyPass:false,breakout:false,limitValid:false,rrAccepted:false,reason:"invalid_5m_atr"};
  // Exact live body/ATR and first passing 4/5/6 closed-candle breakout checks.
  const ratio=Math.abs(last.close-last.open)/a;
  const e20=ema(c5.map(x=>x.close),20).at(-1);
  const checks=[4,5,6].map(bars=>{
    const window=c5.slice(-(bars+1),-1);
    const high=Math.max(...window.map(x=>x.high)),low=Math.min(...window.map(x=>x.low));
    const level=direction==="LONG"?high:low;
    const passed=direction==="LONG"?last.close>high&&last.close>e20:
      direction==="SHORT"?last.close<low&&last.close<e20:false;
    return {bars,high,low,level,passed};
  });
  const selected=checks.find(x=>x.passed)||null;
  if(!selected)return {bodyRatio:ratio,bodyPass:ratio>=.20,breakout:false,limitValid:false,
    rrAccepted:false,checks,reason:"no_4_5_6_breakout"};
  const level=selected.level;
  const limitEntry=direction==="LONG"?level+a*.05:level-a*.05;
  const entryZone={low:level-a*.15,high:level+a*.15};
  const px=Number(marketPrice);
  const marketValid=Number.isFinite(px)&&px>0;
  const sideValid=marketValid&&(direction==="LONG"?px>limitEntry:direction==="SHORT"?px<limitEntry:false);
  const inside=marketValid&&(direction==="LONG"?px<=entryZone.high:direction==="SHORT"?px>=entryZone.low:false);
  const gapPct=marketValid?Math.abs(px-limitEntry)/px*100:Infinity;
  const distanceATR=marketValid?Math.abs(px-limitEntry)/a:Infinity;
  const limitReachable=sideValid&&inside&&distanceATR<=1.5;
  const limitValid=limitReachable&&gapPct<=.30;
  const a15=atr(c15);
  if(!(a15>0))return {bodyRatio:ratio,bodyPass:ratio>=.20,breakout:true,
    breakoutBars:selected.bars,limitEntry,marketPrice:px,limitValid:false,rrAccepted:false,
    checks,reason:"invalid_15m_atr"};
  const stopDistance=Math.max(a15*1.5,limitEntry*.002);
  const sl=direction==="LONG"?limitEntry-stopDistance:limitEntry+stopDistance;
  const tp1=direction==="LONG"?limitEntry+stopDistance:limitEntry-stopDistance;
  const tp2=direction==="LONG"?limitEntry+2*stopDistance:limitEntry-2*stopDistance;
  // Mirrors calculateNetRewardRisk() at the live default fee input (0.06% per side).
  const fee=.0006;
  const riskAfterFees=stopDistance+fee*(limitEntry+sl);
  const netReward1=stopDistance-fee*(limitEntry+tp1);
  const netReward2=2*stopDistance-fee*(limitEntry+tp2);
  const netRR=netReward2/Math.max(riskAfterFees,1e-12);
  const rrAccepted=netReward1>0&&netRR>=1.5;
  return {bodyRatio:ratio,bodyPass:ratio>=.20,breakout:true,breakoutBars:selected.bars,
    breakoutLevel:level,atr5:a,atr15:a15,limitEntry,entryZone,marketPrice:px,
    limitSideValid:sideValid,priceInsideEntryZone:inside,limitGapPct:gapPct,
    limitDistanceATR:distanceATR,limitReachable,limitValid,stopDistance,sl,tp1,tp2,
    netRRTP2:netRR,netReward1,rrAccepted,checks,
    marketPriceProxy:"last_closed_5m_close_not_historical_bid_ask"};
}
function runEntryGateVariants(symbol,c5,c15,c1,c4,familyResult){
  const candidates=new Map((familyResult?.FAMILY_2OF3?.signals||[]).map(x=>[x.signalTime,x]));
  const ids=["TREND_60_NEXT_OPEN","TRIGGER_NEXT_OPEN","LIMIT_FILL_6","NET_RR_1_5","SCALP_OPTIONAL"];
  const labels={
    TREND_60_NEXT_OPEN:"2/3 + live trend strength >=60; next 5m open",
    TRIGGER_NEXT_OPEN:"Trend gate + body >=0.20 ATR + closed 4/5/6 breakout; next 5m open",
    LIMIT_FILL_6:"Trigger gate + valid Limit (<=0.30%, <=1.5 ATR), fill within 6 bars",
    NET_RR_1_5:"Limit-fill gate + net TP2 reward/risk >=1.5",
    SCALP_OPTIONAL:"Full live gates + optional SCALP direction confirmation"
  };
  const states={};
  for(const id of ids)states[id]={label:labels[id],trades:[],diagnostics:{
    familyCandidates:0,trendAligned:0,trendStrengthPass:0,bodyPass:0,breakoutPass:0,
    limitPass:0,netRRPass:0,scalpAligned:0,unfilledWithin6Bars:0,
    blockedWhilePendingOrOpen:0,acceptedSignals:0
  },blockedUntil:-1};
  for(let i=140;i<c5.length-1;i++){
    const decisionEnd=c5[i].time+300000;
    if(decisionEnd%900000!==0)continue;
    const key=new Date(decisionEnd).toISOString();
    const candidate=candidates.get(key);
    if(!candidate)continue;
    const direction=candidate.direction;
    const stateTrend=liveTrendStrength(direction,c4.slice(0,countClosed(c4,decisionEnd,14400000)),
      c1.slice(0,countClosed(c1,decisionEnd,3600000)),
      c15.slice(0,countClosed(c15,decisionEnd,900000)));
    const trendAligned=candidate.familyVotes?.TREND===direction&&stateTrend.direction===direction;
    const trendPass=trendAligned&&stateTrend.score>=60;
    const s5=c5.slice(Math.max(0,i-139),i+1);
    const j15=countClosed(c15,decisionEnd,900000);
    const s15=c15.slice(Math.max(0,j15-140),j15);
    const marketPrice=c5[i].close;
    const entry=liveEntryMetrics(direction,s5,s15,marketPrice);
    const scalp=engineScalp(s5,s15);
    const scalpAligned=scalp===direction;
    const bodyPass=entry.bodyPass===true;
    const breakoutPass=entry.breakout===true;
    const triggerPass=bodyPass&&breakoutPass;
    const limitPass=triggerPass&&entry.limitValid===true;
    const rrPass=limitPass&&entry.rrAccepted===true;
    const gatePass={
      TREND_60_NEXT_OPEN:trendPass,
      TRIGGER_NEXT_OPEN:trendPass&&triggerPass,
      LIMIT_FILL_6:trendPass&&limitPass,
      NET_RR_1_5:trendPass&&rrPass,
      SCALP_OPTIONAL:trendPass&&rrPass&&scalpAligned
    };
    for(const id of ids){
      const st=states[id],d=st.diagnostics;
      d.familyCandidates++;
      if(trendAligned)d.trendAligned++;
      if(trendPass)d.trendStrengthPass++;
      if(bodyPass)d.bodyPass++;
      if(breakoutPass)d.breakoutPass++;
      if(limitPass)d.limitPass++;
      if(rrPass)d.netRRPass++;
      if(scalpAligned)d.scalpAligned++;
      if(!gatePass[id])continue;
      d.acceptedSignals++;
      const isLimit=id==="LIMIT_FILL_6"||id==="NET_RR_1_5"||id==="SCALP_OPTIONAL";
      const waitStart=i+1;
      if(waitStart<=st.blockedUntil){d.blockedWhilePendingOrOpen++;continue;}
      let entryIndex=waitStart,fillPrice;
      if(isLimit){
        fillPrice=entry.limitEntry;
        let found=-1;
        for(let k=waitStart;k<=Math.min(c5.length-1,i+6);k++){
          const hit=direction==="LONG"?c5[k].low<=fillPrice:c5[k].high>=fillPrice;
          if(hit){found=k;break;}
        }
        if(found<0){
          d.unfilledWithin6Bars++;
          st.blockedUntil=Math.min(c5.length-1,i+6);
          continue;
        }
        entryIndex=found;
      }else{
        fillPrice=c5[entryIndex]?.open;
      }
      if(!(fillPrice>0))continue;
      const atr15=atr(s15);
      if(!(atr15>0))continue;
      const stopDistance=Math.max(atr15*1.5,fillPrice*.002);
      const sl=direction==="LONG"?fillPrice-stopDistance:fillPrice+stopDistance;
      const tp1=direction==="LONG"?fillPrice+stopDistance:fillPrice-stopDistance;
      const tp2=direction==="LONG"?fillPrice+2*stopDistance:fillPrice-2*stopDistance;
      const result=simulateIndependent({entry:fillPrice,sl,tp1,tp2},c5,entryIndex,direction);
      st.trades.push({symbol,engine:id,direction,signalTime:key,entryTime:new Date(c5[entryIndex].time).toISOString(),
        entry:fillPrice,sl,tp1,tp2,limitEntry:isLimit?entry.limitEntry:null,
        breakoutBars:entry.breakoutBars??null,trendStrength:stateTrend.score,scalpDirection:scalp,
        netRRTP2:isLimit?entry.netRRTP2:null,limitGapPct:isLimit?entry.limitGapPct:null,
        pnl:result.pnl,outcome:result.outcome,tp1Hit:result.tp1Hit,tp2Hit:result.tp2Hit,
        slHit:result.slHit,holdBars:result.holdBars,fillModel:isLimit?"touch_within_6_closed_5m_bars":"next_5m_open"});
      st.blockedUntil=result.exitIndex;
    }
  }
  const out={};
  for(const [id,st] of Object.entries(states)){
    out[id]={label:st.label,diagnostics:st.diagnostics,...engineStats(st.trades),trades:st.trades};
  }
  return out;
}

function splitStats(trades, midpoint){
  const first=trades.filter(t=>Date.parse(t.entryTime)<midpoint);
  const second=trades.filter(t=>Date.parse(t.entryTime)>=midpoint);
  return {first30d:engineStats(first),second30d:engineStats(second)};
}

async function main(){
  const report={experiment:"FAMILY_ENTRY_GATES_LOSS_DIAGNOSTICS_60D_NATIVE_TF_REPLAY",version:3,createdAt:new Date().toISOString(),
    liveSourceBlobSha:"c01d48a43bd2d5a9fb8480b517e40079a0ae6fb5",
    researchBaseCommit:"9ed4c18b02c91bbd06e72db99ecaf934b224eab9",
    periodDays:DAYS,start:new Date(START*1000).toISOString(),end:new Date(END*1000).toISOString(),symbols:SYMBOLS,
    universeSelection:{method:"fixed_predeclared_symbol_list",symbols:SYMBOLS},
    assumptions:{
      familyRules:"VOLUME=WHALE/FLOW, STRUCTURE=LIQ/SMC, TREND=TREND; family votes follow the reconstructed deployed family logic. Conflicts block; minimum consensus is 2 of 3.",
      trendStrength:"Reconstructs deployed trendStrengthScore: +50 direction match, +10 per aligned higher timeframe capped at 20, EMA20/EMA50 separation contribution capped at 15, EMA20 slope +5, RSI band +10. Gate >=60.",
      trigger:"Uses the deployed 5m closed-candle entryConfirmation logic: body/ATR >=0.20; close beyond the first passing 4/5/6 candle high/low and beyond EMA20.",
      limit:"Uses deployed entryConfirmation formula: breakout level +/-0.05 ATR; direction-side check; price must also remain inside the +/-0.15 ATR entry zone; distance <=1.5 ATR; gap <=0.30%. Historical market price is proxied by the last closed 5m close because historical bid/ask snapshots are unavailable.",
      fill:"For limit variants, a limit touch in the next 6 closed 5m candles is treated as filled at the limit price; no touch means expired. This is a conservative simplified touch-fill model, not an exchange queue simulation.",
      risk:"Stop distance=max(1.5 x closed 15m ATR, 0.20% of entry); TP1=1R, TP2=2R; 50% at TP1 and 50% at TP2/final exit; max hold 48h.",
      feePerSidePct:.06,slippagePerSidePct:.02,netRewardRisk:"Live net TP2 RR gate uses 0.06% fee per side and minimum 1.5; simulated trade PnL also includes 0.02% per-side slippage.",
      scalp:"SCALP is OFF in the current production defaults, so it is not required in the core variant. SCALP_OPTIONAL is a separate diagnostic comparison only.",
      sameCandle:"If SL and a target are both touched in one candle, SL is assumed first. If TP1 was already reached, the remaining half is stopped.",
      pnl:"Unlevered percentage return after estimated entry and weighted exit fee/slippage; no leverage applied."
    },
    results:[],aggregate:{families:{},entryGates:{},lossDiagnostics:{}},completedSymbols:0,failedSymbols:0,status:"running",
    limitations:[
      "This is a research replay, not the live scanner. Indicator and decision functions are ported from the pinned deployed source; the scanner is not executed byte-for-byte and live API/ticker/depth freshness checks cannot be reproduced historically.",
      "Native MEXC contract candles are fetched independently for Min5, Min15, Min60 and Hour4; no higher-timeframe aggregation from 5m is used.",
      "Trend strength, family votes, trigger geometry, limit-zone checks, and TP/SL formulas are ported from the pinned deployed browser source. The historical market-price input remains a 5m-close proxy, not the live ticker ask/bid or timestamped order-book executable quote.",
      "Limit fills are simplified candle-touch fills within six 5m bars. Queue priority, partial fills, historical spread, timestamped bid/ask, and actual order-book liquidity are not available from this candle-only replay; a touch is not proof of an exchange fill.",
      "Fixed 40-symbol universe has survivorship/universe-selection bias and is not point-in-time all-contract replay.",
      "Each variant is isolated one-trade-at-a-time per symbol. Exit variants reuse the baseline FAMILY_2OF3 entry cohort to isolate exit effects; because changed exits can alter subsequent trade eligibility, this is not a full portfolio re-simulation. Regime groups are descriptive and thresholds are diagnostic, not production recommendations. Aggregate results are not portfolio returns; no leverage, funding, liquidation, capital allocation or correlated exposure."
    ]};
  for(const symbol of SYMBOLS){
    try{
      console.log("Downloading",symbol);
      const history={};
      // Fetch native MEXC contract klines for every timeframe used by the live scanner.
      for (const tf of TF_ORDER) {
        history[tf]=await loadHistory(symbol,tf);
        const minimum=tf==="Hour4"?150:300;
        if(history[tf].length<minimum)throw new Error("Insufficient native "+tf+" history: "+history[tf].length+" candles");
      }
      const c5=history.Min5,c15=history.Min15,c1=history.Min60,c4=history.Hour4;
      const engines={};
      for(const id of ENGINE_IDS){
        const r=runOneEngine(symbol,c5,c15,c1,c4,id);
        engines[id]={diagnostics:r.diagnostics,...r.stats,rawDirectionalSignals:r.signals.length,
          rawLongVotes:r.diagnostics.longVotes,rawShortVotes:r.diagnostics.shortVotes,trades:r.trades,signals:r.signals};
      }
      const families=runFamilyConsensus(symbol,c5,c15,c1,c4,engines);
      const entryGates=runEntryGateVariants(symbol,c5,c15,c1,c4,families);
      for(const [id,r] of Object.entries(entryGates))console.log("Finished",symbol,id,"trades",r.trades,"winRate",r.winRatePct,"PF",r.profitFactor);
      report.results.push({symbol,candles5m:c5.length,nativeCandles:{Min5:c5.length,Min15:c15.length,Min60:c1.length,Hour4:c4.length},
        firstCandle:new Date(c5[0].time).toISOString(),lastCandle:new Date(c5.at(-1).time).toISOString(),families,entryGates});
    }catch(e){report.results.push({symbol,error:String(e?.message||e)});console.error("Failed",symbol,e.message);}
  }
  const valid=report.results.filter(x=>!x.error);
  const midpoint=(START+END)/2*1000;
  for(const id of Object.keys(valid.find(x=>x.families)?.families||{})){
    const trades=valid.flatMap(x=>x.families[id].trades).sort((a,b)=>a.entryTime.localeCompare(b.entryTime));
    report.aggregate.families[id]={...engineStats(trades),rawConsensusSignals:valid.reduce((a,x)=>a+x.families[id].rawConsensusSignals,0),
      eligible:valid.reduce((a,x)=>a+x.families[id].diagnostics.eligible,0),
      conflicts:valid.reduce((a,x)=>a+x.families[id].diagnostics.conflicts,0),
      trendMisaligned:valid.reduce((a,x)=>a+x.families[id].diagnostics.trendMisaligned,0),
      blockedWhileTradeOpen:valid.reduce((a,x)=>a+x.families[id].diagnostics.blockedWhileTradeOpen,0)};
  }
  for(const id of Object.keys(valid.find(x=>x.entryGates)?.entryGates||{})){
    const trades=valid.flatMap(x=>x.entryGates[id].trades).sort((a,b)=>a.entryTime.localeCompare(b.entryTime));
    const diagKeys=Object.keys(valid.find(x=>x.entryGates)?.entryGates[id].diagnostics||{});
    const diagnostics=Object.fromEntries(diagKeys.map(k=>[k,valid.reduce((a,x)=>a+(x.entryGates[id].diagnostics[k]||0),0)]));
    report.aggregate.entryGates[id]={...engineStats(trades),...splitStats(trades,midpoint),diagnostics,
      symbolsWithTrades:valid.filter(x=>x.entryGates[id].trades.length>0).length,
      symbolsWithPFAbove1:valid.filter(x=>x.entryGates[id].profitFactor>1).length};
  }

  const baseTrades=valid.flatMap(x=>x.families?.FAMILY_2OF3?.trades||[]);
  const groupStats=(trades,keyFn)=>{
    const groups={};
    for(const t of trades){const k=keyFn(t);(groups[k]??=[]).push(t);}
    return Object.fromEntries(Object.entries(groups).map(([k,arr])=>[k,{
      ...engineStats(arr),
      beAfterTp1:engineStats(arr.map(t=>({pnl:t.exitVariants.BE_AFTER_TP1.pnl,outcome:t.exitVariants.BE_AFTER_TP1.outcome,holdBars:t.exitVariants.BE_AFTER_TP1.holdBars,tp1Hit:t.outcome==="TP2"||t.outcome==="TP1_THEN_SL"||t.outcome==="TP1_ONLY_TIME",tp2Hit:t.outcome==="TP2",slHit:t.outcome==="SL"||t.outcome==="TP1_THEN_SL"}))),
      tp1Full:engineStats(arr.map(t=>({pnl:t.exitVariants.TP1_FULL_EXIT.pnl,outcome:t.exitVariants.TP1_FULL_EXIT.outcome,holdBars:t.exitVariants.TP1_FULL_EXIT.holdBars,tp1Hit:t.exitVariants.TP1_FULL_EXIT.outcome==="TP1_FULL",tp2Hit:false,slHit:t.exitVariants.TP1_FULL_EXIT.outcome==="SL"})))
    }]));
  };
  report.aggregate.lossDiagnostics={
    note:"Same FAMILY_2OF3 signal/entry cohort is held fixed across exit variants and diagnostic groups. This isolates exit/selection effects; it is not a fully re-compounded portfolio replay because changed exits would alter later trade eligibility.",
    byDirection:groupStats(baseTrades,t=>t.direction),
    byMarketRegime:groupStats(baseTrades,t=>t.features?.marketRegime||"UNKNOWN"),
    byVolatilityRegime:groupStats(baseTrades,t=>t.features?.volatilityRegime||"UNKNOWN"),
    byTrendScore:groupStats(baseTrades,t=>{const x=t.features?.trendScore??0;return x<60?"<60":x<75?"60-74":"75+";}),
    byDirectionAndRegime:groupStats(baseTrades,t=>(t.direction||"UNKNOWN")+"_"+(t.features?.marketRegime||"UNKNOWN")),
    featureCoverage:{trades:baseTrades.length,withFeatures:baseTrades.filter(t=>t.features?.marketRegime&&t.features?.trendScore!==undefined).length}
  };

  report.completedSymbols=valid.length;
  report.failedSymbols=report.results.length-valid.length;
  report.status=valid.length?"completed":"failed";
  fs.writeFileSync(process.env.OUTPUT_FILE||"family-entry-gates-backtest.json",JSON.stringify(report,null,2)+"\n");
}
main().catch(e=>{console.error(e);process.exitCode=1;});
