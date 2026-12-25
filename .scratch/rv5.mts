import { readFileSync } from "node:fs";
import { PmdLayout, prepareForLayout, wasm } from "../src/server/file-io/pmd/layout-engine.ts";
const mod = await wasm.compile(readFileSync("vendor/pmd-web/pmd.wasm"));
const src = readFileSync(`tests/fixtures/pmd/${process.argv[2]}.pmd`, "utf8").replace(/\r\n/g, "\n");
const p = prepareForLayout(src); if (!p.ok) throw 1;
console.log(new PmdLayout(mod, p.text).record().split("\n").slice(0, Number(process.argv[3])).map(l=>l.slice(0,220)).join("\n"));
