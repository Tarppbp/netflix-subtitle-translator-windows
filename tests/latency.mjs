// Local integration benchmark. No Netflix login, media, browser profile or network subtitles.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import vm from "node:vm";

const base = process.argv[2] ? resolve(process.argv[2]) : resolve("extension");
const model = "qwen3:4b-instruct";
const endpoint = "http://127.0.0.1:17434/api/chat";
const edge = process.env.EDGE_EXECUTABLE ?? join(process.env["ProgramFiles(x86)"] ?? "C:/Program Files (x86)",
  "Microsoft", "Edge", "Application", "msedge.exe");
const cues = [
  "今、何時？", "お母さんには、まだ言わないでくれ。", "田中さんはまだ来てないの？",
  "もうすぐ着くよ。", "待って、鍵を忘れた！", "大丈夫、私が持ってる。",
  "駅まで走ろう。", "どうして黙ってたの？", "心配かけたくなかったんだ。",
  "もういいよ。", "それ、本気で言ってるの？", "明日、またここで会おう。"
];
const read = file => readFile(join(base, file), "utf8");
const version = JSON.parse(await read("manifest.json")).version;
const files = {"/settings.js": await read("settings.js"), "/player.js": await read("player.js")};
const warm = await fetch(endpoint, {method:"POST", redirect:"error", headers:{"Content-Type":"application/json"},
  body: JSON.stringify({model, messages:[], stream:false, keep_alive:"5m", options:{num_ctx:2048}})});
if (!warm.ok) throw new Error("Start the project engine with qwen3:4b-instruct first");
await warm.json();
let listener, requests = 0;
vm.runInNewContext(await read("worker.js"), {
  AbortSignal, AbortController, setTimeout, clearTimeout,
  chrome: {runtime: {onMessage: {addListener: fn => { listener = fn; }}}},
  fetch(url, options) {
    if (url !== endpoint) throw new Error("Unexpected endpoint");
    requests++;
    return fetch(url, options);
  }
});
const profile = await mkdtemp(join(tmpdir(), "subtitle-latency-"));
let hold, result;
const html = `<!doctype html><meta charset="utf-8">
<style>${await read("player.css")}</style><video style="width:800px;height:400px"></video>
<div class="player-timedtext"><div class="player-timedtext-text-container"></div></div>
<img src="/hold"><script>
const cues = ${JSON.stringify(cues)};
let root;
const attach = Element.prototype.attachShadow;
Element.prototype.attachShadow = function(o) { root = attach.call(this, o); return root; };
window.chrome ??= {};
chrome.runtime = {id:"fixture", async sendMessage(message) {
  if (message.type === "desktopSettings") return {desktop:{enabled:true,chineseOnly:true}};
  return (await fetch("/work", {method:"POST",body:JSON.stringify(message)})).json();
}};
</script><script src="/settings.js"></script><script src="/player.js"></script>
<script>
const wait = ms => new Promise(resolve=>setTimeout(resolve,ms));
(async () => {
  await wait(100);
  const line = document.querySelector(".player-timedtext-text-container");
  const results = [];
  for (const cue of [...cues,...cues]) {
    const start = performance.now();
    const shown = new Promise((resolve,reject)=>{
      const observer = new MutationObserver(()=>{
        if(!root.host.isConnected || !root.textContent) return;
        observer.disconnect();
        clearTimeout(timer);
        resolve({text:root.textContent,ms:Math.round(performance.now()-start)});
      });
      const timer = setTimeout(()=>reject(Error("Timed out at cue "+results.length)),9000);
      observer.observe(root,{childList:true,subtree:true,characterData:true});
      observer.observe(document.body,{childList:true});
    });
    line.textContent = cue;
    results.push(await shown);
    await wait(45);
  }
  return results;
})().catch(error=>({error:error.message})).then(result=>fetch("/result",{method:"POST",body:JSON.stringify(result)}));
</script>`;
const server = createServer(async (req, res) => {
  if (req.url === "/watch/1") return res.writeHead(200, {"Content-Type":"text/html;charset=utf-8"}).end(html);
  if (req.url === "/hold") { hold = res; return; }
  if (Object.hasOwn(files, req.url))
    return res.writeHead(200, {"Content-Type":"text/javascript;charset=utf-8"}).end(files[req.url]);
  if (req.method !== "POST" || req.headers.origin !== "http://127.0.0.1:" + server.address().port)
    return res.writeHead(404).end();
  let body = "";
  for await (const chunk of req) body += chunk;
  const msg = JSON.parse(body);
  if (req.url === "/result") { result = msg; res.end(); hold.end(); return; }
  if (req.url !== "/work" || msg.type !== "translate" || msg.model !== model || !cues.includes(msg.cue) ||
      !msg.context.every(line=>cues.includes(line))) return res.writeHead(403).end();
  const sender = {url:"https://www.netflix.com/watch/1",tab:{id:1},documentId:"fixture"};
  if (!listener(msg,sender,reply=>res.end(JSON.stringify(reply)))) res.end("{}");
});
try {
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const browser = spawn(edge, ["--headless=new","--no-first-run","--dump-dom","--user-data-dir="+profile,
    "http://127.0.0.1:"+server.address().port+"/watch/1"], {windowsHide:true,stdio:"ignore"});
  const timer = setTimeout(()=>browser.kill(),60000);
  try {
    const code = await new Promise((resolve,reject)=>{browser.on("error",reject);browser.on("close",resolve);});
    if (code || result?.length !== cues.length * 2) throw Error(result?.error || "Edge benchmark failed");
    const summarize = group => {
      const sorted = group.map(r=>r.ms).sort((a,b)=>a-b);
      const p = q=>sorted[Math.ceil(q*group.length)-1];
      return {n:group.length,p50:p(.5),p95:p(.95),ms:sorted};
    };
    const first = result.slice(0,cues.length);
    const replay = result.slice(cues.length);
    if (requests !== cues.length || replay.some((r,i)=>r.text!==first[i].text)) throw Error("Replay mismatch");
    console.log(JSON.stringify({version, requests, fresh:summarize(first),replay:summarize(replay)}));
    first.forEach((r,i)=>console.log(cues[i],r.text));
  } finally { clearTimeout(timer); }
} finally {
  server.close();
  const child = relative(resolve(tmpdir()), resolve(profile));
  if (!isAbsolute(child) && /^subtitle-latency-[a-z0-9]+$/i.test(child))
    await rm(profile, {recursive:true,force:true,maxRetries:6,retryDelay:300}).catch(()=>{});
}
