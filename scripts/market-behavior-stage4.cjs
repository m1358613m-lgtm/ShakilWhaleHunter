#!/usr/bin/env node
"use strict";
/*
 * SHAKIL MARKET BEHAVIOR LAB — STAGE 4
 * Prospective, forward-only paper tracking of the frozen REGIME_BREAKOUT hypothesis.
 * No live scanner imports, no exchange credentials, no order execution.
 */
const fs = require("node:fs");
const path = require("node:path");
const WORKER=(process.env.WORKER_URL||"https://shakil.m1358613m.workers.dev").replace(/\/$/,"");
const API="https://contract.mexc.com/api/v1/contract";
const DEFAULT="BTC_USDT,ETH_USDT,SOL_USDT,XRP_USDT,BNB_USDT,DOGE_USDT,ADA_USDT,AVAX_USDT,LINK_USDT,LTC_USDT,BCH_USDT,DOT_USDT,UNI_USDT,APT_USDT,SUI_USDT,NEAR_USDT,ARB_USDT,OP_USDT,INJ_USDT,FIL_USDT,ETC_USDT,ATOM_USDT,TRX_USDT,TON_USDT,SEI_USDT,TIA_USDT,WIF_USDT,PEPE_USDT,SHIB_USDT,HBAR_USDT,XLM_USDT,ICP_USDT,RUNE_USDT,AAVE_USDT,MKR_USDT,CRV_USDT,FET_USDT,GALA_USDT,SAND_USDT,MANA_USDT";
const SYMBOLS=[...new Set((process.env.SYMBOLS||DEFAULT).split(",").map(x=>x.trim().toUpperCase()).filter(Boolean))];
const FILE=process.env.LEDGER_FILE||"data/market-behavior-stage4-ledger.json";
const INTERVAL=900000, FEE=.0006, SLIP=.0002, INITIAL=100, RISK_USD=1, LEVERAGE=20, MARGIN_CAP=.80, MAX_OPEN=5, MAX_HOLD=96, MAX_ENTRY_DEVIATION=.003, MAX_QUOTE_AGE_MS=1000;
const sleep=ms=>new Promise(r=>setTimeout(r,ms)); let nextAt=0;
async function get(url){
 for(let n=0;n<5;n++){
  const wait=Math.max(0,nextAt-Date.now()); if(wait) await sleep(wait); nextAt=Date.now()+1050;
  try{
   const r=await fetch(WORKER+"?url="+encodeURIComponent(url),{headers:{accept:"application/json"},signal:AbortSignal.timeout(40000)});
   const raw=await r.text(); let j; try{j=JSON.parse(raw)}catch{throw Error("Invalid JSON "+raw.slice(0,100))}
   if(!r.ok||j.success===false) throw Error("HTTP "+r.status+" "+(j.message||j.msg||raw.slice(0,100)));
   return j;
  }catch(e){if(n===4)throw e; await sleep(Math.min(12000,1500*2**n))}
 }
}
function normalize(j){
 let a=Array.isArray(j)?j:Array.isArray(j.data)?j.data:Array.isArray(j.data?.list)?j.data.list:[];
 if(!a.length){const d=j.data||j,ts=d.time||d.t;if(Array.isArray(ts)){const op=d.open||d.o,cl=d.close||d.c,hi=d.high||d.h,lo=d.low||d.l,vo=d.vol||d.volume||d.v||[];a=ts.map((time,i)=>({time,open:op[i],close:cl[i],high:hi[i],low:lo[i],vol:vo[i]||0}))}}
 return a.map(x=>Array.isArray(x)?{time:+x[0],open:+x[1],close:+x[2],high:+x[3],low:+x[4],vol:+(x[5]||0)}:{time:+(x.time??x.t??x.timestamp),open:+(x.open??x.o),close:+(x.close??x.c),high:+(x.high??x.h),low:+(x.low??x.l),vol:+(x.vol??x.volume??x.v??0)})
 .map(x=>({...x,time:x.time<1e12?x.time*1000:x.time}))
 .filter(x=>Number.isFinite(x.time)&&[x.open,x.close,x.high,x.low,x.vol].every(Number.isFinite)&&x.low>0&&x.open>0&&x.close>0&&x.high>=Math.max(x.open,x.close,x.low)&&x.low<=Math.min(x.open,x.close,x.high))
 .sort((a,b)=>a.time-b.time).filter((x,i,z)=>!i||x.time!==z[i-1].time);
}
async function candles(symbol){
 const end=Math.floor(Date.now()/1000),start=end-5*86400;
 const j=await get(API+"/kline/"+encodeURIComponent(symbol)+"?interval=Min15&start="+start+"&end="+end);
 return normalize(j).slice(-400);
}
async function executableQuote(symbol,clockOffsetMs){
 const j=await get(API+"/ticker?symbol="+encodeURIComponent(symbol));
 const d=Array.isArray(j.data)?(j.data.find(x=>x.symbol===symbol)||j.data[0]):(j.data||j);
 const tickerBid=Number(d.bid1??d.bidPrice??d.bid),tickerAsk=Number(d.ask1??d.askPrice??d.ask);
 const last=Number(d.lastPrice??d.last??d.price);
 const rawTradeTime=Number(d.timestamp??j.timestamp??d.t);
 const lastTradeTime=rawTradeTime<1e12?rawTradeTime*1000:rawTradeTime;
 let depth=null,bids=[],asks=[],bid=NaN,ask=NaN,quoteTime=NaN,receivedAt=0,ageMs=NaN;
 const depthAttempts=[];
 for(let depthAttempt=0;depthAttempt<2;depthAttempt++){
  const requestStartedAt=Date.now();
  const depthResponse=await get(API+"/depth/"+encodeURIComponent(symbol));
  receivedAt=Date.now();
  depth=depthResponse?.data??depthResponse;
  bids=Array.isArray(depth?.bids)?depth.bids:[];
  asks=Array.isArray(depth?.asks)?depth.asks:[];
  bid=Number(bids[0]?.[0]);ask=Number(asks[0]?.[0]);
  const rawBookTime=Number(depth?.timestamp);
  quoteTime=rawBookTime<1e12?rawBookTime*1000:rawBookTime;
  ageMs=receivedAt+clockOffsetMs-quoteTime;
  depthAttempts.push({attempt:depthAttempt+1,latencyMs:receivedAt-requestStartedAt,ageMs:+ageMs.toFixed(1)});
  if(!Number.isFinite(bid)||!Number.isFinite(ask)||bid<=0||ask<=0||ask<bid)throw Error("missing or invalid depth bid/ask");
  if(!Number.isFinite(quoteTime)||quoteTime<=0||!Number.isFinite(clockOffsetMs))throw Error("missing or invalid order-book system timestamp");
  if(ageMs<=MAX_QUOTE_AGE_MS&&ageMs>=-1000)break;
  if(depthAttempt===0)await sleep(200);
 }
 const lastTradeAgeMs=Number.isFinite(lastTradeTime)?receivedAt+clockOffsetMs-lastTradeTime:null;
 if(ageMs>MAX_QUOTE_AGE_MS||ageMs< -1000)throw Error("stale order-book snapshot after 2 attempts; age "+Math.round(ageMs)+"ms; max "+MAX_QUOTE_AGE_MS+"ms");
 return {
  bid,ask,last:Number.isFinite(last)?last:null,quoteTime,ageMs,lastTradeTime,lastTradeAgeMs,depthAttempts,
  tickerBid,tickerAsk,
  tickerDepthBidDeltaBps:Number.isFinite(tickerBid)?(tickerBid-bid)/bid*10000:null,
  tickerDepthAskDeltaBps:Number.isFinite(tickerAsk)?(tickerAsk-ask)/ask*10000:null,
  tickerDepthBidMatch:Number.isFinite(tickerBid)&&tickerBid===bid,
  tickerDepthAskMatch:Number.isFinite(tickerAsk)&&tickerAsk===ask,
  quoteSource:"MEXC_DEPTH_TIMESTAMPED_ORDER_BOOK",
  spreadPct:(ask-bid)/((ask+bid)/2)*100
 };
}
const mean=a=>a.length?a.reduce((s,x)=>s+x,0)/a.length:0;
const sd=a=>{const m=mean(a);return Math.sqrt(mean(a.map(x=>(x-m)**2)))};
function ema(v,p){if(v.length<p)return null;let e=mean(v.slice(0,p)),k=2/(p+1);for(let i=p;i<v.length;i++)e=v[i]*k+e*(1-k);return e}
function atr(c,i,p=14){if(i<p)return 0;const a=[];for(let k=i-p+1;k<=i;k++){const x=c[k],q=c[k-1];a.push(Math.max(x.high-x.low,Math.abs(x.high-q.close),Math.abs(x.low-q.close)))}return mean(a)}
function regime(c,i){
 const v=c.slice(Math.max(0,i-287),i+1).map(x=>x.close);if(v.length<200)return "UNKNOWN";
 const e20=ema(v,20),e50=ema(v,50),e200=ema(v,200),last=v.at(-1),r24=last/v[Math.max(0,v.length-97)]-1;
 if(e20>e50&&e50>e200&&last>e20&&r24>.002)return "BULL";
 if(e20<e50&&e50<e200&&last<e20&&r24<-.002)return "BEAR";
 return "RANGE";
}
function breakoutSignal(c,i,bRegime){
 const x=c[i],cl=c.slice(0,i+1),v=cl.map(z=>z.close),a=atr(c,i);
 if(!a||i<210)return null;
 const rg=regime(c,i),recent=cl.slice(-21,-1),older=cl.slice(-41,-21);
 if(recent.length!==20||older.length!==20)return null;
 const w=sd(recent.map(z=>z.close))/Math.max(mean(recent.map(z=>z.close)),1e-12);
 const ow=sd(older.map(z=>z.close))/Math.max(mean(older.map(z=>z.close)),1e-12);
 const hi=Math.max(...recent.map(z=>z.high)),lo=Math.min(...recent.map(z=>z.low));
 let direction=null;
 if(ow>0&&w<ow*.78&&rg==="BULL"&&x.close>hi&&x.close>x.open)direction="LONG";
 if(ow>0&&w<ow*.78&&rg==="BEAR"&&x.close<lo&&x.close<x.open)direction="SHORT";
 return direction?{direction,symbolRegime:rg,btcRegime:bRegime,atr:a,signalClose:x.close,signalTime:x.time,rangeHigh:hi,rangeLow:lo,compressionRatio:ow?w/ow:null}:null;
}
function readLedger(){
 try{return JSON.parse(fs.readFileSync(FILE,"utf8"))}catch{return {schemaVersion:1,experiment:"SHAKIL_MARKET_BEHAVIOR_LAB_STAGE_4",createdAt:new Date().toISOString(),updatedAt:null,assumptions:{hypothesis:"Frozen Stage 3 REGIME_BREAKOUT: 20-bar range breakout after 20-bar volatility contraction; symbol EMA20/50/200 regime gates direction, while BTC regime is recorded independently and never gates entry.",timeframe:"15m",entry:"Next candle open after a completed signal candle.",stop:"max(1.5 ATR, 0.20% of entry); target 2R; stop-first if both touched in one 15m candle.",costs:"0.06% fee + 0.02% slippage per side; stress result also computed at 2x costs.",risk:"Initial virtual equity 100 USDT; risk budget 1 USDT/trade; 20x leverage; 80% max margin; maximum 5 concurrent paper positions.",maxHoldBars:96,execution:"Paper tracking only. No exchange orders."},symbols:SYMBOLS,health:{runs:0,successfulSymbols:0,failedSymbols:0,lastRun:null},lastProcessed:{},openTrades:[],closedTrades:[],events:[],excluded:[]}}
}
function updateOpen(ledger,allData){
 const still=[];
 for(const t of ledger.openTrades){
  const c=allData[t.symbol]||[];let closed=false;
  for(const z of c.filter(x=>x.time>t.entryTime&&x.time<=Math.floor(Date.now()/INTERVAL)*INTERVAL-INTERVAL)){
   const stopHit=t.direction==="LONG"?z.low<=t.stop:z.high>=t.stop;
   const targetHit=t.direction==="LONG"?z.high>=t.target:z.low<=t.target;
   let exit=null,reason=null;
   if(stopHit){exit=(t.direction==="LONG"&&z.open<t.stop)||(t.direction==="SHORT"&&z.open>t.stop)?z.open:t.stop;reason="SL"}
   else if(targetHit){exit=t.target;reason="TP"}
   else if(z.time>=t.entryTime+MAX_HOLD*INTERVAL){exit=z.close;reason="TIME"}
   if(exit!==null){
    const side=t.direction==="LONG"?1:-1,gross=(exit-t.entry)*side/t.entry,cost=2*(FEE+SLIP),stressCost=2*(2*FEE+2*SLIP);
    t.exit=exit;t.exitTime=z.time;t.exitReason=reason;t.grossPct=+(gross*100).toFixed(5);t.netPct=+((gross-cost)*100).toFixed(5);t.stress2xNetPct=+((gross-stressCost)*100).toFixed(5);t.netUsd=+(t.notional*(gross-cost)).toFixed(5);t.stress2xNetUsd=+(t.notional*(gross-stressCost)).toFixed(5);t.holdBars=Math.round((z.time-t.entryTime)/INTERVAL);t.status="CLOSED";ledger.closedTrades.push(t);closed=true;break;
   }
  }
  if(!closed)still.push(t);
 }
 ledger.openTrades=still;
}
function portfolioSnapshot(ledger){
 const closed=ledger.closedTrades,wins=closed.filter(t=>t.netUsd>0),losses=closed.filter(t=>t.netUsd<0),gp=wins.reduce((s,t)=>s+t.netUsd,0),gl=-losses.reduce((s,t)=>s+t.netUsd,0),net=closed.reduce((s,t)=>s+t.netUsd,0),stress=closed.reduce((s,t)=>s+t.stress2xNetUsd,0);
 let equity=INITIAL,peak=INITIAL,maxDD=0;for(const t of [...closed].sort((a,b)=>a.exitTime-b.exitTime)){equity+=t.netUsd;peak=Math.max(peak,equity);maxDD=Math.max(maxDD,(peak-equity)/peak*100)}
 const strict=closed.filter(t=>t.quoteSource==="MEXC_DEPTH_TIMESTAMPED_ORDER_BOOK"&&Number(t.quoteFreshnessMaxMs)===1000);
 const strictWins=strict.filter(t=>t.netUsd>0),strictLosses=strict.filter(t=>t.netUsd<0);
 const strictGp=strictWins.reduce((s,t)=>s+t.netUsd,0),strictGl=-strictLosses.reduce((s,t)=>s+t.netUsd,0);
 const strictNet=strict.reduce((s,t)=>s+t.netUsd,0),strictStress=strict.reduce((s,t)=>s+t.stress2xNetUsd,0);
 const strictAges=strict.map(t=>Number(t.quoteAgeMs)).filter(Number.isFinite).sort((a,b)=>a-b);
 const staleQuoteEvents=(ledger.events||[]).filter(e=>e.status==="UNFILLED_NO_FRESH_EXECUTABLE_QUOTE"&&Number(e.quoteFreshnessMaxMs)===1000).length;
 return {
  closedTrades:closed.length,openTrades:ledger.openTrades.length,wins:wins.length,losses:losses.length,breakeven:closed.length-wins.length-losses.length,
  winRatePct:closed.length?+(wins.length/closed.length*100).toFixed(2):0,profitFactor:gl?+(gp/gl).toFixed(3):gp?null:0,
  netUsd:+net.toFixed(4),stress2xNetUsd:+stress.toFixed(4),endingEquity:+(INITIAL+net).toFixed(4),maxDrawdownPct:+maxDD.toFixed(3),symbols:[...new Set(closed.map(t=>t.symbol))].length,
  strictQuoteCohort:{
   rule:"MEXC depth.timestamp <= 1000ms at observation",
   closedTrades:strict.length,wins:strictWins.length,losses:strictLosses.length,
   winRatePct:strict.length?+(strictWins.length/strict.length*100).toFixed(2):0,
   profitFactor:strictGl?+(strictGp/strictGl).toFixed(3):strictGp?null:0,
   netUsd:+strictNet.toFixed(4),stress2xNetUsd:+strictStress.toFixed(4),
   medianQuoteAgeMs:strictAges.length?strictAges[Math.floor(strictAges.length/2)]:null,
   unfilledStaleQuoteEvents:staleQuoteEvents
  }
 };
}
async function main(){
 const ledger=readLedger(),runAt=new Date().toISOString(),data={},fail=[];
 const pingStartedAt=Date.now();
 const ping=await get(API+"/ping");
 const pingReceivedAt=Date.now();
 const exchangeServerTime=Number(ping?.data);
 if(!Number.isFinite(exchangeServerTime)||exchangeServerTime<=0)throw Error("invalid MEXC ping server timestamp");
 const clockOffsetMs=exchangeServerTime-((pingStartedAt+pingReceivedAt)/2);
 const quoteProbe=[];
 for(const probeSymbol of ["BTC_USDT","ETH_USDT","SOL_USDT"]){
  try{
   const q=await executableQuote(probeSymbol,clockOffsetMs);
   quoteProbe.push({
    symbol:probeSymbol,ok:true,bookAgeMs:+q.ageMs.toFixed(1),lastTradeAgeMs:q.lastTradeAgeMs===null?null:+q.lastTradeAgeMs.toFixed(1),
    bid:q.bid,ask:q.ask,tickerBid:q.tickerBid,tickerAsk:q.tickerAsk,
    tickerDepthBidDeltaBps:q.tickerDepthBidDeltaBps===null?null:+q.tickerDepthBidDeltaBps.toFixed(2),
    tickerDepthAskDeltaBps:q.tickerDepthAskDeltaBps===null?null:+q.tickerDepthAskDeltaBps.toFixed(2),
    tickerDepthBidMatch:q.tickerDepthBidMatch,tickerDepthAskMatch:q.tickerDepthAskMatch,depthAttempts:q.depthAttempts
   });
  }catch(e){
   quoteProbe.push({symbol:probeSymbol,ok:false,error:String(e.message||e)});
  }
 }
 ledger.methodologyVersion=3;
 ledger.assumptions={...(ledger.assumptions||{}),entry:"At signal observation time, enter at current executable MEXC depth bid/ask (LONG=ask, SHORT=bid); never use a historical next-candle open.",maxEntryDeviationPct:0.30,quoteFreshnessMaxSeconds:1,quoteTimestampSource:"MEXC depth.timestamp (system timestamp), separately from ticker.timestamp (last trade time)",execution:"Paper only. Order-book system timestamp must be <=1 second old using ping-calibrated exchange clock; entry deviation from signal candle close must be <=0.30%; fees and slippage are charged separately. No exchange orders."};
 const currentBucket=Math.floor(Date.now()/INTERVAL)*INTERVAL;
 for(const s of SYMBOLS){try{const c=await candles(s),closed=c.filter(x=>x.time<currentBucket);if(closed.length<220||Date.now()-closed.at(-1).time>30*60*1000)throw Error("insufficient or stale closed candles");data[s]=c}catch(e){fail.push({symbol:s,error:String(e.message||e)});console.error("DATA",s,e.message)}}
 if(!data.BTC_USDT)throw Error("BTC benchmark unavailable; refusing to create signals.");
 const btc=data.BTC_USDT;
 updateOpen(ledger,data);
 const btcByTime=new Map();
 for(let i=210;i<btc.length&&btc[i].time<currentBucket;i++)btcByTime.set(btc[i].time,regime(btc,i));
 let newSignals=0,skipped=0;
 for(const symbol of Object.keys(data)){
  const c=data[symbol],closedCount=c.filter(x=>x.time<currentBucket).length,lastIndex=closedCount-1;
  for(let i=lastIndex;i<=lastIndex;i++){
   const bar=c[i],key=symbol+"|"+bar.time;
   if(bar.time<=(ledger.lastProcessed[symbol]||0))continue;
   const bRegime=btcByTime.get(bar.time)||"UNKNOWN";
   const sig=breakoutSignal(c,i,bRegime);
   ledger.lastProcessed[symbol]=bar.time;
   if(!sig)continue;
   if(ledger.openTrades.some(t=>t.symbol===symbol)||ledger.openTrades.length>=MAX_OPEN){ledger.events.push({symbol,signalTime:bar.time,status:"FILTERED_PORTFOLIO_LIMIT",...sig});skipped++;continue}
   let q;
   try{q=await executableQuote(symbol,clockOffsetMs)}catch(e){ledger.events.push({symbol,signalTime:bar.time,status:"UNFILLED_NO_FRESH_EXECUTABLE_QUOTE",reason:String(e.message||e),quoteFreshnessMaxMs:MAX_QUOTE_AGE_MS,...sig});skipped++;continue}
   const observedAt=Date.now(),side=sig.direction==="LONG"?1:-1,entry=sig.direction==="LONG"?q.ask:q.bid;
   const deviation=Math.abs(entry-sig.signalClose)/sig.signalClose;
   if(deviation>MAX_ENTRY_DEVIATION){ledger.events.push({symbol,signalTime:bar.time,status:"UNFILLED_ENTRY_DEVIATION",entry,signalClose:sig.signalClose,entryDeviationPct:+(deviation*100).toFixed(5),maxEntryDeviationPct:MAX_ENTRY_DEVIATION*100,quoteTime:q.quoteTime,...sig});skipped++;continue}
   const dist=Math.max(1.5*sig.atr,entry*.002),stop=entry-side*dist,target=entry+side*2*dist,stopPct=dist/entry;
   const realizedEquity=INITIAL+ledger.closedTrades.reduce((s,t)=>s+t.netUsd,0),used=ledger.openTrades.reduce((s,t)=>s+t.notional,0);
   const risk=Math.min(RISK_USD,Math.max(0,realizedEquity*.01)),desired=risk/stopPct,cap=Math.max(0,realizedEquity*LEVERAGE*MARGIN_CAP-used),notional=Math.min(desired,cap);
   if(notional<10){ledger.events.push({symbol,signalTime:bar.time,status:"FILTERED_RISK_OR_MARGIN_CAP",...sig});skipped++;continue}
   const trade={id:key+"|"+sig.direction,symbol,direction:sig.direction,symbolRegime:sig.symbolRegime,btcRegime:sig.btcRegime,signalTime:bar.time,entryTime:observedAt,observedAt,quoteTime:q.quoteTime,quoteAgeMs:+q.ageMs.toFixed(1),lastTradeTime:q.lastTradeTime,lastTradeAgeMs:q.lastTradeAgeMs===null?null:+q.lastTradeAgeMs.toFixed(1),quoteBid:q.bid,quoteAsk:q.ask,quoteLast:q.last,quoteSpreadPct:+q.spreadPct.toFixed(5),tickerBid:q.tickerBid,tickerAsk:q.tickerAsk,tickerDepthBidMatch:q.tickerDepthBidMatch,tickerDepthAskMatch:q.tickerDepthAskMatch,quoteSource:q.quoteSource,quoteFreshnessMaxMs:MAX_QUOTE_AGE_MS,entryQuoteSide:sig.direction==="LONG"?"ASK":"BID",signalClose:sig.signalClose,entryDeviationPct:+(deviation*100).toFixed(5),entry,stop,target,stopPct,notional,riskBudget:risk,entryReason:"LIVE_MEXC_DEPTH_BID_ASK_AT_OBSERVATION",status:"OPEN",costPerSidePct:(FEE+SLIP)*100};
   ledger.openTrades.push(trade);ledger.events.push({symbol,signalTime:bar.time,status:"PAPER_TRADE_OPENED",direction:sig.direction,btcRegime:bRegime,symbolRegime:sig.symbolRegime,entry,entryTime:observedAt,quoteTime:q.quoteTime,entryDeviationPct:trade.entryDeviationPct,stop,target,notional});newSignals++;
  }
 }
 ledger.health={runs:(ledger.health?.runs||0)+1,successfulSymbols:Object.keys(data).length,failedSymbols:fail.length,lastRun:runAt};
 ledger.updatedAt=runAt;ledger.lastSummary={newPaperTrades:newSignals,filteredSignals:skipped,openTrades:ledger.openTrades.length,closedTrades:ledger.closedTrades.length,quoteFreshnessMaxMs:MAX_QUOTE_AGE_MS,exchangeClockOffsetMs:Math.round(clockOffsetMs),quoteProbeSuccesses:quoteProbe.filter(x=>x.ok).length,quoteProbeFailures:quoteProbe.filter(x=>!x.ok).length,quoteProbe,dataFailures:fail};
 ledger.excluded=fail;
 fs.mkdirSync(path.dirname(FILE),{recursive:true});fs.writeFileSync(FILE,JSON.stringify(ledger,null,2)+"\n");
 console.log(JSON.stringify({runAt,health:ledger.health,lastSummary:ledger.lastSummary,performance:portfolioSnapshot(ledger)},null,2));
}
main().catch(e=>{console.error(e);process.exitCode=1});
