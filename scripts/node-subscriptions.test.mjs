import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

const moduleUrl = (source) => `data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(source)).toString("base64")}`;
const dom = moduleUrl(readFileSync(new URL("../src/dom.ts", import.meta.url), "utf8"));
const model = moduleUrl(readFileSync(new URL("../src/node-model.ts", import.meta.url), "utf8"));
globalThis.nodeSubscriptionApi = {};
const api = moduleUrl("export const core=globalThis.nodeSubscriptionApi;");
const source = readFileSync(new URL("../src/node-subscriptions.ts", import.meta.url), "utf8")
  .replace('"./api"', JSON.stringify(api)).replace('"./dom"', JSON.stringify(dom)).replace('"./node-model"', JSON.stringify(model));
const { createSubscriptions } = await import(moduleUrl(source));
class Element {
  childNodes = []; attributes = {}; value = ""; disabled = false; hidden = false;
  append(...nodes) { this.childNodes.push(...nodes); }
  replaceChildren(...nodes) { this.childNodes = nodes; }
  setAttribute(key,value) { this.attributes[key]=value; }
  reportValidity() { return true; }
  focus() { document.activeElement=this; }
}
const all = node => [node,...node.childNodes.flatMap(all)];
const tick = () => new Promise(resolve=>setImmediate(resolve));
function setup(changed = async()=>{}) {
  globalThis.document={createElement:()=>new Element()};
  const modal={content:new Element(),actions:new Element(),open:false,token:0,
    show(title,options){this.open=true;this.token++;this.options=options;},
    valid(token){return this.open&&token===this.token;},
    error(value){this.issue=value;},onSubmit(submit){this.submit=submit;},
    async run(task){try{await task();return true;}catch(error){this.error(error);return false;}},
    close(){this.open=false;this.token++;this.options.cleanup();},mayLeave(){this.close();},
  };
  const cancellations=[],notices=[];let commits=0;
  Object.assign(nodeSubscriptionApi,{subscriptionCancel:async id=>{cancellations.push(id);},subscriptionCommit:async()=>{commits++;return ['source',{added:1,updated:0,removed:0}];}});
  const subscriptions=createSubscriptions(modal,changed,(message)=>notices.push(message),()=>{});
  subscriptions.render({settings:{profile:{subscriptions:[]}},runtime:{pid:null}});
  subscriptions.add();
  const field=all(modal.content).find(e=>e.type==='url');field.value='https://example.test/subscribe?private=fixture';
  const find=label=>[...all(modal.content),...all(modal.actions)].find(e=>e.textContent===label);
  return {modal,subscriptions,field,find,cancellations,notices,commits:()=>commits};
}
function ready(id){return {operationId:id,phase:'ready',sourceId:null,skipped:0,preview:{ticket:id,items:[{line:1,node:{name:'HK',protocol:'trojan',server:'h.test',port:443},error:null,duplicate:false}]}};}
test('cancel fetch retains input, scopes a late receipt, and announces a newer preview',async()=>{
  const f=setup();let finish;
  nodeSubscriptionApi.subscriptionPrepare=()=>new Promise(resolve=>{finish=resolve;});
  f.find('获取节点').onclick();assert.equal(f.find('取消获取').hidden,false);
  f.find('取消获取').onclick();assert.match(f.field.value,/private=fixture/);assert.equal(f.find('获取节点').disabled,false);
  finish({operationId:1});await tick();assert.deepEqual(f.cancellations,[1]);
  nodeSubscriptionApi.subscriptionPrepare=async()=>({operationId:2});nodeSubscriptionApi.subscriptionTask=async()=>ready(2);
  f.find('获取节点').onclick();await tick();
  assert.equal(f.find('添加 1 个节点').disabled,false);
  const status=all(f.modal.content).find(e=>e.attributes.role==='status');assert.match(status.textContent,/1 个可导入节点/);
  f.modal.close();assert.deepEqual(f.cancellations,[1,2]);
});
test('confirmed save remains successful when display reread fails and cleanup never cancels it',async()=>{
  const f=setup(async()=>{throw Error('read failed');});
  nodeSubscriptionApi.subscriptionPrepare=async()=>({operationId:3});nodeSubscriptionApi.subscriptionTask=async()=>ready(3);
  f.find('获取节点').onclick();await tick();f.find('添加 1 个节点').onclick();await tick();
  assert.equal(f.commits(),1);assert.equal(f.modal.open,false);assert.deepEqual(f.cancellations,[]);
  assert.ok(f.notices.some(message=>message.includes('已保存，读取显示失败')));
});
