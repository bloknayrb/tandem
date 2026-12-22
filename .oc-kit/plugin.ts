import { HocuspocusProvider } from "@hocuspocus/provider"; import { WebSocket } from "ws"; import * as Y from "yjs"; import fs from "node:fs"; import { spawn, execSync } from "node:child_process";
const [ws,mcp]=[+process.env.TANDEM_PORT!,+process.env.TANDEM_MCP_PORT!]; const V=process.env.V, D=process.env.D!;
const base=`http://127.0.0.1:${mcp}`; const H={Origin:base,"Content-Type":"application/json"};
const api=async(p:string,b?:unknown)=>{const r=await fetch(base+p,{method:b?"POST":"GET",headers:H,...(b?{body:JSON.stringify(b)}:{})});return [r.status,await r.text()] as const};
const sleep=(n:number)=>new Promise(r=>setTimeout(r,n));
class WS extends WebSocket{constructor(u:any,p:any){super(u,p,{headers:{Origin:base}})}}
const until=async(what:string,f:()=>any,ms=20000)=>{const t=Date.now();for(;;){const v=await f();if(v){console.log("PASS",what,`${Date.now()-t}ms`);return v}if(Date.now()-t>ms){console.log("FAIL",what);return null}await sleep(100)}};
const wakes=()=>fs.readFileSync(process.env.FLOG!,"utf8").split("\n").filter(Boolean).map(l=>JSON.parse(l)).filter(l=>l.role==="user"&&/Automatic message from the Tandem plugin/.test(l.text)&&l.tools.length).length;
const pw=(fs.readFileSync(D+"/serve.log","utf8").match(/server password (\S+)/)||[])[1];
const OH:any={"content-type":"application/json",...(pw?{authorization:"Basic "+Buffer.from("opencode:"+pw).toString("base64")}:{})};
const oc=async(m:string,u:string,b?:unknown)=>{const r=await fetch(`http://127.0.0.1:${process.env.OCP}${u}`,{method:m,headers:OH,...(b?{body:JSON.stringify(b)}:{})});const t=await r.text();try{return JSON.parse(t)}catch{return t}};
let chat:Y.Map<any>, dm:Y.Map<any>, replies:Y.Map<any>, doc:Y.Doc, ctrl:Y.Doc, docId:string, k=0;
const attach=async()=>{const info=JSON.parse((await api("/api/info"))[1]);
 const room=async(name:string)=>{const doc=new Y.Doc();const p=new HocuspocusProvider({url:`ws://127.0.0.1:${ws}`,name,document:doc,token:info.generationId,WebSocketPolyfill:WS as any} as any);await new Promise<void>((r,j)=>{p.on("synced",()=>r());setTimeout(()=>j(new Error("sync "+name)),8000)});return doc};
 ctrl=await room("__tandem_ctrl__"); ctrl.transact(()=>ctrl.getMap("userAwareness").set("mode","tandem"),"browser"); chat=ctrl.getMap("chat");
 docId=JSON.parse((await api("/api/open",{filePath:process.env.DOC!}))[1]).data.documentId; await api("/api/integrations/walkthrough-confirm",{serverVersion:info.version});
 doc=await room(docId); dm=doc.getMap("annotations"); replies=doc.getMap("annotationReplies")};
const send=(text:string)=>{const id=`msg_rig_${Date.now()}_${k++}`;ctrl.transact(()=>chat.set(id,{id,author:"user",text,timestamp:Date.now(),read:false}),"browser");return id};
const answered=(id:string)=>[...chat.values()].some((m:any)=>m.author==="claude"&&m.replyTo===id);
await attach();
const s=V==="1"?await oc("POST","/session",{}):await oc("POST","/api/session",{}); const sid=(s.data??s).id; console.log("session",sid);
await sleep(1500); const early=send("before OpenCode used Tandem"); await sleep(4000); console.log(answered(early)||wakes()?"FAIL woke an unused session":"PASS no wake before use");
if(V==="1") await oc("POST",`/session/${sid}/prompt_async`,{agent:"plan",parts:[{type:"text",text:"use tandem please"}]}); else await oc("POST",`/api/session/${sid}/prompt`,{text:"use tandem please"});
await until("user's own turn answers the old message",()=>answered(early),25000); await sleep(2500);
let w=wakes(); const c1=send("hi"); await until("chat wakes it",()=>answered(c1)); await sleep(6000); console.log("wakes for one chat:",wakes()-w);
const aid=`ann_rig_${Date.now()}`; w=wakes();
doc.transact(()=>dm.set(aid,{id:aid,type:"comment",author:"user",audience:"outbound",content:"please look",status:"pending",timestamp:Date.now(),range:{from:0,to:5},textSnapshot:"Hello"}),"browser");
const rep=()=>[...replies.values()].filter((r:any)=>r.annotationId===aid&&r.author==="claude").length;
await until("comment wakes it",()=>rep()===1); await sleep(6000); console.log("wakes for one comment:",wakes()-w);
w=wakes(); await api("/api/annotation-reply",{documentId:docId,annotationId:aid,text:"and this?"});
await until("reply wakes it",()=>rep()===2); await sleep(6000); console.log("wakes for one reply:",wakes()-w);
w=wakes(); const b=[send("one"),send("two"),send("three")]; await until("three at once answered",()=>b.every(answered)); await sleep(6000); console.log("wakes for three at once:",wakes()-w);
if(V==="1"){const ms=await oc("GET",`/session/${sid}/message`); console.log("agents",[...new Set(ms.filter((m:any)=>m.info.role==="user").map((m:any)=>m.info.agent))].join(),"(want plan)")}
// restart Tandem
const pid=fs.readFileSync(process.env.SRVPID!,"utf8").trim(); try{execSync(process.platform==="win32"?`taskkill /T /F /PID ${pid}`:`pkill -P ${pid}; kill ${pid}`)}catch{} await sleep(3000);
const n=spawn(process.execPath,["--import","tsx","src/server/index.ts"],{detached:true,stdio:["ignore",fs.openSync(D+"/server2.log","a"),fs.openSync(D+"/server2.log","a")]}); fs.writeFileSync(process.env.SRVPID!,String(n.pid)); n.unref();
await until("Tandem back",async()=>{try{return (await api("/api/info"))[0]===200}catch{return false}}); await attach(); await sleep(7000);
const c2=send("after restart"); await until("answers after Tandem restarted",()=>answered(c2),30000);
console.log([...chat.values()].map((m:any)=>`${m.author}: ${m.text}`).join(" | ")); process.exit(0);
