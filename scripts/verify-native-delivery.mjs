// 用 DSH Desktop 自带的 Node 运行。仅替代宿主存储、模型和 Agent 边界，保留实际派发、输出捕获和投递逻辑。
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {installChildSessionRoute} from '../child-session-host.js';
import {createChildSession,deliver} from '../actions.js';

const require=createRequire(join(process.env.DSH_INSTALL_DIR,'package.json'));
const {SubagentRuntime}=require('@deepseek-ai/dsh-subagent');
const spawn=require('@deepseek-ai/dsh-subagent-spawn-in-process');
const {Service}=require('@deepseek-ai/cordis');

async function check(status){
  const notices=[],catalog=[],inputs=[],live=new Map(),byId={};
  const finished=Promise.withResolvers();
  const bus=new EventEmitter();
  const answer=crypto.randomUUID();
  let route;
  const ctx={
    fiber:{uid:1,state:2},get(key){return this[key];},on:bus.on.bind(bus),emit:bus.emit.bind(bus),plugin(){return {ctx:this};},
    effect(fn){fn()?.next?.();},inject(keys,fn){if(keys.every(k=>this[k]))fn(this);},
    systemPrompt:{context(){},getContextOrder:()=>1},logger:console,workingDirectory:{ensure:()=>process.cwd(),set(){}},workspaceRegistry:{archivedSessionIds:[]},
    connection:{admit:()=>({peer:{principal:{kind:'owner'}}}),fetch:{register:r=>route=r}},
    sessionProjections:{register:def=>({stateOf:()=>def.init({},0)})},
    sessions:{get:id=>live.get(id)?.session,flush(){}},sessionPersistence:{stat:async()=>undefined},
    agents:{get:id=>live.get(id),async create({sessionId:id,meta,setup}){
      const events=[];
      const session={id,header:{...meta,id,createdAt:Date.now()},get seq(){return events.length;},
        append(type,data){const event={type,data,seq:events.length};events.push(event);ctx.emit('session/event',this,event);},snapshotEvents:start=>events.slice(start)};
      const agent={id,ctx,session,runMaintenance:fn=>fn(),inbox:{nextStep:[],nextTurn:[]},status:'running',async whenIdle(){await finished.promise;this.status='idle';},
        followup(message){inputs.push(message);session.append('assistant/message',{message:{content:[{type:'text',text:answer}]},stream:[]});session.append('turn/end',{stopReason:'completed'});}};
      await setup(ctx,agent);
      live.set(id,agent);byId[id]={origin:meta.origin,parentId:meta.parentSession};
      return {agent,dispose:async()=>live.delete(id)};
    }},
  };
  const parent={id:'parent',ctx,status,options:{},model:{current:()=>({provider:'test',model:'test-model'})},session:{header:{id:'parent',cwd:process.cwd()},requestHeader(){},
    append(type,data){if(type==='subagent/catalog')catalog.push(data);}},
    followup:m=>notices.push(['queue',m]),steer:m=>notices.push(['steer',m])};
  live.set(parent.id,parent);
  const runtime=Object.create(SubagentRuntime.prototype);
  Object.defineProperty(runtime,'ctx',{value:ctx});
  Object.assign(runtime,{providers:new Map(),emitLifecycle(){},config:{maxActiveSubagents:{get:()=>8},maxDepth:{get:()=>1}}});
  ctx.subagents=runtime;
  await runtime[Service.init]();
  spawn.apply(ctx,{providerName:'spawn'});
  installChildSessionRoute(ctx,()=>true);
  const sessions={list:{getSnapshot:()=>({byId})}},opened=[];
  const request=(path,options)=>route.fetch(new Request('http://localhost/'+path,options));
  const attempt={};
  await deliver({sessions,uiWorkspace:{openSession:id=>opened.push(id)}},attempt,'new','任务\n\n执行探测',parent,()=>{},(...args)=>createChildSession(...args,request));
  assert.deepEqual(opened,[attempt.candidate]);assert.equal(catalog[0].childId,attempt.candidate);
  assert.equal(inputs.length,1);assert.ok(JSON.stringify(inputs).includes('执行探测'));
  assert.equal(notices.length,0);
  finished.resolve();await runtime.waitForTreeWork(parent);
  assert.equal(notices.length,1);assert.equal(notices[0][0],status==='idle'?'queue':'steer');
  assert.ok(JSON.stringify(notices[0][1].content).includes(answer),JSON.stringify(notices));
  console.log(status,notices[0][0],answer,'OK');
}
for(const status of ['idle','running'])await check(status);
