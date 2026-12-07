import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { createTaskQueue } from "../src/task-queue.mjs";
import { safeTitle } from "../src/app-paths.mjs";
import { downloadOne } from "../src/hgdl.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const runDir = fs.mkdtempSync(path.join(here, "run-"));
const tick = () => new Promise(r => setImmediate(r));
function harness(concurrency = 1) {
  const settings = { concurrency, quality: "720p" }, pending = [], events = [];
  const q = createTaskQueue({
    outRoot: () => path.join(runDir, "downloads"), getSettings: () => settings,
    broadcast: (event, data) => events.push({ event, data }),
    downloadOne: (vid, dest, { signal }) => new Promise((resolve, reject) => {
      const p = { vid, signal, resolve: () => resolve({ size: 120000 }), reject };
      pending.push(p); signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  });
  return { q, pending, settings, events };
}
const eps = (n, prefix = "v") => Array.from({length:n}, (_,i) => ({idx:i+1, vid:prefix+(i+1)}));

test("paused head does not block another task; cancelled fetch aborts and frees slot", async () => {
  const {q,pending}=harness();
  const a=q.create({title:"A",sid:"a",episodes:eps(3)});
  q.act(a.id,"pause");
  const b=q.create({title:"B",sid:"b",episodes:eps(1,"b")});
  assert.equal(pending.length,1);
  pending[0].resolve(); await tick();
  assert.equal(pending[1].vid,"b1");
  q.act(b.id,"cancel"); await tick();
  assert.ok(pending[1].signal.aborted);
  assert.equal(q.snap(b).status,"cancelled");
  assert.equal(q.snap(b).failed,0);
  assert.equal(pending.length,2);
  q.act(a.id,"resume");
  assert.equal(pending[2].vid,"v2");
  pending[2].resolve(); await tick(); pending[3].resolve(); await tick();
  assert.equal(q.snap(a).status,"completed");
  assert.equal(q.snap(a).done,3);
  assert.equal(q.snap(a).sid,"a");
});

test("resume fills all free concurrency slots; terminal tasks cannot be resumed", async () => {
  const {q,pending}=harness(3);
  const a=q.create({title:"parallel",sid:"parallel",episodes:eps(6)});
  assert.equal(pending.length,3); q.act(a.id,"pause");
  pending.slice(0,3).forEach(p=>p.resolve()); await tick();
  assert.equal(pending.length,3); assert.equal(q.snap(a).status,"paused");
  q.act(a.id,"resume"); assert.equal(pending.length,6);
  pending.slice(3).forEach(p=>p.resolve()); await tick();
  q.act(a.id,"resume"); assert.equal(q.snap(a).status,"completed");
});

test("cancel a paused task clears pause and leaves other queued tasks runnable", async () => {
  const {q,pending}=harness();
  const a=q.create({title:"paused-cancel",sid:"a",episodes:eps(2)});
  q.act(a.id,"pause");
  const b=q.create({title:"after-cancel",sid:"b",episodes:eps(1,"b")});
  q.act(a.id,"cancel"); await tick();
  assert.equal(q.snap(a).paused,false); assert.equal(pending[1].vid,"b1");
  pending[1].resolve(); await tick(); assert.equal(q.snap(b).status,"completed");
});

test("failed episodes settle; title paths stay inside the download directory", async () => {
  const {q,pending,events}=harness();
  const a=q.create({title:"..",sid:"failure",episodes:[{idx:1,vid:"v"},{idx:1,vid:"duplicate"},{idx:"../x",vid:"bad"}]});
  assert.equal(q.snap(a).total,1);
  assert.equal(path.basename(a.dir),"未命名");
  assert.equal(safeTitle("CON"),"_CON");
  pending[0].reject(Error("offline failure")); await tick();
  assert.equal(q.snap(a).status,"failed");
  assert.ok(events.some(e=>e.event==="ep" && e.data.sid==="failure" && !e.data.ok));
});

test("existing complete episodes are skipped and partial files are retried", async () => {
  const {q,pending}=harness();
  const dir=path.join(runDir,"downloads","existing"); fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,"001.mp4"),Buffer.alloc(120001));
  fs.writeFileSync(path.join(dir,"002.mp4"),Buffer.alloc(20));
  const a=q.create({title:"existing",sid:"s",episodes:eps(2)});
  assert.equal(pending.length,1); assert.equal(pending[0].vid,"v2");
  pending[0].resolve(); await tick(); assert.equal(q.snap(a).done,2);
});

test("download writes atomically and cancellation reaches metadata and media requests", async () => {
  const realFetch = globalThis.fetch;
  const dest = path.join(runDir, "atomic", "001.mp4");
  const bytes = Buffer.alloc(120005, 5);
  let hold = false, mediaStarted, mediaSignal;
  const requested = [];
  globalThis.fetch = async (url, opts) => {
    requested.push({ url, signal: opts.signal });
    opts.signal.throwIfAborted();
    if (url.includes("device_register")) return Response.json({device_id_str:"12345",install_id_str:"56789"});
    if (url.includes("multi_video_model")) return Response.json({video_list:[{main_url:"https://unit.test/video.mp4",video_meta:{definition:"720p"},encrypt_info:{encrypt:0}}]});
    mediaSignal=opts.signal;
    if (!hold) return new Response(bytes);
    mediaStarted();
    return new Promise((resolve,reject)=>opts.signal.addEventListener("abort",()=>reject(opts.signal.reason),{once:true}));
  };
  try {
    const result = await downloadOne("unit-video",dest,{prefer:"720p"});
    assert.equal(result.size,bytes.length);
    assert.deepEqual(fs.readFileSync(dest),bytes);
    assert.deepEqual(fs.readdirSync(path.dirname(dest)),["001.mp4"]);
    hold = true;
    const controller = new AbortController();
    const started = new Promise(resolve=>mediaStarted=resolve);
    const rejected = assert.rejects(downloadOne("cancel",dest,{signal:controller.signal}),{name:"AbortError"});
    await started; controller.abort(); await rejected;
    assert.ok(mediaSignal.aborted);
    assert.ok(requested.slice(-3).every(r=>r.signal.aborted));
    assert.deepEqual(fs.readFileSync(dest),bytes);
    assert.deepEqual(fs.readdirSync(path.dirname(dest)),["001.mp4"]);
    const calls=requested.length;
    await assert.rejects(downloadOne("aborted",dest,{signal:controller.signal}),{name:"AbortError"});
    assert.equal(requested.length,calls);
  } finally { globalThis.fetch = realFetch; }
});

test("GUI starts from arbitrary cwd, serves assets/local index and persists data separately", async () => {
  const data=path.join(runDir,"data"); fs.mkdirSync(data,{recursive:true});
  const index = { items: [{ sid: "test-series", title: "离线回归测试剧", tags: [] }], total: 1 };
  fs.mkdirSync(path.join(data,"out","index"),{recursive:true});
  fs.writeFileSync(path.join(data,"out","index","library.json"),JSON.stringify(index));
  const cwd=path.join(runDir,"elsewhere"); fs.mkdirSync(cwd,{recursive:true});
  const ready=path.join(data,"ready.json");
  const child=spawn(process.execPath,["--import",pathToFileURL(path.join(here,"deny-network.mjs")).href,path.join(here,"../src/gui.mjs")],{
    cwd,env:{...process.env,HG_DATA_DIR:data,HG_DEFAULT_SAVE_DIR:path.join(runDir,"saved"),HG_READY_FILE:ready,PORT:"0"},stdio:["ignore","pipe","pipe"],windowsHide:true,
  });
  let log="";child.stderr.on("data",b=>log+=b);child.stdout.on("data",b=>log+=b);
  try {
    for(let i=0;i<100&&!fs.existsSync(ready);i++) await new Promise(r=>setTimeout(r,30));
    assert.ok(fs.existsSync(ready),log);
    const info=JSON.parse(fs.readFileSync(ready)); assert.ok(info.port>0);
    const base=`http://127.0.0.1:${info.port}`;
    assert.equal((await(await fetch(base+"/api/health")).json()).app,"hongguo");
    assert.match(await(await fetch(base+"/")).text(),/红果/);
    assert.equal((await fetch(base+"/favicon.ico")).status,200);
    assert.equal((await fetch(base+"/icon.svg")).status,200);
    let r=await fetch(base+"/api/settings",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({quality:"480p",concurrency:3})});
    assert.equal(r.status,200);assert.equal((await r.json()).quality,"480p");
    assert.equal(JSON.parse(fs.readFileSync(path.join(data,"settings.json"))).concurrency,3);
    const keyword=index.items.find(i=>i.title).title;
    const result=await(await fetch(base+"/api/search?q="+encodeURIComponent(keyword))).json();
    assert.ok(result.list.some(v=>v.title===keyword));
    r=await fetch(base+"/api/settings",{method:"POST",headers:{origin:"https://untrusted.example","content-type":"application/json"},body:"{}"});
    assert.equal(r.status,403);
    // A settings write failure is returned to the caller without replacing in-memory settings.
    fs.mkdirSync(path.join(data,"settings.json.tmp"));
    r=await fetch(base+"/api/settings",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({quality:"360p"})});
    assert.equal(r.status,500);
    assert.equal((await(await fetch(base+"/api/settings")).json()).quality,"480p");
    assert.deepEqual(fs.readdirSync(cwd),[]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve=>child.once("exit",resolve));
      child.kill(); await exited;
    }
  }
});
