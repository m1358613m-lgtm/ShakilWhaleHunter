"use strict";

// Final validation diagnostics. Regime is classified only from candles captured at scan time.
function validCandles(rows) {
  return Array.isArray(rows) ? rows.filter(c =>
    c && Number.isFinite(Number(c.time)) &&
    Number(c.close) > 0 && Number(c.high) > 0 && Number(c.low) > 0
  ).sort((a,b) => Number(a.time)-Number(b.time)) : [];
}
function classifyRegime(evidence) {
  const snapshot = evidence?.candleSnapshot || {};
  const rows = validCandles(snapshot.Hour1 || snapshot.Min60 || snapshot.Hour4);
  if (rows.length < 13) return { regime:"UNKNOWN", basis:"INSUFFICIENT_CLOSED_CANDLES", bars:rows.length };
  const window = rows.slice(-13);
  const closes = window.map(c => Number(c.close));
  const displacement = closes.at(-1) / closes[0] - 1;
  let path = 0;
  for (let i=1;i<closes.length;i++) path += Math.abs(closes[i]/closes[i-1]-1);
  const efficiency = path > 0 ? Math.abs(displacement)/path : 0;
  let regime = "RANGE_CHOP";
  if (displacement >= 0.012 && efficiency >= 0.35) regime = "UPTREND";
  else if (displacement <= -0.012 && efficiency >= 0.35) regime = "DOWNTREND";
  return {
    regime, basis:"12_INTERVAL_CLOSED_CANDLE_DISPLACEMENT_AND_EFFICIENCY",
    bars:window.length, displacementPct:+(displacement*100).toFixed(4),
    efficiencyRatio:+efficiency.toFixed(4)
  };
}
function summarize(rows) {
  const values=rows.filter(x=>x.netReturnPctAfterFees!==null && x.netReturnPctAfterFees!==undefined).map(x=>Number(x.netReturnPctAfterFees)).filter(Number.isFinite);
  const n=values.length, positive=values.filter(x=>x>0).length;
  const avg=n?values.reduce((a,b)=>a+b,0)/n:null;
  const sorted=[...values].sort((a,b)=>a-b);
  const median=!n?null:n%2?sorted[(n-1)/2]:(sorted[n/2-1]+sorted[n/2])/2;
  return {
    observations:n,positive,negative:values.filter(x=>x<0).length,
    hitRatePct:n?+(positive/n*100).toFixed(2):null,
    avgNetReturnPct:avg===null?null:+avg.toFixed(4),
    medianNetReturnPct:median===null?null:+median.toFixed(4)
  };
}
function grouped(rows, keys) {
  const map=new Map();
  for(const row of rows) {
    const key=keys.map(k=>row[k] ?? "UNKNOWN").join("|");
    if(!map.has(key)) map.set(key,{...Object.fromEntries(keys.map(k=>[k,row[k]??"UNKNOWN"])),rows:[]});
    map.get(key).rows.push(row);
  }
  return [...map.values()].map(g=>({...Object.fromEntries(keys.map(k=>[k,g[k]])),...summarize(g.rows)}))
    .sort((a,b)=>String(a.regime||"").localeCompare(String(b.regime||""))||String(a.direction||"").localeCompare(String(b.direction||""))||String(a.engine||"").localeCompare(String(b.engine||"")));
}
function runFinalValidationLab(evidence=[], marketSnapshots=[]) {
  const regimeBySymbol=new Map();
  const regimeAudit=[];
  for(const item of evidence||[]) {
    const result=classifyRegime(item);
    regimeBySymbol.set(item.symbol,result.regime);
    regimeAudit.push({symbol:item.symbol,...result});
  }
  const voteRows=[];
  for(const sample of marketSnapshots||[]) {
    for(const item of sample.engineVotePerformance||[]) {
      voteRows.push({
        symbol:item.symbol,engine:item.engine,direction:item.direction,
        regime:regimeBySymbol.get(item.symbol)||"UNKNOWN",
        horizonMinutes:sample.horizonMinutes,
        netReturnPctAfterFees:item.netReturnPctAfterFees
      });
    }
  }
  const signalRows=[];
  const latest=marketSnapshots?.at(-1);
  for(const item of latest?.hypotheticalSignalPerformance||[]) {
    signalRows.push({
      symbol:item.symbol,direction:item.direction,
      regime:regimeBySymbol.get(item.symbol)||"UNKNOWN",
      horizonMinutes:latest.horizonMinutes,
      netReturnPctAfterFees:item.netReturnPctAfterFees,
      firstTouch:item.firstTouch?.outcome||"NO_TOUCH_OR_NOT_OBSERVED"
    });
  }
  const byHorizonDirection=[];
  for(const horizon of [...new Set(voteRows.map(x=>x.horizonMinutes))].sort((a,b)=>a-b)) {
    for(const direction of ["LONG","SHORT"]) {
      byHorizonDirection.push({
        horizonMinutes:horizon,direction,
        ...summarize(voteRows.filter(x=>x.horizonMinutes===horizon&&x.direction===direction))
      });
    }
  }
  const byEngineDirectionRegime=[];
  for(const horizon of [...new Set(voteRows.map(x=>x.horizonMinutes))].sort((a,b)=>a-b)) {
    byEngineDirectionRegime.push(...grouped(voteRows.filter(x=>x.horizonMinutes===horizon),["engine","direction","regime"])
      .map(x=>({...x,horizonMinutes:horizon})));
  }
  const byRegimeDirection=[];
  for(const horizon of [...new Set(voteRows.map(x=>x.horizonMinutes))].sort((a,b)=>a-b)) {
    byRegimeDirection.push(...grouped(voteRows.filter(x=>x.horizonMinutes===horizon),["regime","direction"])
      .map(x=>({...x,horizonMinutes:horizon})));
  }
  return {
    methodology:{
      regime:"Scan-time 1h candles only; 12-interval displacement >= +/-1.2% and directional efficiency >=0.35 defines up/down trend; otherwise range/chop. Missing history is UNKNOWN.",
      familyVotes:"Each engine directional vote is measured independently using the existing forward mark-to-market return after 0.12% round-trip fees; not an executed trade.",
      limitations:"This is a diagnostic stratification, not a causal model. Small groups, correlated symbols, market-wide co-movement, slippage, funding and actual fills are not fully represented."
    },
    coverage:{
      symbolsWithRegime:regimeAudit.length,
      knownRegimeSymbols:regimeAudit.filter(x=>x.regime!=="UNKNOWN").length,
      unknownRegimeSymbols:regimeAudit.filter(x=>x.regime==="UNKNOWN").length,
      voteObservations:voteRows.length
    },
    regimeAudit,
    familyVotesByHorizonDirection:byHorizonDirection,
    familyVotesByEngineDirectionAndRegime:byEngineDirectionRegime,
    familyVotesByRegimeAndDirection:byRegimeDirection,
    confirmedSignalFollowup:signalRows
  };
}
module.exports={runFinalValidationLab};
