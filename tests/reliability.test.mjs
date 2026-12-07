import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createIdentityStore } from "../src/identity-cache.mjs";
import { requestWithRetry, DownloadError, parseRetryAfter, abortableDelay } from "../src/request-utils.mjs";
import { createTaskQueue } from "../src/task-queue.mjs";

const tempRoot=path.resolve(os.tmpdir());
const dir=fs.mkdtempSync(path.join(tempRoot,"hongguo-reliability-test-"));
after(()=>{
 assert.equal(path.dirname(path.resolve(dir)),tempRoot);
 assert.ok(path.basename(dir).startsWith("hongguo-reliability-test-"));
 fs.rmSync(dir,{recursive:true,force:true,maxRetries:3,retryDelay:100});
});
const identity={device_id:"12345",iid:"98765",cdid:"unit-test-device"};
let seq=0;
function store(register,options={}) { return createIdentityStore({cacheFile:path.join(dir,`identity-${++seq}.json`),register,...options}); }
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test("315 concurrent identity requests share one registration and one valid cached identity", async()=>{
 let calls=0;
 const s=store(async()=>{calls++;await tick();return identity;});
 const values=await Promise.all(Array.from({length:315},()=>s.get()));
 assert.equal(calls,1);assert.ok(values.every(v=>v.device_id===identity.device_id));
 for(let i=0;i<10;i++)await s.get();assert.equal(calls,1);
 assert.deepEqual(Object.keys(values[0]).sort(),["cdid","device_id","iid"]);
});

test("one cancelled waiter does not abort a registration needed by another waiter", async()=>{
 let resolve,sharedSignal;
 const s=store(({signal})=>{sharedSignal=signal;return new Promise(r=>resolve=r);});
 const a=new AbortController(),b=new AbortController();
 const first=assert.rejects(s.get({signal:a.signal}),{name:"AbortError"});
 const second=s.get({signal:b.signal});await tick();
 a.abort();await first;assert.equal(sharedSignal.aborted,false);
 resolve(identity);assert.deepEqual(await second,identity);
});

test("last cancelled waiter aborts registration and does not populate the cache", async()=>{
 let calls=0,sharedSignal;
 const s=store(({signal})=>{
   calls++;sharedSignal=signal;
   if(calls>1)return Promise.resolve(identity);
   return new Promise((resolve,reject)=>signal.addEventListener("abort",()=>reject(signal.reason),{once:true}));
 });
 const controller=new AbortController();
 const rejected=assert.rejects(s.get({signal:controller.signal}),{name:"AbortError"});
 await tick();controller.abort();await rejected;await tick();
 assert.equal(sharedSignal.aborted,true);
 assert.deepEqual(await s.get(),identity);assert.equal(calls,2);
});

test("valid legacy search identity is reused; expired in-memory identity is refreshed once", async()=>{
 let current=1000000000,calls=0;
 const legacy=path.join(dir,"legacy.json");
 fs.writeFileSync(legacy,JSON.stringify({...identity,at:current}));
 const s=store(async()=>{calls++;return identity;},{legacyFiles:[legacy],now:()=>current,ttl:1000});
 assert.deepEqual(await s.get(),identity);assert.equal(calls,0);
 current+=1001;await Promise.all([s.get(),s.get()]);assert.equal(calls,1);
});

test("registration business refusal is shared and cooled down instead of repeated for each episode", async()=>{
 let calls=0,current=1000000000;
 const s=store(async()=>{calls++;throw new DownloadError("注册被拒绝",{stage:"register",code:"REGISTRATION_REJECTED",attempts:1});},{now:()=>current});
 const results=await Promise.allSettled(Array.from({length:100},()=>s.get()));
 assert.ok(results.every(r=>r.status==="rejected"));assert.equal(calls,1);
 await assert.rejects(s.get(),e=>e.retryAt===current+300000&&e.message.includes("300 秒"));assert.equal(calls,1);
 current+=300001;await assert.rejects(s.get());assert.equal(calls,2);
});

test("network errors retry same request at most three attempts with backoff", async()=>{
 let calls=0;const waits=[],urls=[];
 const r=await requestWithRetry("https://unit.test/media?token=secret",{}, {
   stage:"download",timeoutMs:1000,read:"buffer",
   wait:async ms=>waits.push(ms),fetchImpl:async url=>{urls.push(url);calls++;if(calls<3)throw new TypeError("fetch failed");return new Response("ok");},
 });
 assert.equal(r.attempts,3);assert.equal(calls,3);assert.deepEqual(waits,[1000,2000]);assert.equal(new Set(urls).size,1);
});

test("media connection failure switches once to API backup within the original attempt budget",async()=>{
 const primary="https://primary.test/media",backup="https://backup.test/media";
 const urls=[],waits=[];
 const result=await requestWithRetry(primary,{}, {
   stage:"download",read:"buffer",backupUrl:backup,wait:async ms=>waits.push(ms),
   fetchImpl:async url=>{
     urls.push(url);
     if(url===primary)throw new TypeError("fetch failed",{cause:{code:"UND_ERR_CONNECT_TIMEOUT"}});
     return new Response("video bytes");
   },
 });
 assert.deepEqual(urls,[primary,backup]);assert.deepEqual(waits,[1000]);
 assert.equal(result.attempts,2);assert.equal(result.usedBackup,true);
 urls.length=0;waits.length=0;
 await assert.rejects(requestWithRetry(primary,{}, {
   stage:"download",backupUrl:backup,wait:async ms=>waits.push(ms),
   fetchImpl:async url=>{urls.push(url);throw new TypeError("fetch failed",{cause:{code:"UND_ERR_CONNECT_TIMEOUT"}});},
 }),e=>e.attempts===3);
 assert.deepEqual(urls,[primary,backup,backup]);assert.deepEqual(waits,[1000,2000]);
});

test("media HTTP refusals never switch nodes, even if a later request fails to connect",async()=>{
 const primary="https://primary.test/media",backup="https://backup.test/media";
 for(const status of [403,429,503]){
   const urls=[];
   await assert.rejects(requestWithRetry(primary,{}, {
     stage:"download",backupUrl:backup,wait:async()=>{},
     fetchImpl:async url=>{urls.push(url);return new Response("refused",{status,headers:{"Retry-After":"1"}});},
   }),e=>e.httpStatus===status);
   assert.ok(urls.every(url=>url===primary));assert.equal(urls.length,status===403?1:3);
 }
 const urls=[];
 await assert.rejects(requestWithRetry(primary,{}, {
   stage:"download",backupUrl:backup,wait:async()=>{},
   fetchImpl:async url=>{
     urls.push(url);
     if(urls.length===1)return new Response("limited",{status:429,headers:{"Retry-After":"1"}});
     throw new TypeError("fetch failed",{cause:{code:"UND_ERR_CONNECT_TIMEOUT"}});
   },
 }));
 assert.deepEqual(urls,[primary,primary,primary]);
});

test("backup switching is unavailable to registration and metadata requests",async()=>{
 for(const stage of ["register","series","streams"]){
   const urls=[];
   await assert.rejects(requestWithRetry("https://primary.test/request",{}, {
     stage,backupUrl:"https://backup.test/request",wait:async()=>{},
     fetchImpl:async url=>{urls.push(url);throw new DOMException("timeout","TimeoutError");},
   }),e=>e.attempts===3);
   assert.deepEqual(urls,Array(3).fill("https://primary.test/request"));
 }
});

test("media backup shares the remaining wait budget and cancellation stops it",async()=>{
 const primary="https://primary.test/media",backup="https://backup.test/media";
 const urls=[],waits=[];
 await assert.rejects(requestWithRetry(primary,{}, {
   stage:"download",backupUrl:backup,wait:async ms=>waits.push(ms),
   fetchImpl:async url=>{
     urls.push(url);
     if(url===primary)throw new DOMException("timeout","TimeoutError");
     return new Response("limited",{status:429,headers:{"Retry-After":"30"}});
   },
 }),e=>e.attempts===2&&e.autoRetryStopped);
 assert.deepEqual(urls,[primary,backup]);assert.deepEqual(waits,[1000]);
 const controller=new AbortController();urls.length=0;
 await assert.rejects(requestWithRetry(primary,{signal:controller.signal},{
   stage:"download",backupUrl:backup,
   wait:async()=>{controller.abort();controller.signal.throwIfAborted();},
   fetchImpl:async url=>{urls.push(url);throw new TypeError("fetch failed");},
 }),{name:"AbortError"});
 assert.deepEqual(urls,[primary]);
});

test("429 Retry-After is honored; HTTP 403 and JSON parse errors are not retried", async()=>{
 let calls=0;const waits=[];
 const result=await requestWithRetry("https://unit.test/request",{}, {
   stage:"streams",wait:async ms=>waits.push(ms),fetchImpl:async()=>++calls===1?new Response("busy",{status:429,headers:{"Retry-After":"9"}}):Response.json({code:0}),
 });
 assert.equal(result.attempts,2);assert.deepEqual(waits,[9000]);
 calls=0;await assert.rejects(requestWithRetry("https://unit.test/refusal",{}, {
   stage:"register",fetchImpl:async()=>{calls++;return new Response("no",{status:403});},
 }),e=>e.httpStatus===403&&e.attempts===1);assert.equal(calls,1);
 calls=0;await assert.rejects(requestWithRetry("https://unit.test/json",{}, {
   stage:"series",fetchImpl:async()=>{calls++;return new Response("bad json");},
 }),e=>e.code==="INVALID_RESPONSE"&&e.attempts===1);assert.equal(calls,1);
 assert.equal(parseRetryAfter("Wed, 21 Oct 2015 07:28:10 GMT",Date.parse("Wed, 21 Oct 2015 07:28:00 GMT")),10000);
});

test("long Retry-After stops automatic retries without shortening the server wait",async()=>{
 for(const seconds of ["31","86400","2147484"]){
   let calls=0;const waits=[],before=Date.now();
   await assert.rejects(requestWithRetry("https://unit.test/long-wait",{}, {
     stage:"download",wait:async ms=>waits.push(ms),
     fetchImpl:async()=>{calls++;return new Response("busy",{status:429,headers:{"Retry-After":seconds}});},
   }),e=>e.attempts===1&&e.autoRetryStopped&&e.retryAfterMs===Number(seconds)*1000&&e.retryAt>=before+Number(seconds)*1000&&e.message.includes("停止自动重试"));
   assert.equal(calls,1);assert.deepEqual(waits,[]);
 }
});

test("automatic backoff has a cumulative thirty-second budget",async()=>{
 let calls=0;const waits=[];
 await assert.rejects(requestWithRetry("https://unit.test/cumulative-wait",{}, {
   stage:"streams",wait:async ms=>waits.push(ms),
   fetchImpl:async()=>{calls++;return new Response("busy",{status:503,headers:{"Retry-After":"20"}});},
 }),e=>e.attempts===2&&e.autoRetryStopped&&Number.isFinite(e.retryAt));
 assert.equal(calls,2);assert.deepEqual(waits,[20000]);
});

test("unrepresentable Retry-After never enters a timer or overflows a date",async()=>{
 for(const seconds of ["Infinity","9".repeat(400),"8640000000000000"]){
   let calls=0;const waits=[];
   assert.equal(parseRetryAfter(seconds),null);
   await assert.rejects(requestWithRetry("https://unit.test/overflow",{}, {
     stage:"register",wait:async ms=>waits.push(ms),
     fetchImpl:async()=>{calls++;return new Response("busy",{status:429,headers:{"Retry-After":seconds}});},
   }),e=>e.attempts===1&&e.retryAt===null&&e.retryAfterMs===null&&e.retryAfterUnbounded&&e.autoRetryStopped);
   assert.equal(calls,1);assert.deepEqual(waits,[]);
 }
 assert.throws(()=>abortableDelay(2147483648),RangeError);
 assert.throws(()=>abortableDelay(Infinity),RangeError);
});

test("registration preserves long and unrepresentable 429 cooldown without repeated requests",async()=>{
 let calls=0,current=1000000000;
 const s=store(async()=>{calls++;throw new DownloadError("HTTP 429",{stage:"register",httpStatus:429,retryAfterMs:86400000});},{now:()=>current});
 await assert.rejects(s.get(),e=>e.retryAt===current+86400000);
 current+=31000;await assert.rejects(s.get(),e=>e.retryAt===1000000000+86400000);assert.equal(calls,1);
 const indefinite=store(async()=>{calls++;throw new DownloadError("HTTP 429",{stage:"register",httpStatus:429,retryAfterMs:null,retryAfterUnbounded:true});},{now:()=>current});
 await assert.rejects(indefinite.get(),e=>e.retryAt===null);
 current+=86400000;await assert.rejects(indefinite.get(),e=>e.retryAt===null&&e.retryAfterMs===null);assert.equal(calls,2);
});

test("body read failure and timeout are retried, caller cancellation is never retried", async()=>{
 let calls=0;
 await assert.rejects(requestWithRetry("https://unit.test/timeout",{}, {
   stage:"download",wait:async()=>{},fetchImpl:async()=>{calls++;throw new DOMException("timed out","TimeoutError");},
 }),e=>e.attempts===3&&e.stage==="download");assert.equal(calls,3);
 calls=0;const result=await requestWithRetry("https://unit.test/body",{}, {
   stage:"download",read:"buffer",wait:async()=>{},fetchImpl:async()=>{
     calls++;return {ok:true,arrayBuffer:async()=>{if(calls===1)throw new TypeError("terminated");return new Uint8Array([1,2]).buffer;}};
   },
 });assert.equal(result.attempts,2);
 const controller=new AbortController();calls=0;
 await assert.rejects(requestWithRetry("https://unit.test/cancel",{signal:controller.signal},{
   stage:"download",fetchImpl:async()=>{calls++;throw new TypeError("fetch failed");},
   wait:async()=>{controller.abort();controller.signal.throwIfAborted();},
 }),{name:"AbortError"});assert.equal(calls,1);
});

test("timeout remains active while awaiting the response body",async()=>{
 let calls=0;
 const keepAlive=setTimeout(()=>{},1000);
 try {
   await assert.rejects(requestWithRetry("https://unit.test/stalled-body",{}, {
     stage:"download",read:"buffer",timeoutMs:5,wait:async()=>{},
     fetchImpl:async(url,{signal})=>{
       calls++;
       return {ok:true,arrayBuffer:()=>new Promise((resolve,reject)=>signal.addEventListener("abort",()=>reject(signal.reason),{once:true}))};
     },
   }),e=>e.attempts===3&&e.message.includes("请求超时"));
   assert.equal(calls,3);
 } finally { clearTimeout(keepAlive); }
});

test("retry failed episodes preserves successes and failure details without leaking signed URLs",async()=>{
 const calls=[],records=[];let fail=true;
 const q=createTaskQueue({outRoot:()=>path.join(dir,"downloads"),getSettings:()=>({concurrency:2}),recordFailure:r=>records.push(r),
   downloadOne:async vid=>{calls.push(vid);if(vid==="bad"&&fail)throw new DownloadError("network https://unit.test/media?token=secret",{stage:"download",attempts:3,httpStatus:503});return {size:120001};},
 });
 const t=q.create({title:"retry",sid:"s",episodes:[{idx:1,vid:"good"},{idx:2,vid:"bad"}]});
 await tick();assert.equal(q.snap(t).status,"failed");assert.equal(q.snap(t).done,1);
 assert.equal(q.snap(t).failures[0].attempts,3);assert.equal(records.length,1);
 assert.ok(!JSON.stringify(records).includes("secret"));assert.ok(!JSON.stringify(q.snap(t)).includes("https://"));
 fail=false;assert.equal(q.retry(t.id),t);assert.equal(q.retry(t.id),null);await tick();
 assert.equal(q.snap(t).status,"completed");assert.equal(q.snap(t).done,2);assert.equal(q.snap(t).failed,0);
 assert.deepEqual(q.snap(t).failures,[]);assert.deepEqual(calls,["good","bad","bad"]);
});
