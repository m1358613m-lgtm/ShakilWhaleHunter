#!/usr/bin/env node
"use strict";
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");
const {spawnSync}=require("node:child_process");
const html=fs.readFileSync("index.html","utf8");
const tags=[...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)];
const scripts=tags.filter(x=>!/\bsrc=/i.test(x[1])).map(x=>x[2]).filter(x=>x.trim());
if(scripts.length!==1)throw new Error("Expected one inline application script; found "+scripts.length);
const tmp=path.join(os.tmpdir(),"shakil-inline-check.js");
fs.writeFileSync(tmp,scripts[0]);
const check=spawnSync(process.execPath,["--check",tmp],{encoding:"utf8"});
fs.rmSync(tmp,{force:true});
if(check.status!==0)throw new Error(check.stderr||check.stdout||"Node syntax check failed");
const required=[
  "trigger=breakout||pullback;",
  'setupType=breakout?"BREAKOUT":pullback?"EMA20_PULLBACK":"NONE"',
  "Promise.all(tfNames.map(tf=>getKlines(symbol,tf,140)))",
  "mapLimit(market,4,async(t,i)=>{"
];
for(const token of required)if(!html.includes(token))throw new Error("Missing expected research fix: "+token);
console.log("PASS: inline JavaScript syntax and recovery assertions.");
