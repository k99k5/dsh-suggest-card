import test from 'node:test';
import assert from 'node:assert/strict';
import {apply} from '../index.js';
import {deliver} from '../actions.js';
import {newChildSessionId,childSessionPath} from '../child-session.js';

const text='检查结果\n\n只返回 PONG';
async function fixture(meta) {
  const calls=[], catalog=[], headers=new Map(), parent={id:'parent'},events=[];
  const result=Promise.withResolvers();
  let route, handler, owner=true, enabled=true, children=true, live=true;
  const archivedSessionIds=[];
  await apply({
    connection:{rpc:{handle(channel,fn){if(channel==='/dsh-suggest-card-child')handler=fn;}},admit:()=>({peer:{principal:{kind:owner?'owner':'guest'}}}),fetch:{register(spec){if(spec.path==='/'+childSessionPath)route=spec;}}},
    effect(){},on(){},inject(names,install){if(names.includes('subagents')||names.includes('webServer'))install(this);},
    sessionProjections:{register(){}},tools:{register(){}},systemPrompt:{section(){}},
    agents:{get:id=>live && id===parent.id?parent:undefined},
    typert:{lookups:{get:key=>({resolve:async id=>{assert.equal(key,'agent');if(id===parent.id){live=true;return parent;}}})}},
    workspaceRegistry:{archivedSessionIds},sessionPersistence:{stat:async id=>headers.get(id)},
    sessionQuery:{readSession:async()=>({events}),observeSession:async()=>({projections:{meta,values:{subagentCatalog:catalog}},[Symbol.dispose](){}})},
    subagents:{resolveMaxDepth:()=>2,async startActivation(spec){
      calls.push(spec);
      headers.set(spec.childId,{header:{origin:'subagent',parentSession:spec.parent.id}});
      catalog.push({id:spec.childId,label:spec.label,mode:'continuable'});
      return {childId:spec.childId,messageId:'accepted',result:result.promise};
    }},logger:{warn(){}},
  },{enabled:{get:()=>enabled},childSessions:{get:()=>children},reviewModel:{get:()=>''}});
  const post=(sessionId,body={})=>route.fetch(new Request('http://localhost/'+childSessionPath,{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({parentId:parent.id,sessionId,text,...body}),
  }));
  const rpc={call(channel,method,input){
    assert.equal(channel,'/dsh-suggest-card-child');
    return handler(method,input,new AbortController().signal,{principal:{kind:owner?'owner':'guest'}});
  }};
  return {rpc,post,calls,parent,result,headers,catalog,events,archivedSessionIds,owner:v=>owner=v,enabled:v=>enabled=v,children:v=>children=v,cold:()=>live=false};
}

test('子会话使用宿主连接，回执丢失后复用原编号并与 HTTP 共用去重',async()=>{
  const f=await fixture(),attempt={action:'new'};
  const sessions={list:{getSnapshot:()=>({byId:{[attempt.candidate]:{origin:'subagent',parentId:f.parent.id}}})}};
  const send=rpc=>deliver({sessions,get:()=>({rpc}),uiWorkspace:{openSession(){}}},attempt,'new',text,f.parent,()=>{});
  f.owner(false);
  await assert.rejects(send(f.rpc),/403/);
  assert.equal(f.calls.length,0);
  f.owner(true);
  await assert.rejects(send({async call(...args){await f.rpc.call(...args);throw Error('offline');}}),/offline/);
  const id=attempt.candidate;
  assert.equal(attempt.possiblySent,true);
  await send(f.rpc);
  assert.equal(attempt.target,id);
  assert.equal((await f.post(id)).status,200);
  assert.equal(f.calls.length,1);
});

test('原生后台派发不等执行结束，使用真实父代理和 parent 回传，只投一次',async()=>{
  const f=await fixture(),id=newChildSessionId();
  f.cold();
  const replies=await Promise.all([f.post(id,{cwd:'ignored',delivery:'caller'}),f.post(id)]);
  for(const reply of replies) assert.deepEqual(await reply.json(),{sessionId:id});
  assert.equal((await f.post(id)).status,200);
  assert.equal(f.calls.length,1);
  const [spec]=f.calls;
  assert.equal(spec.parent,f.parent);assert.equal(spec.childId,id);
  assert.equal(spec.provider,'spawn');assert.equal(spec.delivery,'parent');
  assert.equal(spec.maxDepth,2);
  assert.deepEqual(spec.prompt,[{type:'text',text}]);assert.equal(spec.cwd,undefined);
  assert.ok(spec.signal instanceof AbortSignal);
  f.result.resolve({output:'PONG',stopReason:'completed'});
});

test('只有同一父会话已登记的原生子代理可以确认重试',async()=>{
  const f=await fixture(),id=newChildSessionId();
  f.headers.set(id,{header:{parentSession:'parent'}});
  assert.equal((await f.post(id)).status,409);
  f.headers.set(id,{header:{parentSession:'parent',origin:'subagent'}});
  assert.deepEqual(await (await f.post(id)).json(),{error:'not-submitted'});
  f.events.push({type:'agent/inbox/spliced'});
  assert.deepEqual(await (await f.post(id)).json(),{error:'child-conflict'});
  f.headers.set(id,{header:{parentSession:'other',origin:'subagent'}});
  assert.equal((await f.post(id)).status,409);
  assert.equal(f.calls.length,0);
});

test('子代理目录投影停止时禁止换号重发',async()=>{
  const f=await fixture({subagentCatalog:{error:true}}),id=newChildSessionId();
  f.headers.set(id,{header:{parentSession:'parent',origin:'subagent'}});
  assert.deepEqual(await (await f.post(id)).json(),{error:'child-conflict'});
  assert.equal(f.calls.length,0);
});

test('非所有者、禁用、归档、空任务和无效父会话不派发',async()=>{
  const f=await fixture(),id=newChildSessionId();
  for(const toggle of [f.owner,f.enabled,f.children]){
    toggle(false);assert.equal((await f.post(id)).status,403);toggle(true);
  }
  for(const invalid of ['',null,'x'.repeat(5000)])assert.equal((await f.post(id,{text:invalid})).status,400);
  assert.equal((await f.post(id,{parentId:'missing'})).status,404);
  f.archivedSessionIds.push('parent');assert.equal((await f.post(id)).status,409);
  assert.equal(f.calls.length,0);
});
