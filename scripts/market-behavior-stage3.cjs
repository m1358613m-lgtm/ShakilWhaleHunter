#!/usr/bin/env node
"use strict";
/*
 * SHAKIL MARKET BEHAVIOR LAB — Stage 3
 * Independent research only. Never imports, changes, or executes the live scanner.
 * Four predeclared hypotheses; chronological validation; direction/regime/cost analysis;
 * risk-sized portfolio simulation with overlap and exposure limits.
 */
const fs=require("node:fs");
const WORKER=(process.env.WORKER_URL||"https://shakil.m1358613m.workers.dev").replace(/\/$/,"");
const API="https://contract.mexc.com/api/v1/contract";
const DEFAULT="BTC_USDT,ETH_USDT,SOL_USDT,XRP_USDT,BNB_USDT,DOGE_USDT,ADA_USDT,AVAX_USDT,LINK_USDT,LTC_USDT,BCH_USDT,DOT_USDT,UNI_USDT,APT_USDT,SUI_USDT,NEAR_USDT,ARB_USDT,OP_USDT,INJ_USDT,FIL_USDT,ETC_USDT,ATOM_USDT,TRX_USDT,TON_USDT,SEI_USDT,TIA_USDT,WIF_USDT,PEPE_USDT,SHIB_USDT,HBAR_USDT,XLM_USDT,ICP_USDT,RUNE_USDT,AAVE_USDT,MKR_USDT,CRV_USDT,FET_USDT,GALA_USDT,SAND_USDT,MANA_USDT";
const SYMBOLS=[...new Set((process.env.SYMBOLS||DEFAULT).split(",").map(x=>x.trim().toUpperCase()).filter(Boolean))];
const DAYS=Math.max(30,Math.min(90,Number(process.env.DAYS)||60));
const START=Math.floor(Date.now()/1000)-DAYS*86400, END=Math.floor(Date.now()/1000);
const SEC=900, CHUNK=450, HOLD=96;
const FEE=.0006, SLIP=.0002, INITIAL=100, RISK_USD=1, LEVERAGE=20, MARGIN_CAP=.80, MAX_OPEN=5;
const sleep=ms=>new Promise(r=>setTimeout(r,ms)); let nextAt=0;
async function get(url){
 for(let n=0;n<6;n++){
  const wait=Math.max(0,nextAt-Date.now()); if(wait) await sleep(wait); nextAt=Date.now()+1200;
  try{
   const r=await fetch(WORKER+"?url="+encodeURIComponent(url),{headers:{accept:"application/json"},signal:AbortSignal.timeout(45000)});
   const raw=await r.text(); let j; try{j=JSON.parse(raw)}catch{throw Error("Invalid JSON: "+raw.slice(0,120))}
   if(!r.ok||j.success===false) throw Error("HTTP "+r.status+" "+(j.message||j.msg||raw.slice(0,120)));
   return j;
  }catch(e){if(/429|rate|frequen|too many/i.test(String(e.message))&&n<5){await sleep(Math.min(60000,4000*2**n));continue} throw e}
 }
 throw Error("Request retries exhausted");
}
function normalize(j){
 let a=Array.isArray(j)?j:Array.isArray(j.data)?j.data:Array.isArray(j.data?.list)?j.data.list:[];
 if(!a.length){const d=j.data||j,ts=d.time||d.t;if(Array.isArray(ts)){const op=d.open||d.o,cl=d.close||d.c,hi=d.high||d.h,lo=d.low||d.l,vo=d.vol||d.volume||d.v||[];a=ts.map((time,i)=>({time,open:op[i],close:cl[i],high:hi[i],low:lo[i],vol:vo[i]||0}))}}
 return a.map(x=>Array.isArray(x)?{time:+x[0],open:+x[1],close:+x[2],high:+x[3],low:+x[4],vol:+(x[5]||0)}:{time:+(x.time??x.t??x.timestamp),open:+(x.open??x.o),close:+(x.close??x.c),high:+(x.high??x.h),low:+(x.low??x.l),vol:+(x.vol??x.volume??x.v??0)})
 .map(x=>({...x,time:x.time<1e12?x.time*1000:x.time}))
 .filter(x=>Number.isFinite(x.time)&&[x.open,x.close,x.high,x.low,x.vol].every(Number.isFinite)&&x.low>0&&x.open>0&&x.close>0&&x.high>=Math.max(x.open,x.close,x.low)&&x.low<=Math.min(x.open,x.close,x.high))
 .sort((a,b)=>a.time-b.time).filter((x,i,z)=>!i||x.time!==z[i-1].time);
}
async function history(sym){
 const m=new Map(),chunk=CHUNK*SEC;
 for(let s=START;s<END;s+=chunk){
  const j=await get(API+"/kline/"+encodeURIComponent(sym)+"?interval=Min15&start="+s+"&end="+Math.min(END,s+chunk));
  for(const c of normalize(j))if(c.time/1000>=START&&c.time/1000<END)m.set(c.time,c);
 }
 const current=Math.floor(Date.now()/900000)*900000;
 return [...m.values()].filter(x=>x.time<current).sort((a,b)=>a.time-b.time);
}
const mean=a=>a.length?a.reduce((s,x)=>s+x,0)/a.length:0;
const sd=a=>{const m=mean(a);return Math.sqrt(mean(a.map(x=>(x-m)**2)))};
function ema(v,p){if(v.length<p)return null;let e=mean(v.slice(0,p)),k=2/(p+1);for(let i=p;i<v.length;i++)e=v[i]*k+e*(1-k);return e}
function atr(c,i,p=14){if(i<p)return 0;const a=[];for(let k=i-p+1;k<=i;k++){const x=c[k],q=c[k-1];a.push(Math.max(x.high-x.low,Math.abs(x.high-q.close),Math.abs(x.low-q.close)))}return mean(a)}
function regime(c,i){
 const v=c.slice(Math.max(0,i-287),i+1).map(x=>x.close);
 if(v.length<200)return "UNKNOWN";
 const e20=ema(v,20),e50=ema(v,50),e200=ema(v,200),last=v.at(-1),r24=last/v[Math.max(0,v.length-97)]-1;
 if(e20>e50&&e50>e200&&last>e20&&r24>.002)return "BULL";
 if(e20<e50&&e50<e200&&last<e20&&r24<-.002)return "BEAR";
 return "RANGE";
}
function signal(kind,c,i){
 const x=c[i],cl=c.slice(0,i+1),v=cl.map(z=>z.close),a=atr(c,i);
 if(!a||i<210)return null;
 const rg=regime(c,i),e20=ema(v,20),e50=ema(v,50),e200=ema(v,200);
 if(kind==="LIQUIDITY_SWEEP"){
  const p=cl.slice(-21,-1);if(p.length!==20)return null;
  const ph=Math.max(...p.map(z=>z.high)),pl=Math.min(...p.map(z=>z.low)),range=Math.max(x.high-x.low,1e-12);
  const lower=Math.min(x.open,x.close)-x.low,upper=x.high-Math.max(x.open,x.close);
  if(x.low<pl-.03*a&&x.close>pl&&lower/range>=.38&&x.close>x.open)return {dir:"LONG",stopAnchor:x.low-.08*a,regime:rg};
  if(x.high>ph+.03*a&&x.close<ph&&upper/range>=.38&&x.close<x.open)return {dir:"SHORT",stopAnchor:x.high+.08*a,regime:rg};
 }
 if(kind==="PULLBACK_CONTINUATION"){
  const prev=c[i-1],prevE20=ema(v.slice(0,-1),20);
  if(rg==="BULL"&&e20>e50&&e50>e200&&x.low<=e20+.20*a&&x.close>e20&&prev.close<=prevE20+.10*a&&x.close>x.open)return {dir:"LONG",stopAnchor:null,regime:rg};
  if(rg==="BEAR"&&e20<e50&&e50<e200&&x.high>=e20-.20*a&&x.close<e20&&prev.close>=prevE20-.10*a&&x.close<x.open)return {dir:"SHORT",stopAnchor:null,regime:rg};
 }
 if(kind==="REGIME_BREAKOUT"){
  const recent=cl.slice(-21,-1),older=cl.slice(-41,-21);if(recent.length!==20||older.length!==20)return null;
  const w=sd(recent.map(z=>z.close))/Math.max(mean(recent.map(z=>z.close)),1e-12);
  const ow=sd(older.map(z=>z.close))/Math.max(mean(older.map(z=>z.close)),1e-12);
  const hi=Math.max(...recent.map(z=>z.high)),lo=Math.min(...recent.map(z=>z.low));
  if(ow>0&&w<ow*.78&&rg==="BULL"&&x.close>hi&&x.close>x.open)return {dir:"LONG",stopAnchor:null,regime:rg};
  if(ow>0&&w<ow*.78&&rg==="BEAR"&&x.close<lo&&x.close<x.open)return {dir:"SHORT",stopAnchor:null,regime:rg};
 }
 if(kind==="REGIME_MOMENTUM"){
  if(i<288)return null;
  const r24=x.close/c[i-96].close-1,r72=x.close/c[i-288].close-1;
  if(rg==="BULL"&&r24>.004&&r72>.012&&e50>e200)return {dir:"LONG",stopAnchor:null,regime:rg};
  if(rg==="BEAR"&&r24<-.004&&r72<-.012&&e50<e200)return {dir:"SHORT",stopAnchor:null,regime:rg};
 }
 return null;
}
function makeTrade(symbol,c,i,sig,costMult,marketRegime){
 const entryBar=c[i+1];if(!entryBar||!(entryBar.open>0))return null;
 const a=atr(c,i),entry=entryBar.open,dir=sig.dir,side=dir==="LONG"?1:-1;
 let dist=Math.max(1.5*a,entry*.002);
 if(sig.stopAnchor){const anchored=dir==="LONG"?entry-sig.stopAnchor:sig.stopAnchor-entry;dist=Math.max(dist,anchored)}
 const stop=entry-side*dist,target=entry+side*2*dist;
 const end=Math.min(c.length-1,i+HOLD);let exit=entry,reason="TIME",exitIndex=end;
 for(let k=i+1;k<=end;k++){
  const z=c[k],hitStop=dir==="LONG"?z.low<=stop:z.high>=stop,hitTarget=dir==="LONG"?z.high>=target:z.low<=target;
  if(hitStop){exit=(dir==="LONG"&&z.open<stop)||(dir==="SHORT"&&z.open>stop)?z.open:stop;reason="SL";exitIndex=k;break}
  if(hitTarget){exit=target;reason="TP";exitIndex=k;break}
  if(k===end){exit=z.close;exitIndex=k}
 }
 const gross=(exit-entry)*side/entry,cost=2*(FEE+SLIP)*costMult,net=gross-cost;
 return {symbol,direction:dir,symbolRegime:sig.regime,marketRegime:marketRegime||"UNKNOWN",signalTime:c[i].time,entryTime:entryBar.time,exitTime:c[exitIndex].time,entry,stop,target,exit,reason,holdBars:exitIndex-i-1,grossPct:gross*100,costPct:cost*100,netPct:net*100,stopPct:dist/entry};
}
const KINDS=["LIQUIDITY_SWEEP","PULLBACK_CONTINUATION","REGIME_BREAKOUT","REGIME_MOMENTUM"];
function stats(trades){
 const w=trades.filter(t=>t.netUsd>0),l=trades.filter(t=>t.netUsd<0),gp=w.reduce((s,t)=>s+t.netUsd,0),gl=-l.reduce((s,t)=>s+t.netUsd,0);
 let eq=INITIAL,peak=INITIAL,dd=0;const sorted=[...trades].sort((a,b)=>a.entryTime-b.entryTime);
 for(const t of sorted){eq+=t.netUsd;peak=Math.max(peak,eq);dd=Math.max(dd,(peak-eq)/peak*100)}
 return {trades:trades.length,wins:w.length,losses:l.length,winRatePct:trades.length?+(w.length/trades.length*100).toFixed(2):0,profitFactor:gl?+(gp/gl).toFixed(3):gp?null:0,netUsd:+trades.reduce((s,t)=>s+t.netUsd,0).toFixed(2),netReturnPct:+(trades.reduce((s,t)=>s+t.netUsd,0)/INITIAL*100).toFixed(2),expectancyUsd:trades.length?+(trades.reduce((s,t)=>s+t.netUsd,0)/trades.length).toFixed(4):0,maxSequentialDrawdownPct:+dd.toFixed(2),symbols:[...new Set(trades.map(t=>t.symbol))].length};
}
function portfolio(raw,mult){
 const source=[...raw].sort((a,b)=>a.entryTime-b.entryTime||a.symbol.localeCompare(b.symbol));
 let equity=INITIAL,peak=INITIAL,maxDD=0,usedNotional=0,open=[],done=[],skipped={concurrency:0,exposure:0,tooSmall:0};
 for(const t of source){
  open.sort((a,b)=>a.exitTime-b.exitTime);
  while(open.length&&open[0].exitTime<=t.entryTime){
   const z=open.shift();equity+=z.netUsd;usedNotional-=z.notional;done.push(z);peak=Math.max(peak,equity);maxDD=Math.max(maxDD,(peak-equity)/peak*100);
  }
  if(open.length>=MAX_OPEN){skipped.concurrency++;continue}
  if(open.some(z=>z.symbol===t.symbol)){skipped.concurrency++;continue}
  const risk=Math.min(RISK_USD,equity*.01),desired=risk/Math.max(t.stopPct,1e-6);
  const cap=Math.max(0,equity*LEVERAGE*MARGIN_CAP-usedNotional);
  const notional=Math.min(desired,cap);
  if(notional<10){skipped.exposure++;continue}
  const netFraction=(t.grossPct/100)-2*(FEE+SLIP)*mult;
  const z={...t,notional,riskBudget:risk,netUsd:notional*netFraction};
  open.push(z);usedNotional+=notional;
 }
 for(const z of open.sort((a,b)=>a.exitTime-b.exitTime)){equity+=z.netUsd;done.push(z);peak=Math.max(peak,equity);maxDD=Math.max(maxDD,(peak-equity)/peak*100)}
 return {...stats(done),endingEquity:+equity.toFixed(2),maxPortfolioDrawdownPct:+maxDD.toFixed(2),maxConcurrentPositions:MAX_OPEN,skipped,filledTrades:done.length,capitalAssumptions:{initial:INITIAL,riskPerTradeUsd:RISK_USD,maxConcurrent:MAX_OPEN,leverage:LEVERAGE,marginCapPct:MARGIN_CAP*100}};
}

function equalNotionalTradeStats(trades){
 const wins=trades.filter(t=>t.netPct>0),losses=trades.filter(t=>t.netPct<0);
 const gp=wins.reduce((v,t)=>v+t.netPct,0),gl=-losses.reduce((v,t)=>v+t.netPct,0);
 return {trades:trades.length,wins:wins.length,losses:losses.length,winRatePct:trades.length?+(wins.length/trades.length*100).toFixed(2):0,profitFactor:gl?+(gp/gl).toFixed(3):gp?null:0,sumNetPct:+trades.reduce((v,t)=>v+t.netPct,0).toFixed(3),avgNetPct:trades.length?+(trades.reduce((v,t)=>v+t.netPct,0)/trades.length).toFixed(4):0};
}
function tradeCrossBreakdown(trades){
 const out={};for(const d of ["LONG","SHORT"])for(const r of ["BULL","BEAR","RANGE","UNKNOWN"]){const key=d+"_"+r;out[key]=equalNotionalTradeStats(trades.filter(t=>t.direction===d&&t.marketRegime===r));}return out;
}

function splitStats(trades,split1,split2,mult){
 const a=trades.filter(t=>t.entryTime<split1),b=trades.filter(t=>t.entryTime>=split1&&t.entryTime<split2),c=trades.filter(t=>t.entryTime>=split2);
 return {development:portfolio(a,mult),validation:portfolio(b,mult),holdout:portfolio(c,mult),walkForwardFolds:[a,b,c].map((x,i)=>({fold:i+1,...portfolio(x,mult)}))};
}
function breakdown(trades,key,mult){
 const vals=key==="direction"?["LONG","SHORT"]:["BULL","BEAR","RANGE","UNKNOWN"];
 return Object.fromEntries(vals.map(v=>[v,portfolio(trades.filter(t=>t[key]===v),mult)]));
}
async function main(){
 const expected=DAYS*96,minBars=Math.floor(expected*.80),current=Math.floor(Date.now()/900000)*900000;
 const report={experiment:"SHAKIL_MARKET_BEHAVIOR_LAB_STAGE_3",version:1,createdAt:new Date().toISOString(),periodDays:DAYS,timeframe:"15m",requestedSymbols:SYMBOLS.length,assumptions:{entry:"Signal on completed 15m candle; entry at next candle open.",exit:"Stop or 2R target; stop-first if both touched in one candle; max hold 24h.",costs:"0.06% fee and 0.02% slippage per side; stress case doubles both.",portfolio:"100 USDT initial equity; 1 USDT risk budget per trade; 20x leverage; 80% maximum margin use; maximum 5 concurrent positions; one open position per symbol within each strategy.",splits:"Chronological 50% development, 25% validation, 25% untouched holdout. Rules are fixed in advance; no parameter tuning.",scope:"Research only; no live app modifications and no order execution."},hypotheses:{LIQUIDITY_SWEEP:"20-bar prior high/low sweep, close back inside, rejection wick at least 38% of candle range.",PULLBACK_CONTINUATION:"EMA20/50/200 aligned trend; pullback to EMA20 and bullish/bearish reclaim.",REGIME_BREAKOUT:"20-bar range breakout after 20-bar volatility contraction; trade only in aligned market regime.",REGIME_MOMENTUM:"24h and 72h momentum persistence confirmed by EMA50/200 and regime."},data:[],strategies:{},limitations:["Fixed 40-symbol universe may contain survivorship and selection bias; not the full historical point-in-time market universe.","15m OHLC cannot reproduce order-book fills, queue priority, market impact, or intrabar price path; stop-first is conservative but still approximate.","Funding, liquidation cascades, dynamic funding fees, and portfolio correlation risk are not fully modeled.","Portfolio simulator sizes risk from entry-to-stop distance and enforces a notional/margin cap; it is still a simplified portfolio model, not an exchange liquidation engine.","No strategy is selected or deployed automatically. Stage 3 reuses the Stage 2 historical window for exploratory decomposition; the Stage 2 holdout is no longer untouched and cannot be used for parameter selection or promotion. Full trade ledgers are retained for audit."]};
 const data={};console.log("Loading",DAYS,"days of synchronized 15m histories for",SYMBOLS.length,"symbols");
 for(const s of SYMBOLS){
  try{
   const c=await history(s),span=c.length>1?(c.at(-1).time-c[0].time)/1000:0;
   if(c.length<minBars||span<DAYS*86400*.8)throw Error("coverage below 80%: "+c.length+"/"+expected);
   if(c.at(-1).time<current-1800000)throw Error("latest completed candle older than 30 minutes");
   data[s]=c;report.data.push({symbol:s,status:"OK",candles:c.length,first:new Date(c[0].time).toISOString(),last:new Date(c.at(-1).time).toISOString()});console.log("OK",s,c.length);
  }catch(e){report.data.push({symbol:s,status:"EXCLUDED",error:String(e.message||e)});console.error("EXCLUDED",s,e.message)}
 }
 if(!data.BTC_USDT)throw Error("BTC benchmark unavailable; aborting.");
 const btc=data.BTC_USDT,btcMap=new Map(btc.map(x=>[x.time,x.close]));
 const btcRegimeMap=new Map();for(let bi=210;bi<btc.length;bi++)btcRegimeMap.set(btc[bi].time,regime(btc,bi));
 const startMs=START*1000,split1=startMs+DAYS*.50*86400000,split2=startMs+DAYS*.75*86400000;
 const all=Object.fromEntries(KINDS.map(k=>[k,[]])),raw=Object.fromEntries(KINDS.map(k=>[k,0]));
 for(const symbol of Object.keys(data)){
  const c=data[symbol];let lastExit=Object.fromEntries(KINDS.map(k=>[k,-1]));
  for(let i=210;i<c.length-2;i++){
   const btcNow=btcMap.get(c[i].time);if(!btcNow)continue;
   const marketRegime=btcRegimeMap.get(c[i].time)||"UNKNOWN";
   for(const kind of KINDS){
    const sig=signal(kind,c,i);if(!sig)continue;raw[kind]++;
    if(c[i+1].time<=lastExit[kind])continue;
    const t=makeTrade(symbol,c,i,sig,1,marketRegime);if(!t)continue;
    all[kind].push(t);lastExit[kind]=t.exitTime;
   }
  }
  console.log("Simulated",symbol);
 }
 report.completedSymbols=Object.keys(data).length;report.failedSymbols=report.data.length-report.completedSymbols;
 report.coverage={expectedBars:expected,minimumBars:minBars,rule:"At least 80% requested bars, 80% time span, and latest closed candle no older than 30 minutes."};
 for(const kind of KINDS){
  const trades=all[kind].sort((a,b)=>a.entryTime-b.entryTime);
  const base=splitStats(trades,split1,split2,1),stress=splitStats(trades,split1,split2,2);
  report.strategies[kind]={rawSignals:raw[kind],all:portfolio(trades,1),periods:base,costStress2x:stress,direction:{LONG:portfolio(trades.filter(t=>t.direction==="LONG"),1),SHORT:portfolio(trades.filter(t=>t.direction==="SHORT"),1)},symbolRegimes:breakdown(trades,"symbolRegime",1),marketRegimes:breakdown(trades,"marketRegime",1),holdoutDirection:breakdown(trades.filter(t=>t.entryTime>=split2),"direction",1),holdoutSymbolRegimes:breakdown(trades.filter(t=>t.entryTime>=split2),"symbolRegime",1),holdoutMarketRegimes:breakdown(trades.filter(t=>t.entryTime>=split2),"marketRegime",1),directionByMarketRegime:tradeCrossBreakdown(trades),holdoutDirectionByMarketRegime:tradeCrossBreakdown(trades.filter(t=>t.entryTime>=split2)),perSymbolHoldout:Object.fromEntries([...new Set(trades.filter(t=>t.entryTime>=split2).map(t=>t.symbol))].sort().map(sym=>[sym,equalNotionalTradeStats(trades.filter(t=>t.entryTime>=split2&&t.symbol===sym))])),fullTrades:trades};
 }
 report.ranking=KINDS.map(kind=>{
  const x=report.strategies[kind],h=x.periods.holdout,v=x.periods.validation,f=x.periods.walkForwardFolds;
  const eligible=h.filledTrades>=30&&h.symbols>=5&&v.netUsd>0&&f.filter(z=>z.netUsd>0).length>=2&&x.costStress2x.holdout.netUsd>0;
  return {strategy:kind,holdoutTrades:h.filledTrades,holdoutSymbols:h.symbols,holdoutProfitFactor:h.profitFactor,holdoutNetUsd:h.netUsd,validationNetUsd:v.netUsd,positiveWalkForwardFolds:f.filter(z=>z.netUsd>0).length,stress2xHoldoutNetUsd:x.costStress2x.holdout.netUsd,eligibleForManualReview:false,stage3Screening:"NOT_APPLICABLE_REUSED_STAGE2_WINDOW"};
 }).sort((a,b)=>Number(b.eligibleForManualReview)-Number(a.eligibleForManualReview)||b.holdoutNetUsd-a.holdoutNetUsd);
 report.status=report.completedSymbols===SYMBOLS.length?"completed":report.completedSymbols?"partial":"failed";
 report.stage3Purpose="Exploratory decomposition only. Reuses the Stage 2 historical window; its former holdout is no longer untouched and must not be used for parameter selection or promotion.";
 report.regimeDefinitions={symbolRegime:"Existing strategy-specific regime label used by the Stage 2 signal rules.",marketRegime:"Independent BTC_USDT regime at the same candle timestamp, computed with the same regime classifier; used only as broad-market context."};
 report.interpretationRules={promotion:"Manual review only if >=30 holdout trades across >=5 symbols, validation net positive, at least 2/3 chronological folds positive, and 2x-cost holdout net positive. This is a screening gate, not proof of durable edge.",noSelectionLeakage:"Rules and thresholds are fixed before the run; holdout must not be used to tune parameters. Any changes require a new future unseen period.",failedCoverage:"Excluded symbols are listed; do not silently treat a partial universe as complete."};
 fs.writeFileSync(process.env.OUTPUT_FILE||"market-behavior-stage3-report.json",JSON.stringify(report,null,2)+"\n");
 console.log("REPORT",report.status,"symbols",report.completedSymbols,"ranking",report.ranking.map(x=>[x.strategy,x.holdoutTrades,x.holdoutProfitFactor,x.holdoutNetUsd,x.eligibleForManualReview]));
 if(report.status!=="completed")process.exitCode=1;
}
main().catch(e=>{console.error(e);process.exitCode=1});
