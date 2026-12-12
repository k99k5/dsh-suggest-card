import test from 'node:test';
import assert from 'node:assert/strict';
import {apply} from '../index.js';
import {newChildSessionId} from '../child-session.js';

async function fixture() {
  const cwd = 'C:\\work';
  const headers = new Map([['parent',{id:'parent',cwd}],['other',{id:'other',cwd}]]);
  const writes = [], attached = ['parent','other'];
  let route, failAttach = false, owner = true, enabled = true, childSessions = true;
  const workspace = {path:cwd,sessionIds:attached,async attachSession(id) {
    if (failAttach) throw Error('failed');
    if (!attached.includes(id)) attached.push(id);
  }};
  await apply({
    connection:{admit:()=>({peer:{principal:{kind:owner?'owner':'guest'}}}),fetch:{register(spec){if(spec.methods.includes('POST'))route=spec;}}},
    effect(){},on(){},inject(names,install){if(names.includes('sessions'))install(this);},
    sessionProjections:{register(){}},tools:{register(){}},systemPrompt:{section(){}},
    sessions:{get:()=>undefined,prepare:(id,{meta})=>({header:{id,isSeeded:false,...meta}})},
    get:()=>({resolve:async()=>({id:'standard'})}),
    workspaceRegistry:{archivedSessionIds:[],list:()=>[workspace]},
    sessionPersistence:{stat:async id=>headers.has(id)?{header:headers.get(id)}:undefined,async create(header){
      writes.push(header);
      return {async flush(){headers.set(header.id,header);},async close(){}};
    }},logger:{warn(){}},
  },{enabled:{get:()=>enabled},childSessions:{get:()=>childSessions},reviewModel:{get:()=>''}});
  const post = (parentId,sessionId) => route.fetch(new Request('http://localhost'+route.path,{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({parentId,sessionId,cwd:'untrusted'}),
  }));
  return {post,writes,headers,attached,fail:value=>{failAttach=value;},owner:value=>{owner=value;},
    enableCards:value=>{enabled=value;},enableChildren:value=>{childSessions=value;}};
}

test('同一个操作只创建一个普通子会话，目录和预设由宿主决定',async()=>{
  const f=await fixture(), id=newChildSessionId();
  const receipts=await Promise.all([f.post('parent',id),f.post('parent',id)]);
  for (const receipt of receipts) assert.deepEqual(await receipt.json(),{sessionId:id});
  assert.deepEqual(f.writes,[{id,isSeeded:false,cwd:'C:\\work',parentSession:'parent',agentPreset:'standard'}]);
  assert.ok(f.attached.includes(id));
  assert.equal((await f.post('other',id)).status,409);
});

test('加入工作区失败后复用已持久化的子会话重试，非所有者不创建会话',async()=>{
  const f=await fixture(), id=newChildSessionId();
  f.owner(false);
  assert.equal((await f.post('parent',id)).status,403);
  assert.equal(f.writes.length,0);
  f.owner(true); f.fail(true);
  assert.equal((await f.post('parent',id)).status,503);
  assert.ok(f.headers.has(id)); assert.ok(!f.attached.includes(id));
  f.fail(false);
  assert.deepEqual(await (await f.post('parent',id)).json(),{sessionId:id});
  assert.equal(f.writes.length,1);
  assert.ok(f.attached.includes(id));
});

test('任一开关关闭时宿主拒绝创建，恢复后无需重新注册路由',async()=>{
  const f=await fixture(), id=newChildSessionId();
  f.enableChildren(false);
  assert.equal((await f.post('parent',id)).status,403);
  f.enableChildren(true);
  f.enableCards(false);
  assert.equal((await f.post('parent',id)).status,403);
  assert.equal(f.writes.length,0);
  f.enableCards(true);
  assert.equal((await f.post('parent',id)).status,200);
  f.enableChildren(false);
  assert.equal((await f.post('parent',id)).status,403);
  assert.equal(f.writes.length,1);
});
