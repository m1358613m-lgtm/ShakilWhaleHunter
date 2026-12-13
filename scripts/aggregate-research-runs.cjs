"use strict";

const fs = require("node:fs");
const path = require("node:path");
const DIR = path.join(process.cwd(), "reports");
const RUN_ID = process.env.RUN_ID || String(Date.now());

function classify(e) {
  const s=e?.candleSnapshot||{};
  const rows=(s.Hour1||s.Min60||s.Hour4||[]).filter(c=>c&&Number(c.close)>0&&Number.isFinite(Number(c.time))).sort((a,b)=>a.time-b.time);
  if(rows.length<13)return "UNKNOWN";
  const closes=rows.slice(-13).map(c=>Number(c.close));
  const displacement=closes.at(-1)/closes[0]-1;
  let path=0;for(let i=1;i<closes.length;i++)path+=Math.abs(closes[i]/closes[i-1]-1);
  const efficiency=path>0?Math.abs(displacement)/path:0;
  if(displacement>=.012&&efficiency>=.35)return "UPTREND";
  if(displacement<=-.012&&efficiency>=.35)return "DOWNTREND";
  return "RANGE_CHOP";
}
function stats(rows) {
  const v=rows.map(x=>Number(x.net)).filter(Number.isFinite),n=v.length,p=v.filter(x=>x>0).length;
  const sorted=[...v].sort((a,b)=>a-b),avg=n?v.reduce((a,b)=>a+b,0)/n:null;
  const med=!n?null:n%2?sorted[(n-1)/2]:(sorted[n/2-1]+sorted[n/2])/2;
  return {observations:n,positive:p,negative:v.filter(x=>x<0).length,hitRatePct:n?+(p/n*100).toFixed(2):null,avgNetReturnPct:avg===null?null:+avg.toFixed(4),medianNetReturnPct:med===null?null:+med.toFixed(4)};
}
function group(rows, keys) {
  const m=new Map();
  for(const r of rows){const k=keys.map(x=>r[x]??"UNKNOWN").join("|");if(!m.has(k))m.set(k,[]);m.get(k).push(r);}
  return [...m.entries()].map(([key,items])=>({...Object.fromEntries(keys.map((k,i)=>[k,key.split("|")[i]])),...stats(items)}));
}
function readRuns(){
  if(!fs.existsSync(DIR))return [];
  return fs.readdirSync(DIR).filter(x=>x.startsWith("research-run-")&&x.endsWith(".json")).map(file=>{
    try{return {file,data:JSON.parse(fs.readFileSync(path.join(DIR,file),"utf8"))};}catch(e){return null;}
  }).filter(x=>x&&x.data&&x.data.status==="completed"&&Array.isArray(x.data.signalEvidence)&&Array.isArray(x.data.marketSnapshots));
}
const runs=readRuns(),votes=[],signals=[],runSummaries=[];
for(const {file,data:d} of runs){
  const runId=String(d.runId||file.slice("research-run-".length,-".json".length));
  const regimes=new Map((d.signalEvidence||[]).map(e=>[e.symbol,classify(e)]));
  runSummaries.push({runId,sourceCommit:d.sourceCommit||null,finishedAt:d.finishedAt||null,requested:d.summary?.requested??d.scanSymbolsRequested??null,analyzed:d.summary?.analyzed??d.successfulSymbols??null,errors:d.summary?.dataErrors??d.errorCount??null,confirmedSignals:d.summary?.confirmedSignals??d.signalCount??0});
  for(const snap of d.marketSnapshots||[])for(const x of snap.engineVotePerformance||[]){
    const net=x.netReturnPctAfterFees??x.netReturnPct??null;
    if(net===null||net===undefined||!Number.isFinite(Number(net)))continue;
    votes.push({runId,symbol:x.symbol,engine:x.engine,direction:x.direction,regime:regimes.get(x.symbol)||"UNKNOWN",horizonMinutes:Number(snap.horizonMinutes),net:Number(net)});
  }
  for(const x of d.hypotheticalSignalPerformance||[])signals.push({runId,symbol:x.symbol,direction:x.direction,firstTouch:x.firstTouch?.outcome||"NOT_RECORDED",net:x.netReturnPctAfterFees??null,fillStatus:x.fillStatus||"UNVERIFIED"});
}
const unique=new Map();
for(const x of votes)unique.set([x.runId,x.horizonMinutes,x.symbol,x.engine,x.direction].join("|"),x);
const clean=[...unique.values()],horizons=[...new Set(clean.map(x=>x.horizonMinutes))].sort((a,b)=>a-b);
const aggregate={
  schemaVersion:1,generatedAt:new Date().toISOString(),currentRunId:RUN_ID,
  methodology:"Completed historical reports already in reports/ plus the current completed scan. Engine votes are independent forward mark-to-market observations after reported fees, not executed trades. Missing returns are excluded. Each run/symbol/engine/direction/horizon contributes at most one observation.",
  coverage:{completedRuns:runs.length,runIds:runSummaries.map(x=>x.runId),voteObservations:clean.length,confirmedSignalFollowups:signals.length},
  runs:runSummaries,
  directionalByHorizon:horizons.flatMap(h=>["LONG","SHORT"].map(direction=>({horizonMinutes:h,direction,...stats(clean.filter(x=>x.horizonMinutes===h&&x.direction===direction))}))),
  byRegimeDirectionAndHorizon:horizons.flatMap(h=>group(clean.filter(x=>x.horizonMinutes===h),["regime","direction"]).map(x=>({...x,horizonMinutes:h}))),
  byEngineDirectionRegimeAndHorizon:horizons.flatMap(h=>group(clean.filter(x=>x.horizonMinutes===h),["engine","direction","regime"]).map(x=>({...x,horizonMinutes:h}))),
  signalFollowups:signals,
  caution:"This aggregation improves sample breadth but does not remove cross-run market correlation, selection bias, slippage, funding, or fill uncertainty. Do not promote strategy settings solely from directional-vote statistics."
};
fs.mkdirSync(DIR,{recursive:true});
const out=path.join(DIR,`research-aggregate-${RUN_ID}.json`);
fs.writeFileSync(out,JSON.stringify(aggregate,null,2)+String.fromCharCode(10));
console.log(JSON.stringify({output:out,coverage:aggregate.coverage,directionalByHorizon:aggregate.directionalByHorizon},null,2));
