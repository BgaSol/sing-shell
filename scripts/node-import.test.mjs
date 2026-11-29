import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { moduleUrl, dom, presentation } from "./node-test-modules.mjs";

globalThis.nodeImportApi = {};
const api = moduleUrl("export const core=globalThis.nodeImportApi;");
const file = moduleUrl(readFileSync(new URL("../src/import-file.ts", import.meta.url), "utf8"));
const source=readFileSync(new URL("../src/node-import.ts",import.meta.url),"utf8")
  .replace('"./api"',JSON.stringify(api)).replace('"./dom"',JSON.stringify(dom))
  .replace('"./import-file"',JSON.stringify(file)).replace('"./node-presentation"',JSON.stringify(presentation));
const { importNodes } = await import(moduleUrl(source));
class Element {
  childNodes=[]; attributes={};dataset={};value="";disabled=false;
  append(...nodes){this.childNodes.push(...nodes);}
  replaceChildren(...nodes){this.childNodes=nodes;}
  setAttribute(key,value){this.attributes[key]=value;}
  focus(){}
}
const all=node=>[node,...node.childNodes.flatMap(all)];
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function setup(){
  const timers=new Map();let timer=0;
  globalThis.document={createElement:()=>new Element()};
  globalThis.window={setTimeout:callback=>{timers.set(++timer,callback);return timer;},clearTimeout:id=>timers.delete(id)};
  const modal={content:new Element(),actions:new Element(),open:false,token:0,
    show(title,options){this.open=true;this.token++;this.options=options;},
    valid(token){return this.open&&this.token===token;},error(value){this.issue=value;},onSubmit(submit){this.submit=submit;},
    async run(task){try{await task();return true;}catch(error){this.error(error);return false;}},
    close(){this.open=false;this.token++;this.options.cleanup();},mayLeave(){this.close();},
  };
  nodeImportApi.profileCancel=async()=>{};
  return {modal,flush:()=>{for(const [id,callback] of timers){timers.delete(id);callback();}}};
}
const node=name=>({name,protocol:"vless",server:"fixture.test",port:443});
const item=(name,line=1)=>({line,node:node(name),error:null,duplicate:false});
test("late manual preview cannot restore a stale flag or commit ticket",async()=>{
  const f=setup();let finish;const requests=[],commits=[];
  nodeImportApi.profilePreview=async text=>{
    requests.push(text);
    if(requests.length===1)return new Promise(resolve=>finish=resolve);
    return {ticket:2,nodesRevision:4,items:[item("SG-02")]};
  };
  nodeImportApi.profileCommit=async(...args)=>commits.push(args);
  await importNodes(f.modal,0,async()=>{});
  const input=all(f.modal.content).find(e=>e.rows===6);
  input.value="日本";input.oninput();f.flush();await tick();
  input.value="SG-02";input.oninput();f.flush();
  finish({ticket:1,nodesRevision:3,items:[item("日本")]});await tick();await tick();
  assert.deepEqual(requests,["日本","SG-02"]);
  const images=all(f.modal.content).filter(e=>e.src);
  assert.deepEqual(images.map(e=>e.src),["/flags/sg.svg"]);
  assert.equal(await f.modal.submit(),true);
  assert.deepEqual(commits,[[2,4]]);
  await tick();
});
test("unknown and duplicate regions preserve counts, error text, and raw input",async()=>{
  const f=setup();
  const rows=[item("🇯🇵 日本"),item("工作节点",3),{...item("日本",4),duplicate:true},{line:6,node:null,error:"参数错误",duplicate:false}];
  nodeImportApi.profilePreview=async()=>({ticket:5,nodesRevision:1,items:rows});
  await importNodes(f.modal,0,async()=>{});
  const input=all(f.modal.content).find(e=>e.rows===6);
  input.value="raw input with blank lines";input.oninput();f.flush();await tick();
  const entries=all(f.modal.content);
  assert.ok(entries.some(e=>e.textContent==="2 个有效 · 1 个重复 · 1 个错误"));
  assert.ok(entries.some(e=>e.textContent==="第 6 行 · "));
  assert.ok(entries.some(e=>e.textContent==="参数错误"));
  assert.equal(entries.filter(e=>e.className?.includes("node-preview-line")&&"data-copyable" in e.attributes).length,4);
  assert.equal(input.value,"raw input with blank lines");
  assert.deepEqual(entries.filter(e=>e.src).map(e=>e.src),["/flags/jp.svg","/flags/unknown.svg","/flags/jp.svg"]);
  f.modal.close();await tick();
});
