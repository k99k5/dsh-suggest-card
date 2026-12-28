import test from 'node:test';
import assert from 'node:assert/strict';
import {installReviews,parseReview,collect} from '../review.js';
import {childSessionsEnabled,visibleCard,createSettings,loadModels} from '../settings.js';
import * as actions from '../actions.js';

test('宿主目录失败时尝试插件接口，两者均失败时只返回安全诊断码',async()=>{
  const unavailable=async()=>{throw Error('private');};
  const list=[{id:'["p","m"]',label:'P · M'}];
  assert.deepEqual(await loadModels(unavailable,undefined,async()=>Response.json(list)),list);
  const forbidden=async()=>new Response('private',{status:403});
  await assert.rejects(loadModels(unavailable,undefined,forbidden),{message:'RPC / HTTP 403'});
  await assert.rejects(loadModels(undefined,undefined,forbidden),{message:'NO-RPC / HTTP 403'});
  await assert.rejects(loadModels(async()=>({ok:true,value:{groups:[],failures:[{}]}}),undefined,forbidden),{message:'PROVIDERS / HTTP 403'});
  await assert.rejects(loadModels(async()=>({ok:false,error:{message:'private'}}),undefined,forbidden),{message:'RPC / HTTP 403'});
});

test('客户端目录成功时读取 value.groups，不请求返回 400 的备用接口',async()=>{
  let calls=0;
  const fallback=async()=>{calls++;return new Response(null,{status:400});};
  const value={groups:[{id:'p',models:[{id:'m'}]}],failures:[]};
  const catalog=async()=>({ok:true,value});
  assert.deepEqual(await loadModels(catalog,undefined,fallback),[{id:'["p","m"]',label:'p · m'}]);
  value.groups=[];
  assert.deepEqual(await loadModels(catalog,undefined,fallback),[]);
  assert.equal(calls,0);
});

test('设置页使用宿主目录，原接口不可用且部分提供商失败时仍保留可选模型',async()=>{
  let models,failed,effect;
  const React={createElement(){},useSyncExternalStore:(_,read)=>read(),useEffect:fn=>{effect=fn;},
    useState:value=>[value,next=>{if(value===null)models=next;if(value===false)failed=next;}]};
  const form={getSnapshot:()=>({status:'ready',value:{}})};
  const catalog=async()=>({ok:true,value:{groups:[{id:'p',name:'供应商',models:[{id:'m',name:'模型'}]}],failures:[{id:'other'}]}});
  const {Page}=createSettings(React,form,key=>key,catalog);
  Page();const cleanup=effect();
  await new Promise(resolve=>setImmediate(resolve));cleanup();
  assert.equal(failed,false);
  assert.deepEqual(models,[{id:'["p","m"]',label:'供应商 · 模型'}]);
});

const txt=text=>({type:'text',text});
const events=[{type:'turn/start',data:{turn:2}},
  {type:'user/message',surfaceOp:'append',data:{source:{kind:'user',rpcId:'test'},content:[txt('请求'),{type:'image',data:'hidden'}]}},
  {type:'user/message',surfaceOp:'append',data:{source:{kind:'agent-context'},content:[txt('private')]}},
  {type:'tool/result',data:{secret:'private'}},
  {type:'assistant/message',data:{turn:2,message:{content:[{type:'reasoning',text:'private'},txt('继续吗？')]}}},
  {type:'turn/end',data:{turn:2,reason:{kind:'completed'}}}].map((e,seq)=>({...e,seq}));
const end=events.at(-1),session={id:'session',header:{},isOwnSeq:()=>true,snapshotEvents:(a,b)=>events.slice(a,b)};
test('只提取本轮用户文字和最终回复',()=>{const s={turn:2,user:'',reply:''};for(const e of events)collect(s,e);assert.deepEqual(s,{turn:2,user:'请求',reply:'继续吗？'});});
test('非所有者参与时丢弃本轮文字并停止收集',()=>{const s={turn:2,user:'owner',reply:''};collect(s,{...events[1],data:{...events[1].data,source:{kind:'user',principal:{kind:'guest'}}}});for(const e of events)collect(s,e);assert.deepEqual(s,{turn:2,user:'',reply:'',blocked:true});});
test('总开关只采纳已确认配置',()=>{assert.ok(visibleCard({status:'ready',value:{enabled:true}}));assert.ok(!visibleCard({status:'ready',value:{enabled:false}}));assert.ok(!visibleCard({status:'loading'}));});
test('子会话分组只使用已保存的开关，与建议卡总开关无关',()=>{
  assert.equal(childSessionsEnabled({status:'ready',value:{enabled:false,childSessions:true}}),true);
  assert.equal(childSessionsEnabled({status:'ready',value:{enabled:true,childSessions:false}}),false);
  assert.equal(childSessionsEnabled({status:'loading'}),false);
  assert.equal(childSessionsEnabled(undefined),false);
});
test('快捷回复只展示实际末行问题，不采用模型补写的说明',()=>{
  const raw=JSON.stringify({kind:'question',labels:['继续','不用'],description:'模型改写'});
  assert.deepEqual(parseReview(raw,'已完成检查。\r\n继续排查吗？\n'),{kind:'question',labels:['继续','不用'],description:'继续排查吗？'});
});
test('无卡和问答结果校验',()=>{
  assert.equal(parseReview('{"kind":"none"}',''),null);assert.deepEqual(parseReview('{"kind":"question","labels":["继续","不用"]}','继续吗？').labels,['继续','不用']);
  assert.throws(()=>parseReview('{"kind":"question","labels":["X","Y"]}','已完成。'));
  assert.throws(()=>parseReview('{"kind":"next_task","title":"A","description":"B","prompt":"hidden"}',''));
});
test('有效回合只检查一次，刷新和关闭状态不触发，非所有者不可读取',async()=>{
  let handler,calls=0,route=JSON.stringify(['p','m']),enabled=true,owner=true;const routes={};
  const llm={async *stream(o){calls++;assert.equal(o.provider,'p');assert.equal(o.model,'m');assert.deepEqual(JSON.parse(o.messages[0].content[0].text),{user:'请求',reply:'继续吗？'});yield {type:'text-delta',text:'{"kind":"next_task","title":"A","description":"B"}'};yield {type:'finish',reason:{kind:'stop'}};}};
  let handle;
  const rpc={
    handle(channel,fn){assert.equal(channel,'/dsh-suggest-card');handle=fn;},
    call(channel,method,payload,signal){
      assert.equal(channel,'/dsh-suggest-card');
      return handle(method,payload,signal,{principal:{kind:owner?'owner':'remote'}});
    }
  };
  installReviews({llm,on:(_,fn)=>handler=fn,effect(){},inject(_,fn){fn(this);},connection:{rpc,admit:()=>({peer:{principal:{kind:owner?'owner':'remote'}}}),fetch:{register(r){routes[r.path]=r.fetch;}}}},{enabled:{get:()=>enabled},reviewModel:{get:()=>route}});
  const read=()=>routes['/api/dsh-suggest-card.result'](new Request(`http://localhost/x?key=session:${end.seq}`));
  assert.equal((await (await read()).json()).status,'missing');
  let reads=0;
  const early=actions.loadReview(`session:${end.seq}`,new AbortController().signal,()=>{reads++;return read();});
  enabled=false;handler(session,end);enabled=true;handler(session,{...end,data:{...end.data,reason:{kind:'aborted'}}});assert.equal(calls,0);
  for(const e of events){
    if(e===events[3]){
      handler(session,{type:'tool/call',data:{turn:2,name:'offer_task_card',callId:'offer',arguments:JSON.stringify({kind:'next_task',title:'C',description:'D'})}});
      handler(session,{type:'tool/result',data:{turn:2,message:{toolCallId:'offer',isError:false}}});
    }
    handler(session,e);
  }
  handler(session,end);await Promise.resolve();assert.equal(calls,1);
  assert.equal((await early).card.title,'A');assert.equal(reads,2);
  assert.equal((await (await read()).json()).card.title,'A');await read();assert.equal(calls,1);
  const viaRpc=()=>actions.loadReview(`session:${end.seq}`,new AbortController().signal,async()=>new Response(null,{status:400}),rpc);
  assert.equal((await viaRpc()).card.title,'A');assert.equal(calls,1);
  owner=false;await assert.rejects(viaRpc(),/forbidden/);owner=true;
  route='other';assert.equal((await viaRpc()).status,'disabled');
  owner=false;assert.equal((await read()).status,403);owner=true;route='';assert.equal((await (await read()).json()).card,null);
});

test('检查未登记时有限重读，明确无建议、停用或失败时立即结束',async()=>{
  for(const status of ['missing','none','disabled','error']){
    let reads=0;
    const value=await actions.loadReview('session:6',new AbortController().signal,async()=>{
      reads++;return Response.json({status,card:null});
    });
    assert.equal(value.status,status);assert.equal(reads,status==='missing'?4:1);
  }
});
test('离开回合取消重试，拒绝访问不重试',async()=>{
  const c=new AbortController();let calls=0;
  const pending=actions.loadReview('session:6',c.signal,async()=>{calls++;return Response.json({status:'missing'});});
  setTimeout(()=>c.abort(),10);
  await assert.rejects(pending,{name:'AbortError'});assert.equal(calls,1);
  await assert.rejects(actions.loadReview('session:6',new AbortController().signal,async()=>{calls++;return new Response(null,{status:403});}),/403/);
  assert.equal(calls,2);
});
