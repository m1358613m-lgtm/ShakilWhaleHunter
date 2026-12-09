#!/usr/bin/env node
"use strict";

/*
 * Independent historical replay of the live balanced scanner signal rules.
 * This does NOT modify or invoke the live scanner and never places orders. It mirrors the live signal rules for historical analysis.
 * It replays the current 3-family consensus + trend-strength gate, then
 * compares the existing 12-candle breakout trigger with the EMA20 reclaim
 * trigger over the same historical 5m candles.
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
function direction(c) { const x=c.at(-1); return x.close>x.open?"LONG":x.close<x.open?"SHORT":"WAIT"; }
function closeLocation(c) { const x=c.at(-1); return (x.close-x.low)/Math.max(x.high-x.low,1e-12); }
function whale(c) {
  const x=c.at(-1), vr=x.vol/Math.max(average(c.slice(-21,-1).map(z=>z.vol)),1e-12), loc=closeLocation(c), body=bodyRatio(x), d=direction(c);
  if(vr>=1.65&&body>=.30&&d==="LONG"&&loc>.70)return "LONG";
  if(vr>=1.65&&body>=.30&&d==="SHORT"&&loc<.30)return "SHORT";
  return "WAIT";
}
function flow(c) {
  const recent=c.slice(-12); let signed=0,total=0;
  for(const x of recent){const loc=(x.close-x.low)/Math.max(x.high-x.low,1e-12);signed+=(loc*2-1)*x.vol;total+=x.vol;}
  const imbalance=signed/Math.max(total,1e-12);
  return imbalance>.18?"LONG":imbalance<-.18?"SHORT":"WAIT";
}
function liquidity(c) {
  const last=c.at(-1),prior=c.slice(-13,-1),high=Math.max(...prior.map(x=>x.high)),low=Math.min(...prior.map(x=>x.low));
  const sweptLow=last.low<low,reclaimedLow=sweptLow&&last.close>low;
  const sweptHigh=last.high>high,reclaimedHigh=sweptHigh&&last.close<high;
  if(reclaimedLow&&last.close>last.open&&bodyRatio(last)>.25&&atr(c)>0)return "LONG";
  if(reclaimedHigh&&last.close<last.open&&bodyRatio(last)>.25&&atr(c)>0)return "SHORT";
  return "WAIT";
}
function smc(c) {
  const last=c.at(-1),prior=c.slice(-16,-1),high=Math.max(...prior.map(x=>x.high)),low=Math.min(...prior.map(x=>x.low)),a=atr(c);
  const disp=a?Math.abs(last.close-last.open)/a:0;
  if(a&&last.close>high&&last.close>last.open&&disp>.45)return "LONG";
  if(a&&last.close<low&&last.close<last.open&&disp>.45)return "SHORT";
  return "WAIT";
}
function trend(c4,c1,c15) {
  const states=[c4,c1,c15].map(c=>{const z=indicators(c);return z.close>z.ema20&&z.ema20>z.ema50?"LONG":z.close<z.ema20&&z.ema20<z.ema50?"SHORT":"WAIT";});
  const longs=states.filter(x=>x==="LONG").length, shorts=states.filter(x=>x==="SHORT").length;
  if(longs>=2&&shorts===0)return {direction:"LONG",longs,shorts};
  if(shorts>=2&&longs===0)return {direction:"SHORT",longs,shorts};
  return {direction:"WAIT",longs,shorts};
}
function strengthScore(t,i,d) {
  if(!d||d==="WAIT")return 0;
  const aligned=d==="LONG"?t.longs:t.shorts;
  let score=0;
  if(t.direction===d)score+=50;
  score+=Math.min(20,aligned*10);
  score+=Math.min(15,Math.abs(i.ema20-i.ema50)/Math.max(i.atr,1e-12)*8);
  const slope=i.ema20-i.ema20prev;
  if((d==="LONG"&&slope>0)||(d==="SHORT"&&slope<0))score+=5;
  if(d==="LONG"&&i.rsi>50&&i.rsi<75)score+=10;
  if(d==="SHORT"&&i.rsi<50&&i.rsi>25)score+=10;
  return Math.max(0,Math.min(100,Math.round(score)));
}
function familyVote(a,b) {
  if(a==="LONG"&&b==="SHORT"||a==="SHORT"&&b==="LONG")return "CONFLICT";
  if(a==="LONG"||b==="LONG")return "LONG";
  if(a==="SHORT"||b==="SHORT")return "SHORT";
  return "WAIT";
}
function consensusAt(c5,c15,c1,c4) {
  const v=whale(c15), f=flow(c5), l=liquidity(c15), s=smc(c15), t=trend(c4,c1,c15);
  const families=[familyVote(v,f),familyVote(l,s),t.direction];
  const longs=families.filter(x=>x==="LONG").length, shorts=families.filter(x=>x==="SHORT").length;
  if(families.includes("CONFLICT") || (longs&&shorts))return null;
  const d=longs>shorts?"LONG":shorts>longs?"SHORT":"WAIT";
  if(d==="WAIT"||Math.max(longs,shorts)<2||t.direction!==d)return null;
  const strength=strengthScore(t,indicators(c15),d);
  if(strength<60)return null;
  return {direction:d,strength,families};
}
function entrySignal(method, d, c5, c15) {
  const last=c5.at(-1), prior=c5.slice(-13,-1), a=atr(c5);
  if(!a||c5.length<30||c15.length<50)return null;
  const ratio=Math.abs(last.close-last.open)/a;
  if(ratio<.25)return null;
  const closeValues=c5.map(x=>x.close), e20s=ema(closeValues,20), e20=e20s.at(-1);
  const high=Math.max(...prior.map(x=>x.high)), low=Math.min(...prior.map(x=>x.low));
  let reference, limitEntry;
  if(method==="breakout") {
    const pass=d==="LONG"?last.close>high:last.close<low;
    if(!pass)return null;
    reference=d==="LONG"?high:low;
    limitEntry=d==="LONG"?reference+a*.05:reference-a*.05;
  } else {
    let touched=false;
    for(let off=0;off<3;off++){
      const idx=c5.length-1-off, bar=c5[idx], e=e20s[idx];
      if(!Number.isFinite(e))continue;
      if(d==="LONG"?bar.low<=e+a*.10:bar.high>=e-a*.10){touched=true;break;}
    }
    const dist=Math.abs(last.close-e20)/a;
    const reclaimed=d==="LONG"?last.close>e20:last.close<e20;
    if(!touched||!reclaimed||dist>.60)return null;
    reference=e20;
    limitEntry=d==="LONG"?reference+a*.05:reference-a*.05;
  }
  const market=last.close;
  const sideValid=d==="LONG"?market>limitEntry:market<limitEntry;
  const gapPct=Math.abs(market-limitEntry)/market*100;
  const distATR=Math.abs(market-limitEntry)/a;
  if(!sideValid||distATR>1.5||gapPct>.30)return null;
  const i15=indicators(c15), stopDistance=Math.max(i15.atr*1.5,limitEntry*.002);
  const sl=d==="LONG"?limitEntry-stopDistance:limitEntry+stopDistance;
  const tp1=d==="LONG"?limitEntry+stopDistance:limitEntry-stopDistance;
  const tp2=d==="LONG"?limitEntry+2*stopDistance:limitEntry-2*stopDistance;
  const fee=FEE+SLIPPAGE;
  const risk=stopDistance+fee*(limitEntry+sl);
  const reward1=stopDistance-fee*(limitEntry+tp1);
  const reward2=2*stopDistance-fee*(limitEntry+tp2);
  if(reward1<=0||reward2/risk<1.5)return null;
  return {entry:limitEntry,sl,tp1,tp2,riskDistance:stopDistance,ratio,gapPct};
}
function simulate(trade,candles,startIndex,d) {
  const end=Math.min(candles.length-1,startIndex+MAX_HOLD_BARS);
  let firstHit=false, exitPrice=null, outcome="", exitIndex=end;
  for(let i=startIndex+1;i<=end;i++){
    const c=candles[i];
    const slHit=d==="LONG"?c.low<=trade.sl:c.high>=trade.sl;
    const tp1Hit=d==="LONG"?c.high>=trade.tp1:c.low<=trade.tp1;
    const tp2Hit=d==="LONG"?c.high>=trade.tp2:c.low<=trade.tp2;
    if(!firstHit){
      if(slHit){exitPrice=trade.sl;outcome="SL";exitIndex=i;break;}
      if(tp2Hit){exitPrice=trade.tp2;outcome="TP2";firstHit=true;exitIndex=i;break;}
      if(tp1Hit)firstHit=true;
    } else {
      if(slHit){exitPrice=trade.sl;outcome="TP1_THEN_SL";exitIndex=i;break;}
      if(tp2Hit){exitPrice=trade.tp2;outcome="TP2";exitIndex=i;break;}
    }
  }
  if(exitPrice===null){exitPrice=candles[end].close;outcome="TIME";exitIndex=end;}
  const sign=d==="LONG"?1:-1;
  const gross=(exitPrice-trade.entry)*sign/trade.entry;
  // 50% exits at TP1 and 50% at final exit when TP1 was reached.
  let pnl;
  if(outcome==="TP1_THEN_SL") pnl=.5*((trade.tp1-trade.entry)*sign/trade.entry)+.5*((trade.sl-trade.entry)*sign/trade.entry);
  else if(outcome==="TP2") pnl=.5*((trade.tp1-trade.entry)*sign/trade.entry)+.5*((trade.tp2-trade.entry)*sign/trade.entry);
  else if(firstHit) pnl=.5*((trade.tp1-trade.entry)*sign/trade.entry)+.5*gross;
  else pnl=gross;
  const cost=2*(FEE+SLIPPAGE);
  pnl-=cost;
  return {pnl,outcome,exitIndex,holdBars:exitIndex-startIndex};
}
function stats(trades) {
  const n=trades.length;
  if(!n)return {trades:0,wins:0,losses:0,breakeven:0,winRatePct:0,lossRatePct:0,breakevenRatePct:0,sumTradeReturnPct:0,tradeSequenceCompoundedReturnPct:0,profitFactor:null,tradeSequenceMaxDrawdownPct:0,avgTradePct:0,avgHoldHours:0,exitCounts:{}};
  let equity=1,peak=1,maxDD=0,grossWin=0,grossLoss=0;
  const exits={};
  for(const t of trades){
    equity*=1+t.pnl; peak=Math.max(peak,equity); maxDD=Math.max(maxDD,(peak-equity)/peak);
    if(t.pnl>0)grossWin+=t.pnl;else grossLoss+=Math.abs(t.pnl);
    exits[t.outcome]=(exits[t.outcome]||0)+1;
  }
  const wins=trades.filter(t=>t.pnl>0).length;
  const losses=trades.filter(t=>t.pnl<0).length,breakeven=trades.filter(t=>Math.abs(t.pnl)<1e-10).length;
  return {trades:n,wins,losses,breakeven,winRatePct:+(wins/n*100).toFixed(2),lossRatePct:+(losses/n*100).toFixed(2),breakevenRatePct:+(breakeven/n*100).toFixed(2),sumTradeReturnPct:+(trades.reduce((a,b)=>a+b.pnl,0)*100).toFixed(2),tradeSequenceCompoundedReturnPct:+((equity-1)*100).toFixed(2),
    profitFactor:grossLoss?+(grossWin/grossLoss).toFixed(3):null,tradeSequenceMaxDrawdownPct:+(maxDD*100).toFixed(2),
    avgTradePct:+(trades.reduce((a,b)=>a+b.pnl,0)/n*100).toFixed(3),
    avgHoldHours:+(trades.reduce((a,b)=>a+b.holdBars,0)/n*5/60).toFixed(2),exitCounts:exits};
}
function runMethod(symbol,c5,c15,c1,c4,method) {
  const trades=[], diagnostics={consensusBars:0,triggerBars:0,blockedByOpenTrade:0};
  let lastExit=-1;
  for(let i=140;i<c5.length;i++){
    const bar=c5[i], end=bar.time+300000;
    const j15=countClosed(c15,end,900000),j1=countClosed(c1,end,3600000),j4=countClosed(c4,end,14400000);
    if(j15<55||j1<55||j4<55)continue;
    const s15=c15.slice(Math.max(0,j15-140),j15),s1=c1.slice(Math.max(0,j1-140),j1),s4=c4.slice(Math.max(0,j4-140),j4),s5=c5.slice(Math.max(0,i-139),i+1);
    const gate=consensusAt(s5,s15,s1,s4);
    if(!gate)continue;
    diagnostics.consensusBars++;
    if(i<=lastExit){diagnostics.blockedByOpenTrade++;continue;}
    const signal=entrySignal(method,gate.direction,s5,s15);
    if(!signal)continue;
    diagnostics.triggerBars++;
    const result=simulate(signal,c5,i,gate.direction);
    trades.push({symbol,direction:gate.direction,entryTime:new Date(end).toISOString(),entry:signal.entry,sl:signal.sl,tp1:signal.tp1,tp2:signal.tp2,
      pnl:result.pnl,outcome:result.outcome,holdBars:result.holdBars,strength:gate.strength,bodyAtr:signal.ratio});
    lastExit=result.exitIndex;
  }
  return {diagnostics,stats:stats(trades),trades};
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
async function main() {
  const report={experiment:"LIVE_SIGNAL_60D_REPLAY",version:1,createdAt:new Date().toISOString(),periodDays:DAYS,
    start:new Date(START*1000).toISOString(),end:new Date(END*1000).toISOString(),symbols:SYMBOLS,
    universeSelection:{method:"fixed_predeclared_symbol_list",symbols:SYMBOLS},
    assumptions:{strategy:"Reconstruction of current balanced scanner: 3 independent evidence families, trend confirmation, strength >=60, closed-candle 12-bar breakout entry, body >=0.25 ATR, max entry deviation 0.30%, max limit distance 1.5 ATR, SL 1.5 ATR, TP1 1R and TP2 2R; SCALP disabled.",
      timeframe:"5m entry; 15m/1h/4h built only from fully closed 5m candles",feePerSidePct:.06,slippagePerSidePct:.02,
      exit:"50% at TP1 and 50% at TP2; conservative stop-first handling on same candle; max hold 48h",
      returnMeaning:"Unlevered trade return after estimated round-trip fee and slippage."},
    results:[],limitations:[
      "Independent historical reconstruction, not byte-for-byte replay of the browser app. Core engine thresholds, family consensus, trend score and entry filters are mirrored from the live scanner.",
      "Historical 15m/1h/4h candles are aggregated from 5m data; live MEXC feeds may differ slightly.",
      "Ticker market price is approximated by latest closed 5m close; real-time ticker/limit fill behavior cannot be reproduced historically.",
      "The 40-symbol universe is predeclared and held fixed, but survivorship/universe-selection bias remains; this is not point-in-time all-contract replay.",
      "No future candle is used for signal decisions. Same-bar stop/target ambiguity is resolved conservatively in favor of the stop.",
      "Sequential returns/drawdown do not model simultaneous positions, capital allocation, leverage, liquidation, funding, or portfolio constraints; they are not actual account returns."
    ]};
  for(const symbol of SYMBOLS){
    try{
      console.log("Downloading",symbol);
      const c5=await loadHistory(symbol);
      if(c5.length<300)throw new Error("Insufficient 5m history: "+c5.length+" candles");
      const c15=aggregate(c5,900),c1=aggregate(c5,3600),c4=aggregate(c5,14400);
      const replay=runMethod(symbol,c5,c15,c1,c4,"breakout");
      report.results.push({symbol,candles5m:c5.length,firstCandle:new Date(c5[0].time).toISOString(),lastCandle:new Date(c5.at(-1).time).toISOString(),
        liveSignalReplay:{diagnostics:replay.diagnostics,...replay.stats,
          long:stats(replay.trades.filter(t=>t.direction==="LONG")),
          short:stats(replay.trades.filter(t=>t.direction==="SHORT")),trades:replay.trades}});
      console.log("Finished",symbol,"signals",replay.stats.trades,"wins",replay.stats.wins,"losses",replay.stats.losses);
    }catch(e){report.results.push({symbol,error:String(e?.message||e)});console.error("Failed",symbol,e.message);}
  }
  const valid=report.results.filter(x=>!x.error);
  const trades=valid.flatMap(x=>x.liveSignalReplay.trades).sort((a,b)=>a.entryTime.localeCompare(b.entryTime));
  report.aggregate={overall:stats(trades),long:stats(trades.filter(t=>t.direction==="LONG")),short:stats(trades.filter(t=>t.direction==="SHORT"))};
  report.aggregate.overall.symbolsWithTrades=valid.filter(x=>x.liveSignalReplay.trades.length).length;
  report.aggregate.overall.signalCount=trades.length;
  report.completedSymbols=valid.length;
  report.failedSymbols=report.results.length-valid.length;
  report.status=valid.length?"completed":"failed";
  fs.writeFileSync(process.env.OUTPUT_FILE||"signal-performance-backtest.json",JSON.stringify(report,null,2)+"\n");
}
main().catch(e=>{console.error(e);process.exitCode=1;});
