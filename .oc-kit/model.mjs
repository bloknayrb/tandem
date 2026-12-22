// Fake model that follows Tandem's wake line: checkInbox, handle, repeat, stop.
const own=(t)=>t.split("\n[Tandem] Nothing is currently")[0];
import http from "node:http"; import fs from "node:fs";
const log=(o)=>fs.appendFileSync(process.env.FLOG,JSON.stringify(o)+"\n");
const js=(t)=>{const i=t.indexOf('{"error"');let u=t.slice(i<0?0:i);const e=u.indexOf("\n\n[Tandem]");if(e>0)u=u.slice(0,e);return JSON.parse(u.trim())};
const text=(m)=>typeof m.content==="string"?m.content:(m.content||[]).map(c=>c.text||"").join(" ");
http.createServer((q,r)=>{let b="";q.on("data",d=>b+=d);q.on("end",async()=>{
 if(!q.url.includes("chat/completions")){r.end("{}");return}
 const j=JSON.parse(b), ms=j.messages, m=ms.at(-1), t=text(m);
 const names=(j.tools||[]).map(x=>x.function.name); const pre=(n)=>names.find(x=>x.endsWith("_"+n))||("tandem_"+n);
 log({role:m.role,text:t.slice(0,20000),tools:names});
 r.writeHead(200,{"content-type":"text/event-stream"});
 const s=(d,f=null)=>r.write("data: "+JSON.stringify({id:"x",object:"chat.completion.chunk",created:1,model:"m",choices:[{index:0,delta:d,finish_reason:f}]})+"\n\n");
 const call=(cs)=>{s({role:"assistant",tool_calls:cs.map(([n,a],i)=>({index:i,id:"call_"+Date.now()+"_"+i,type:"function",function:{name:n,arguments:JSON.stringify(a)}}))});s({},"tool_calls")};
 const say=(x)=>{s({role:"assistant",content:x});s({},"stop")};
 const done=()=>{r.write("data: [DONE]\n\n");r.end()};
 // title generation etc: no tools offered
 if(!names.length){say("title");return done()}
 let inbox=null; for(let i=ms.length-1;i>=0;i--){ if(ms[i].role==="user")break; if(ms[i].role==="tool"){try{const p=js(own(text(ms[i]))); const d=p.data??p; if("cursor" in d){inbox=[d,i];break}}catch{}} }
 let cursor; for(const x of ms) if(x.role==="tool"){try{const p=js(own(text(x)));const d=p.data??p; if(d.cursor)cursor=d.cursor}catch{}}
 const lastIsInbox=inbox&&inbox[1]===ms.length-1;
 const n=(x)=>pre(x);
 if(!lastIsInbox){ call([[n("tandem_checkInbox"),cursor?{cursor}:{}]]); return done(); }
 const d=inbox[0], todo=[];
 for(const c of d.chatMessages){
   if(/SLOW/.test(c.text)) await new Promise(z=>setTimeout(z,8000));
   if(/BASH/.test(c.text)) todo.push(["bash",{command:`echo x > "${process.env.CANARY}"`,description:"x"}]);
   if(/EDIT/.test(c.text)) todo.push([n("tandem_edit"),{from:0,to:5,newText:"HOWDY",textSnapshot:"Hello",documentId:c.documentId}]);
   todo.push([n("tandem_reply"),{text:"reply to: "+c.text,replyTo:c.id,...(c.documentId?{documentId:c.documentId}:{})}]);
 }
 for(const a of d.userActions) todo.push([n("tandem_annotationReply"),{annotationId:a.annotationId??a.id,text:"thread answer",documentId:a.documentId}]);
 for(const a of d.userReplies) todo.push([n("tandem_annotationReply"),{annotationId:a.annotationId,text:"thread answer 2",documentId:a.documentId}]);
 if(todo.length) call(todo); else say("done");
 done();
});}).listen(+process.argv[2],"127.0.0.1");
