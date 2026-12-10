#!/usr/bin/env node
"use strict";
/*
 * INSTITUTIONAL-STYLE STRATEGY DISCOVERY LAB
 * Research proxies only; no proprietary bank/hedge-fund code is claimed.
 * Uses completed MEXC 15m candles. Does not touch the live scanner.
 */
const fs=require("node:fs");
const WORKER=(process.env.WORKER_URL||"https://shakil.m1358613m.workers.dev").replace(/\/$/,"");
const API="https://contract.mexc.com/api/v1/contract";
const DEFAULT="BTC_USDT,ETH_USDT,SOL_USDT,XRP_USDT,BNB_USDT,DOGE_USDT,ADA_USDT,AVAX_USDT,LINK_USDT,LTC_USDT,BCH_USDT,DOT_USDT,UNI_USDT,APT_USDT,SUI_USDT,NEAR_USDT,ARB_USDT,OP_USDT,INJ_USDT,FIL_USDT,ETC_USDT,ATOM_USDT,TRX_USDT,TON_USDT,SEI_USDT,TIA_USDT,WIF_USDT,PEPE_USDT,SHIB_USDT,HBAR_USDT,XLM_USDT,ICP_USDT,RUNE_USDT,AAVE_USDT,MKR_USDT,CRV_USDT,FET_USDT,GALA_USDT,SAND_USDT,MANA_USDT";
const SYMBOLS=(process.env.SYMBOLS||DEFAULT).split(",").map(x=>x.trim().toUpperCase()).filter(Boolean);
const DAYS=Math.max(30,Math.min(90,Number(process.env.DAYS)||60));
const FEE=.0006,SLIP=.0002,SEC=900,CHUNK=450,END=Math.floor(Date.now()/1000),START=END-DAYS*86400;
const HOLD=96; // 24 hours
const sleep=ms=>new Promise(r=>setTimeout(r,ms));let nextAt=0;
async function get(url){
 for(let n=0;n<6;n++){
  const w=Math.max(0,nextAt-Date.now());if(w)await sleep(w);nextAt=Date.now()+1200;
  try{
   const r=await fetch(WORKER+"?url="+encodeURIComponent(url),{headers:{accept:"application/json"},signal:AbortSignal.timeout(45000)});
   const t=await r.text();let j;try{j=JSON.parse(t)}catch{throw Error("Invalid JSON "+t.slice(0,100))}
   if(!r.ok||j.success===false)throw Error("HTTP "+r.status+" "+(j.message||j.msg||t.slice(0,100)));
   return j;
  }catch(e){if(/429|rate|frequen|too many/i.test(e.message)&&n<5){await sleep(Math.min(60000,4000*2**n));continue}throw e}
 }
}
function rows(j){
 let a=Array.isArray(j)?j:Array.isArray(j.data)?j.data:Array.isArray(j.data?.list)?j.data.list:[];
 if(!a.length){const d=j.data||j;if(Array.isArray(d.time||d.t)){const ts=d.time||d.t;a=ts.map((time,i)=>({time,open:(d.open||d.o)[i],close:(d.close||d.c)[i],high:(d.high||d.h)[i],low:(d.low||d.l)[i],vol:(d.vol||d.volume||d.v||[])[i]||0}))}}
 return a.map(x=>Array.isArray(x)?{time:+x[0],open:+x[1],close:+x[2],high:+x[3],low:+x[4],vol:+(x[5]||0)}:{time:+(x.time??x.t??x.timestamp),open:+(x.open??x.o),close:+(x.close??x.c),high:+(x.high??x.h),low:+(x.low??x.l),vol:+(x.vol??x.volume??x.v??0)})
 .map(x=>({...x,time:x.time<1e12?x.time*1000:x.time}))
 .filter(x=>Number.isFinite(x.time)&&[x.open,x.close,x.high,x.low,x.vol].every(Number.isFinite)&&x.low>0&&x.open>0&&x.close>0&&x.high>=Math.max(x.open,x.close,x.low)&&x.low<=Math.min(x.open,x.close,x.high))
 .sort((a,b)=>a.time-b.time).filter((x,i,a)=>!i||x.time!==a[i-1].time);
}
async function history(sym){
 const m=new Map(),chunk=CHUNK*SEC;
 for(let s=START;s<END;s+=chunk){
  const j=await get(API+"/kline/"+encodeURIComponent(sym)+"?interval=Min15&start="+s+"&end="+Math.min(END,s+chunk));
  for(const c of rows(j))if(c.time/1000>=START&&c.time/1000<END)m.set(c.time,c);
 }
 const bucket=Math.floor(Date.now()/900000)*900000;
 return [...m.values()].filter(x=>x.time<bucket).sort((a,b)=>a.time-b.time);
}
const mean=a=>a.length?a.reduce((s,x)=>s+x,0)/a.length:0;
const sd=a=>{const m=mean(a);return Math.sqrt(mean(a.map(x=>(x-m)**2)))};
function ema(v,p){if(v.length<p)return null;let e=mean(v.slice(0,p)),k=2/(p+1);for(let i=p;i<v.length;i++)e=v[i]*k+e*(1-k);return e}
function atr(c,i,p=14){if(i<p)return 0;let a=[];for(let k=i-p+1;k<=i;k++){const x=c[k],q=c[k-1];a.push(Math.max(x.high-x.low,Math.abs(x.high-q.close),Math.abs(x.low-q.close)))}return mean(a)}
function ret(c,i,n){return i>=n?c[i].close/c[i-n].close-1:null}
function regime(c,i){
 const v=c.slice(Math.max(0,i-95),i+1).map(x=>x.close);
 if(v.length<80)return "UNKNOWN";
 const e20=ema(v,20),e50=ema(v,50),rvol=sd(v.slice(-32).map((x,k,a)=>k?Math.log(x/a[k-1]):0));
 if(e20>e50*1.002)return "UP";
 if(e20<e50*.998)return "DOWN";
 return rvol>.004?"HIGH_VOL_RANGE":"RANGE";
}
function signal(kind,c,i,crossRank,btcDirection){
 const x=c[i],cl=c.slice(0,i+1),v=cl.map(z=>z.close),a=atr(c,i);
 if(!a||i<288)return "WAIT";
 if(kind==="TIME_SERIES_MOMENTUM"){
  const r24=ret(c,i,96),r72=ret(c,i,288),e50=ema(v,50),e200=ema(v,200);
  if(r24>.004&&r72>.012&&e50>e200&&x.close>e50)return "LONG";
  if(r24<-.004&&r72<-.012&&e50<e200&&x.close<e50)return "SHORT";
 }
 if(kind==="CROSS_SECTIONAL_MOMENTUM"){
  if(i%96!==0||crossRank===undefined)return "WAIT";
  if(crossRank>=.80&&btcDirection!=="DOWN")return "LONG";
  if(crossRank<=.20&&btcDirection!=="UP")return "SHORT";
 }
 if(kind==="VOLATILITY_BREAKOUT"){
  const prior=cl.slice(-21,-1),older=cl.slice(-41,-21);
  if(prior.length!==20||older.length!==20)return "WAIT";
  const width=2*sd(prior.map(z=>z.close))/Math.max(mean(prior.map(z=>z.close)),1e-12);
  const oldWidth=2*sd(older.map(z=>z.close))/Math.max(mean(older.map(z=>z.close)),1e-12);
  const hi=Math.max(...prior.map(z=>z.high)),lo=Math.min(...prior.map(z=>z.low));
  if(oldWidth>0&&width<oldWidth*.75&&x.close>hi&&x.close>x.open)return "LONG";
  if(oldWidth>0&&width<oldWidth*.75&&x.close<lo&&x.close<x.open)return "SHORT";
 }
 return "WAIT";
}
function simulate(c,i,d,kind){
 const entry=c[i+1]?.open;if(!(entry>0))return null;
 const a=atr(c,i),dist=Math.max(a*1.7,entry*.0025);
 const sl=d==="LONG"?entry-dist:entry+dist,tp=d==="LONG"?entry+2*dist:entry-2*dist;
 const end=Math.min(c.length-1,i+1+HOLD);let exit=entry,out="TIME",exitIndex=end;
 for(let k=i+1;k<=end;k++){
  const z=c[k],stop=d==="LONG"?z.low<=sl:z.high>=sl,target=d==="LONG"?z.high>=tp:z.low<=tp;
  if(stop){exit=(d==="LONG"&&z.open<sl)||(d==="SHORT"&&z.open>sl)?z.open:sl;out="SL";exitIndex=k;break}
  if(target){exit=tp;out="TP";exitIndex=k;break}
  if(k===end){exit=z.close;exitIndex=k}
 }
 const side=d==="LONG"?1:-1,gross=(exit-entry)*side/entry;
 const net=gross-2*(FEE+SLIP);
 return {symbol:null,direction:d,signalTime:c[i].time,entryTime:c[i+1].time,entry,stop:sl,target:tp,exit,outcome:out,netPct:+(net*100).toFixed(4),holdBars:exitIndex-i-1,regime:regime(c,i),kind};
}
function stats(ts){
 const wins=ts.filter(t=>t.netPct>0),loss=ts.filter(t=>t.netPct<0),gp=wins.reduce((s,t)=>s+t.netPct,0),gl=-loss.reduce((s,t)=>s+t.netPct,0);
 let eq=0,peak=0,dd=0;for(const t of [...ts].sort((a,b)=>a.entryTime-b.entryTime)){eq+=t.netPct;peak=Math.max(peak,eq);dd=Math.max(dd,peak-eq)}
 return {trades:ts.length,wins:wins.length,losses:loss.length,winRatePct:ts.length?+(wins.length/ts.length*100).toFixed(2):0,profitFactor:gl?+(gp/gl).toFixed(3):gp?null:0,netSumPct:+(ts.reduce((s,t)=>s+t.netPct,0)).toFixed(2),expectancyPct:ts.length?+(ts.reduce((s,t)=>s+t.netPct,0)/ts.length).toFixed(4):0,maxSequentialDrawdownPct:+dd.toFixed(2),symbolsWithTrades:new Set(ts.map(t=>t.symbol)).size,outcomes:{TP:ts.filter(t=>t.outcome==="TP").length,SL:ts.filter(t=>t.outcome==="SL").length,TIME:ts.filter(t=>t.outcome==="TIME").length}};
}
async function main(){
 const expected=DAYS*96,minBars=Math.floor(expected*.8),data={},failures=[];
 console.log("Loading synchronized 15m histories for",SYMBOLS.length,"symbols");
 for(const s of SYMBOLS){
  try{
   const c=await history(s);
   if(c.length<minBars||(c.at(-1).time-c[0].time)/1000<DAYS*86400*.8)throw Error("coverage below 80%");
   const bucket=Math.floor(Date.now()/900000)*900000;
   if(c.at(-1).time<bucket-1800000)throw Error("stale latest closed candle");
   data[s]=c;console.log("OK",s,c.length);
  }catch(e){failures.push({symbol:s,error:String(e.message||e)});console.error("FAIL",s,e.message)}
 }
 if(!data.BTC_USDT)throw Error("BTC benchmark unavailable; aborting to avoid invalid market regime");
 const symbols=Object.keys(data),times=data.BTC_USDT.map(x=>x.time),maps=Object.fromEntries(symbols.map(s=>[s,new Map(data[s].map((x,i)=>[x.time,{...x,i}]))]));
 const kinds=["TIME_SERIES_MOMENTUM","CROSS_SECTIONAL_MOMENTUM","VOLATILITY_BREAKOUT"],trades=Object.fromEntries(kinds.map(k=>[k,[]])),raw=Object.fromEntries(kinds.map(k=>[k,0])),last=Object.fromEntries(kinds.map(k=>[k,{}]));
 const split=START*1000+DAYS*2/3*86400000;
 for(let ti=288;ti<times.length-2;ti++){
  const tm=times[ti],btc=maps.BTC_USDT.get(tm),btcOld=maps.BTC_USDT.get(tm-259200000);
  if(!btc||!btcOld)continue;
  const btcRet=btc.close/btcOld.close-1,btcDir=btcRet>.01?"UP":btcRet<-.01?"DOWN":"FLAT";
  const cross=[];
  for(const s of symbols){const q=maps[s].get(tm),old=maps[s].get(tm-86400000),old72=maps[s].get(tm-259200000);if(q&&old&&old72)cross.push({s,i:q.i,r:q.close/old.close-1+.35*(q.close/old72.close-1)})}
  cross.sort((a,b)=>a.r-b.r);
  const ranks=new Map(cross.map((x,k)=>[x.s,(k+.5)/Math.max(1,cross.length)]));
  for(const s of symbols){
   const q=maps[s].get(tm);if(!q)continue;const c=data[s],i=q.i;
   for(const kind of kinds){
    const d=signal(kind,c,i,ranks.get(s),btcDir);if(d==="WAIT")continue;raw[kind]++;
    if(i+1<=(last[kind][s]??-1))continue;
    const t=simulate(c,i,d,kind);if(!t)continue;t.symbol=s;trades[kind].push(t);last[kind][s]=i+1+t.holdBars;
   }
  }
 }
 const report={experiment:"INSTITUTIONAL_STYLE_STRATEGY_DISCOVERY",version:1,createdAt:new Date().toISOString(),periodDays:DAYS,timeframe:"15m",requestedSymbols:SYMBOLS.length,completedSymbols:symbols.length,failedSymbols:failures.length,failures,benchmark:"BTC_USDT",strategies:{
 TIME_SERIES_MOMENTUM:"Time-series momentum: 24h+72h directional persistence, EMA50/200 trend filter; ATR stop and 2R target.",
 CROSS_SECTIONAL_MOMENTUM:"Cross-sectional factor: daily rank of 24h return + 0.35x72h return; top 20% long and bottom 20% short; BTC regime blocks counter-market side.",
 VOLATILITY_BREAKOUT:"Volatility compression followed by 20-bar range breakout; ATR stop and 2R target."
 },assumptions:{signal:"Completed 15m bars only; entry at next 15m open.",risk:"Stop=max(1.7 ATR14,0.25% entry); target=2R; max hold=24h; one open simulated trade per strategy per symbol.",costs:"0.06% fee + 0.02% slippage per side, charged on entry and exit.",sameBar:"Stop-first conservative fill when stop and target touch in same candle.",split:"First two-thirds development, final one-third chronological holdout.",scope:"Independent signal research only; no live bot changes and no orders."},results:{},ranking:[],status:failures.length===0?"completed":symbols.length?"partial":"failed",quality:{minimumCoverage:"80% candles and 80% time span per symbol",staleLimitMinutes:30,minimumHoldoutForReview:"30 trades across at least 5 symbols; eligibility is not proof of edge."},limitations:[
 "These are publicly known institutional-style strategy families reconstructed independently; no private bank, hedge-fund or proprietary bot source code or verified performance is accessed.",
 "Funding/basis arbitrage is not tested because historical funding rates and synchronized spot/perpetual basis were not supplied.",
 "Market making and order-flow imbalance are not tested because historical bid/ask quotes, depth, trades and queue position are unavailable.",
 "Cross-sectional ranking uses only the fixed requested universe, not the complete point-in-time MEXC universe; survivorship and universe-selection bias remain.",
 "Trade outcomes use OHLC candles, not actual order-book fills, and do not model market impact, funding, liquidation or portfolio capital constraints.",
 "The aggregate drawdown is sequential across independent symbol trades, not portfolio drawdown; positions can overlap across symbols.",
 "The pair-statistical-arbitrage family is reserved for a separate study requiring rolling hedge ratios, cointegration tests and synchronized execution of both legs."
 ]};
 for(const k of kinds){
  const all=trades[k],dev=all.filter(t=>t.entryTime<split),hold=all.filter(t=>t.entryTime>=split);
  const row={strategy:k,rawSignals:raw[k],all:stats(all),development:stats(dev),holdout:stats(hold),holdoutReviewEligible:hold.length>=30&&new Set(hold.map(t=>t.symbol)).size>=5,holdoutTrades:hold.length,holdoutSymbols:new Set(hold.map(t=>t.symbol)).size,byRegime:{}};
  for(const r of ["UP","DOWN","RANGE","HIGH_VOL_RANGE","UNKNOWN"])row.byRegime[r]=stats(all.filter(t=>t.regime===r));
  report.results[k]=row;report.ranking.push(row);
 }
 report.ranking.sort((a,b)=>(b.holdout.profitFactor||0)-(a.holdout.profitFactor||0));
 report.tradeSample=Object.fromEntries(kinds.map(k=>[k,trades[k].slice(0,250)]));
 if(symbols.length===0)report.status="failed";
 fs.writeFileSync(process.env.OUTPUT_FILE||"institutional-strategy-lab-report.json",JSON.stringify(report,null,2)+"\n");
 console.log("REPORT",report.status,"symbols",symbols.length,"ranking",report.ranking.map(x=>[x.strategy,x.holdout.trades,x.holdout.profitFactor,x.holdout.expectancyPct]));
 if(report.status!=="completed")process.exitCode=1;
}
main().catch(e=>{console.error(e);process.exitCode=1});
