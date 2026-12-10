#!/usr/bin/env node
"use strict";
/*
 * QUANT STRATEGY LAB — independent technical-strategy combination study.
 * Signal-only research. Does not modify or invoke the live SHAKIL WHALE HUNTER app.
 */
const fs=require("node:fs");
const WORKER=(process.env.WORKER_URL||"https://shakil.m1358613m.workers.dev").replace(/\/$/,"");
const API="https://api.mexc.com/api/v1/contract";
const DEFAULT="BTC_USDT,ETH_USDT,SOL_USDT,XRP_USDT,BNB_USDT,DOGE_USDT,ADA_USDT,AVAX_USDT,LINK_USDT,LTC_USDT,BCH_USDT,DOT_USDT,UNI_USDT,APT_USDT,SUI_USDT,NEAR_USDT,ARB_USDT,OP_USDT,INJ_USDT,FIL_USDT,ETC_USDT,ATOM_USDT,TRX_USDT,TON_USDT,SEI_USDT,TIA_USDT,WIF_USDT,PEPE_USDT,SHIB_USDT,HBAR_USDT,XLM_USDT,ICP_USDT,RUNE_USDT,AAVE_USDT,MKR_USDT,CRV_USDT,FET_USDT,GALA_USDT,SAND_USDT,MANA_USDT";
const SYMBOLS=(process.env.SYMBOLS||DEFAULT).split(",").map(x=>x.trim().toUpperCase()).filter(Boolean);
const DAYS=Math.max(30,Math.min(90,Number(process.env.DAYS)||60));
const FEE=.0006,SLIP=.0002,INTERVAL=900,CHUNK=450,MAX_HOLD=192; // 48h on 15m
const END=Math.floor(Date.now()/1000),START=END-DAYS*86400;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));let nextAt=0;
async function get(url){
  for(let n=0;n<6;n++){
    const wait=Math.max(0,nextAt-Date.now());if(wait)await sleep(wait);nextAt=Date.now()+1200;
    try{
      const r=await fetch(WORKER+"?url="+encodeURIComponent(url),{headers:{accept:"application/json"},signal:AbortSignal.timeout(45000)});
      const t=await r.text();let j;try{j=JSON.parse(t)}catch{throw Error("Invalid JSON "+t.slice(0,100))}
      if(!r.ok||j.success===false){const e=Error("HTTP "+r.status+" "+(j.message||j.msg||t.slice(0,100)));if(/429|rate|frequen|too many/i.test(e.message)&&n<5){await sleep(Math.min(60000,4000*2**n));continue}throw e}
      return j;
    }catch(e){if(/429|rate|frequen|too many/i.test(e.message)&&n<5){await sleep(Math.min(60000,4000*2**n));continue}throw e}
  }
}
function rows(j){
 let a=Array.isArray(j)?j:Array.isArray(j.data)?j.data:Array.isArray(j.data?.list)?j.data.list:[];
 if(!a.length){const d=j.data||j;if(Array.isArray(d.time||d.t)){const ts=d.time||d.t;a=ts.map((time,i)=>({time,open:(d.open||d.o)[i],close:(d.close||d.c)[i],high:(d.high||d.h)[i],low:(d.low||d.l)[i],vol:(d.vol||d.volume||d.v||[])[i]||0}))}}
 return a.map(x=>Array.isArray(x)?{time:+x[0],open:+x[1],close:+x[2],high:+x[3],low:+x[4],vol:+(x[5]||0)}:{time:+(x.time??x.t??x.timestamp),open:+(x.open??x.o),close:+(x.close??x.c),high:+(x.high??x.h),low:+(x.low??x.l),vol:+(x.vol??x.volume??x.v??0)})
 .map(x=>({...x,time:x.time<1e12?x.time*1000:x.time})).filter(x=>Number.isFinite(x.time)&&[x.open,x.close,x.high,x.low,x.vol].every(Number.isFinite)&&x.low>0&&x.open>0&&x.close>0&&x.high>=Math.max(x.open,x.close,x.low)&&x.low<=Math.min(x.open,x.close,x.high)).sort((a,b)=>a.time-b.time).filter((x,i,a)=>!i||x.time!==a[i-1].time);
}
async function history(sym){
 const m=new Map(),chunk=CHUNK*INTERVAL;
 for(let s=START;s<END;s+=chunk){const j=await get(API+"/kline/"+encodeURIComponent(sym)+"?interval=Min15&start="+s+"&end="+Math.min(END,s+chunk));for(const c of rows(j))if(c.time/1000>=START&&c.time/1000<END)m.set(c.time,c)}
 const bucket=Math.floor(Date.now()/900000)*900000;
 return [...m.values()].filter(x=>x.time<bucket).sort((a,b)=>a.time-b.time);
}
function ema(v,p){if(v.length<p)return [];let e=v.slice(0,p).reduce((a,b)=>a+b,0)/p,o=Array(p-1).fill(null);o.push(e);const k=2/(p+1);for(let i=p;i<v.length;i++){e=v[i]*k+e*(1-k);o.push(e)}return o}
function mean(a){return a.length?a.reduce((x,y)=>x+y,0)/a.length:0}
function sd(a){const m=mean(a);return Math.sqrt(mean(a.map(x=>(x-m)**2)))}
function rsi(v,p=14){if(v.length<p+1)return 50;let g=0,l=0;for(let i=v.length-p;i<v.length;i++){let d=v[i]-v[i-1];if(d>0)g+=d;else l-=d}return l===0?100:100-100/(1+(g/p)/(l/p))}
function atr(c,p=14){if(c.length<p+1)return 0;let a=[];for(let i=c.length-p;i<c.length;i++){let x=c[i],q=c[i-1];a.push(Math.max(x.high-x.low,Math.abs(x.high-q.close),Math.abs(x.low-q.close)))}return mean(a)}
function adxProxy(c){const v=c.slice(-15);let up=0,dn=0;for(let i=1;i<v.length;i++){up+=Math.max(0,v[i].high-v[i-1].high);dn+=Math.max(0,v[i-1].low-v[i].low)}return Math.abs(up-dn)/Math.max(up+dn,1e-12)*100}
function regime(c,i){
 const w=c.slice(i-49,i+1);if(w.length<50)return "UNKNOWN";
 const cl=w.map(x=>x.close),e20=ema(cl,20).at(-1),e50=ema(cl,50).at(-1),a=atr(w),width=2*sd(cl.slice(-20))/Math.max(mean(cl.slice(-20)),1e-12),strength=adxProxy(w);
 if(width>.045&&a/Math.max(cl.at(-1),1e-12)>.012)return "VOL_EXPANSION";
 if(strength>22&&e20>e50&&cl.at(-1)>e20)return "BULL_TREND";
 if(strength>22&&e20<e50&&cl.at(-1)<e20)return "BEAR_TREND";
 return "RANGE";
}
const FAMS=["TREND","MEANREV","SQUEEZE","RELSTR","ICHIMOKU"];
const COMBOS=[];
for(let n=2;n<=5;n++){const rec=(start,a)=>{if(a.length===n){COMBOS.push([...a]);return}for(let k=start;k<FAMS.length;k++)rec(k+1,[...a,FAMS[k]])};rec(0,[])}
function vote(f,c,i,btcRet24,btcRet72){
 const x=c[i],cl=c.slice(0,i+1),v=cl.map(z=>z.close),e20=ema(v,20).at(-1),e50=ema(v,50).at(-1),e200=ema(v,200).at(-1),a=atr(cl),r=rsi(v),prior=cl.slice(-21,-1);
 if(!a||!e20||!e50||!e200||prior.length<20)return "WAIT";
 if(f==="TREND"){
  const hi=Math.max(...prior.map(z=>z.high)),lo=Math.min(...prior.map(z=>z.low)),strength=adxProxy(cl);
  if(strength>22&&v.at(-1)>hi&&e50>e200)return "LONG";
  if(strength>22&&v.at(-1)<lo&&e50<e200)return "SHORT";
 }
 if(f==="MEANREV"){
  const m=mean(v.slice(-20)),s=sd(v.slice(-20)),z=(x.close-m)/Math.max(s,1e-12),rg=regime(c,i);
  if(rg==="RANGE"&&z< -2&&r<32)return "LONG";
  if(rg==="RANGE"&&z>2&&r>68)return "SHORT";
 }
 if(f==="SQUEEZE"){
  // Detect compression in the 20 completed bars BEFORE the current breakout bar.
  const recent=cl.slice(-21,-1),m=mean(recent.map(z=>z.close)),width=2*sd(recent.map(z=>z.close))/Math.max(m,1e-12);
  const old=cl.slice(-41,-21),oldWidth=2*sd(old.map(z=>z.close))/Math.max(mean(old.map(z=>z.close)),1e-12);
  const hi=Math.max(...prior.map(z=>z.high)),lo=Math.min(...prior.map(z=>z.low));
  if(recent.length===20&&old.length===20&&oldWidth>0&&width<oldWidth*.65&&x.close>hi&&x.close>x.open)return "LONG";
  if(recent.length===20&&old.length===20&&oldWidth>0&&width<oldWidth*.65&&x.close<lo&&x.close<x.open)return "SHORT";
 }
 if(f==="RELSTR"){
  // Require full 24h and 72h lookbacks; compare both horizons against BTC.
  if(i<288)return "WAIT";
  const ret24=x.close/cl[i-96].close-1,ret72=x.close/cl[i-288].close-1;
  if(ret24-btcRet24>.006&&ret72-btcRet72>.012&&e20>e50)return "LONG";
  if(ret24-btcRet24<-.006&&ret72-btcRet72<-.012&&e20<e50)return "SHORT";
 }
 if(f==="ICHIMOKU"){
  // The cloud visible at bar i was calculated 26 bars earlier (standard displacement).
  if(i<77)return "WAIT";
  const cloudBase=cl.slice(0,-26);
  const tenkan=(Math.max(...cloudBase.slice(-9).map(z=>z.high))+Math.min(...cloudBase.slice(-9).map(z=>z.low)))/2;
  const kijun=(Math.max(...cloudBase.slice(-26).map(z=>z.high))+Math.min(...cloudBase.slice(-26).map(z=>z.low)))/2;
  const spanA=(tenkan+kijun)/2,cloud52=cloudBase.slice(-52);
  const spanB=(Math.max(...cloud52.map(z=>z.high))+Math.min(...cloud52.map(z=>z.low)))/2;
  if(x.close>Math.max(spanA,spanB)&&tenkan>kijun&&e50>e200)return "LONG";
  if(x.close<Math.min(spanA,spanB)&&tenkan<kijun&&e50<e200)return "SHORT";
 }
 return "WAIT";
}
function scoreTrade(c,i,d){
 const entry=c[i+1]?.open;if(!(entry>0))return null;
 const a=atr(c.slice(0,i+1)),dist=Math.max(a*1.5,entry*.002);
 const sl=d==="LONG"?entry-dist:entry+dist,tp1=d==="LONG"?entry+dist:entry-dist,tp2=d==="LONG"?entry+2*dist:entry-2*dist;
 let first=null,second=null,exit=entry,out="TIME",end=Math.min(c.length-1,i+1+MAX_HOLD),exitIndex=end,tp1hit=false;
 for(let k=i+1;k<=end;k++){const z=c[k],stop=d==="LONG"?z.low<=sl:z.high>=sl,t1=d==="LONG"?z.high>=tp1:z.low<=tp1,t2=d==="LONG"?z.high>=tp2:z.low<=tp2;
  if(stop){exit=(d==="LONG"&&z.open<sl)||(d==="SHORT"&&z.open>sl)?z.open:sl;out=tp1hit?"TP1_THEN_SL":"SL";exitIndex=k;break}
  if(t2){tp1hit=true;exit=tp2;out="TP2";exitIndex=k;break}
  if(t1)tp1hit=true;
  if(k===end){exit=z.close;out=tp1hit?"TP1_ONLY_TIME":"TIME";exitIndex=k}
 }
 const s=d==="LONG"?1:-1;let gross;
 if(out==="TP2")gross=.5*(tp1-entry)*s/entry+.5*(tp2-entry)*s/entry;
 else if(out==="TP1_THEN_SL")gross=.5*(tp1-entry)*s/entry+.5*(sl-entry)*s/entry;
 else if(out==="TP1_ONLY_TIME")gross=.5*(tp1-entry)*s/entry+.5*(exit-entry)*s/entry;
 else gross=(exit-entry)*s/entry;
 const weighted=(out==="TP2"?.5*(tp1+tp2):out==="TP1_THEN_SL"?.5*(tp1+sl):out==="TP1_ONLY_TIME"?.5*(tp1+exit):exit);
 const net=gross-(FEE+SLIP)*(1+weighted/entry);
 return {entry,sl,tp1,tp2,exit,outcome:out,pnl:net,holdBars:Math.min(exitIndex-(i+1),MAX_HOLD),tp1Hit:tp1hit};
}
function stats(ts){
 const n=ts.length,w=ts.filter(t=>t.pnl>0),l=ts.filter(t=>t.pnl<0),gw=w.reduce((s,t)=>s+t.pnl,0),gl=l.reduce((s,t)=>s-t.pnl,0);
 let eq=0,peak=0,dd=0;for(const t of [...ts].sort((a,b)=>a.time-b.time)){eq+=t.pnl;peak=Math.max(peak,eq);dd=Math.max(dd,peak-eq)}
 const out={};for(const t of ts)out[t.outcome]=(out[t.outcome]||0)+1;
 return {trades:n,wins:w.length,losses:l.length,winRatePct:n?+(w.length/n*100).toFixed(2):0,profitFactor:gl?+(gw/gl).toFixed(3):gw?null:0,netReturnPct:+(eq*100).toFixed(2),expectancyPct:n?+(ts.reduce((s,t)=>s+t.pnl,0)/n*100).toFixed(3):0,maxDrawdownPct:+(dd*100).toFixed(2),tp1Hits:ts.filter(t=>t.tp1Hit).length,exitCounts:out,longTrades:ts.filter(t=>t.direction==="LONG").length,shortTrades:ts.filter(t=>t.direction==="SHORT").length};
}
function runSymbol(symbol,c,btcMap){
 const results={};const modes=["MAJORITY","UNANIMOUS","REGIME"];
 for(const combo of COMBOS)for(const mode of modes){
  const key=combo.join("+")+"__"+mode;const trades=[];let lastExit=-1,raw=0;
  for(let i=210;i<c.length-2;i++){
   const nowB=btcMap.get(c[i].time),oldB24=btcMap.get(c[i].time-86400000),oldB72=btcMap.get(c[i].time-259200000);
   if(!nowB||!oldB24||!oldB72)continue;
   const btcRet24=nowB/oldB24-1,btcRet72=nowB/oldB72-1;
   const reg=regime(c,i),votes=combo.map(f=>vote(f,c,i,btcRet24,btcRet72));
   const l=votes.filter(x=>x==="LONG").length,s=votes.filter(x=>x==="SHORT").length;
   let d="WAIT";
   if(mode==="UNANIMOUS"){if(l===combo.length)d="LONG";if(s===combo.length)d="SHORT"}
   else {const need=Math.floor(combo.length/2)+1;if(l>=need&&s===0)d="LONG";if(s>=need&&l===0)d="SHORT"}
   if(!d||d==="WAIT")continue;
   if(mode==="REGIME"&&((reg==="BULL_TREND"&&d==="SHORT")||(reg==="BEAR_TREND"&&d==="LONG")||(reg==="RANGE"&&combo.includes("TREND"))))continue;
   if(mode==="REGIME"&&reg==="VOL_EXPANSION"&&combo.includes("MEANREV"))continue;raw++;
   if(i+1<=lastExit)continue;
   const t=scoreTrade(c,i,d);if(!t)continue;
   const item={symbol,direction:d,time:c[i+1].time,regime:reg,...t};trades.push(item);lastExit=i+1+t.holdBars;
  }
  results[key]={combo,mode,rawSignals:raw,trades,all:stats(trades),
   development:stats(trades.filter(t=>t.time<START*1000+(DAYS*2/3)*86400000)),
   holdout:stats(trades.filter(t=>t.time>=START*1000+(DAYS*2/3)*86400000)),
   byRegime:Object.fromEntries(["BULL_TREND","BEAR_TREND","RANGE","VOL_EXPANSION"].map(r=>[r,stats(trades.filter(t=>t.regime===r))]))};
 }
 return results;
}
async function main(){
 const expectedBars=DAYS*96,minCoverageBars=Math.floor(expectedBars*.80);
 const report={experiment:"QUANT_STRATEGY_LAB_COMBINATION_STUDY",version:2,createdAt:new Date().toISOString(),periodDays:DAYS,start:new Date(START*1000).toISOString(),end:new Date(END*1000).toISOString(),timeframe:"15m",symbols:SYMBOLS,families:{
 TREND:"Donchian 20 breakout + EMA50/200 + ADX proxy",
 MEANREV:"Bollinger 20,2 + RSI14 extreme, RANGE regime only",
 SQUEEZE:"Bollinger-width contraction then 20-bar breakout",
 RELSTR:"24h and 72h momentum excess versus BTC over matching horizons",
 ICHIMOKU:"Displaced Senkou cloud (26-bar offset) + Tenkan/Kijun + EMA50/200 trend filter"
 },combinations:COMBOS.length*3,combinationModes:["MAJORITY","UNANIMOUS","REGIME"],assumptions:{signal:"Only completed 15m candles; entry at next 15m open.",risk:"SL=max(1.5 ATR14,0.20% entry); TP1=1R, TP2=2R; 50% scale-out at each; max hold 48h.",costs:"0.06% fee per side + 0.02% slippage per side.",sameBar:"Stop is assumed first if stop and target touch in the same candle.",splits:"Chronological first two-thirds development, final one-third holdout; no parameter optimization is performed.",scope:"Independent research lab only. No live app changes and no orders."},results:[],aggregate:{},status:"running",limitations:["This is a deterministic research approximation, not the live scanner's exact signal stream.","15m candles are retrieved directly; historical spread, actual limit fills, funding, liquidation, leverage, market impact and portfolio capital constraints are not modeled.","The five indicator families are fixed hypotheses, not optimized. The 60-day window is a screening sample, not proof of durable edge.","Ichimoku cloud values are aligned using the standard 26-bar displacement; Chikou span is not used.","Relative strength compares both 24h and 72h symbol returns with BTC over matching timestamps; no point-in-time full-market breadth ranking is applied.","The regime filter and indicator thresholds are predeclared; do not select a winner from in-sample results alone. Validate candidates on longer unseen forward data."]};
 let btcCandles=null;let btcMap=new Map();
 console.log("Loading BTC benchmark");
 btcCandles=await history("BTC_USDT");
 if(btcCandles.length<minCoverageBars)throw Error("BTC benchmark coverage below 80%: "+btcCandles.length+"/"+expectedBars+" candles");
 const currentBucket=Math.floor(Date.now()/900000)*900000;
 if((btcCandles.at(-1)?.time||0)<currentBucket-1800000)throw Error("BTC benchmark latest closed candle is stale (older than 30 minutes)");
 if((btcCandles.at(-1).time-btcCandles[0].time)/1000<DAYS*86400*.8)throw Error("BTC benchmark time-span coverage below 80%");
 btcMap=new Map(btcCandles.map(x=>[x.time,x.close]));
 report.benchmark={symbol:"BTC_USDT",candles:btcCandles.length,first:new Date(btcCandles[0].time).toISOString(),last:new Date(btcCandles.at(-1).time).toISOString()};
 for(const symbol of SYMBOLS){try{console.log("Loading",symbol);const c=symbol==="BTC_USDT"?btcCandles:await history(symbol);if(c.length<minCoverageBars)throw Error("Insufficient 60-day coverage: "+c.length+"/"+expectedBars+" candles (minimum "+minCoverageBars+")");
   if((c.at(-1)?.time||0)<currentBucket-1800000)throw Error("Latest closed candle is stale (older than 30 minutes)");
   if((c.at(-1).time-c[0].time)/1000<DAYS*86400*.8)throw Error("Historical time-span coverage below 80%");const res=runSymbol(symbol,c,btcMap);report.results.push({symbol,candles:c.length,first:new Date(c[0].time).toISOString(),last:new Date(c.at(-1).time).toISOString(),strategies:res});console.log("Done",symbol)}catch(e){console.error("Failed",symbol,e.message);report.results.push({symbol,error:String(e.message||e)})}}
 const valid=report.results.filter(x=>!x.error),keys=valid[0]?.strategies?Object.keys(valid[0].strategies):[];
 for(const key of keys){const trades=valid.flatMap(x=>x.strategies[key].trades);report.aggregate[key]={...stats(trades),rawSignals:valid.reduce((s,x)=>s+x.strategies[key].rawSignals,0),development:stats(trades.filter(t=>t.time<START*1000+(DAYS*2/3)*86400000)),holdout:stats(trades.filter(t=>t.time>=START*1000+(DAYS*2/3)*86400000)),symbolsWithTrades:valid.filter(x=>x.strategies[key].all.trades>0).length,symbolsWithHoldoutTrades:valid.filter(x=>x.strategies[key].holdout.trades>0).length}}
 report.completedSymbols=valid.length;report.failedSymbols=report.results.length-valid.length;
 report.status=valid.length===SYMBOLS.length?"completed":valid.length?"partial":"failed";
 report.ranking=Object.entries(report.aggregate).sort((a,b)=>(b[1].holdout.profitFactor||0)-(a[1].holdout.profitFactor||0)).map(([strategy,performance])=>({
  strategy,...performance,holdoutReviewEligible:performance.holdout.trades>=30&&performance.symbolsWithHoldoutTrades>=5
 }));
 report.qualityChecks={expectedBars,minCoverageBars,coverageRule:"At least 80% of requested 15m bars per symbol",rankingMinimums:"At least 30 holdout trades and 5 symbols with holdout trades; eligibility is not proof of edge."};
 report.limitations.push("Aggregate trade drawdown is a sequential diagnostic across independently simulated symbol trades, not a portfolio drawdown; positions overlap across symbols.");
 report.limitations.push("Symbols with less than 80% of the requested historical candle count are excluded to avoid presenting short histories as a full-window test.");
 if(report.status!=="completed")process.exitCode=1;
 fs.writeFileSync(process.env.OUTPUT_FILE||"quant-strategy-lab-report.json",JSON.stringify(report,null,2)+"\n");
}
main().catch(e=>{console.error(e);process.exitCode=1});
