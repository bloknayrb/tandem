import { readFileSync } from "node:fs";
import { PmdLayout, prepareForLayout, wasm } from "../src/server/file-io/pmd/layout-engine.ts";
const mod = await wasm.compile(readFileSync("vendor/pmd-web/pmd.wasm"));
const src = readFileSync(`tests/fixtures/pmd/${process.argv[2]}.pmd`, "utf8").replace(/\r\n/g, "\n");
const p = prepareForLayout(src); if (!p.ok) throw 1;
const rec = new PmdLayout(mod, p.text).record().split("\n");
const want = process.argv[3];
let show = false;
for (const l of rec) { const a = l.split(" "); if (a[0]==="block") show = a.slice(1).join(" ").startsWith(want+" ")||a[1]===want; if (a[0]==="page") show=false; if (show || a[0]==="font") if(show) console.log(l.slice(0,200)); }
