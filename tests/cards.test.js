import test from 'node:test';
import assert from 'node:assert/strict';
import {closingDecision, taskCard, initial, fold, toolName} from '../logic.js';
import {apply} from '../index.js';
import {cardForChildSessions, childRetryDisabled, createChildSession, currentReceipt, deliver, reviewedCard, reviewRouteForCard, taskActions, viewForTail} from '../actions.js';

const task={kind:'next_task',title:'核对列名',description:'检查导出表格的列名和说明。'};
for(const [q,labels] of [
  ['已完成。\n你想导出 PDF，还是 Markdown？',['导出 PDF','Markdown']],
  ['你希望「中文」还是「英文」？',['中文','英文']],
  ['需要我继续吗？',['好的','暂时不用']],
  ['还需要我补一组测试吗？',['好的','暂时不用']],
  ['Would you prefer CSV or JSON?',['CSV','JSON']],
  ['Shall we continue?',['Yes','Not now']],
  ['> 需要我继续吗？',null],['```text\n需要我继续吗？',null],['    需要我继续吗？',null],
  ['你想选择 A、B 还是 C？',null],['需要我继续吗？\n这是引用。',null],['已完成。需要我继续吗？',null],['文件在哪里？',null],['没有下一步。',null]
]) test(`末行：${q}`,()=>assert.deepEqual(closingDecision(q)?.labels??null,labels));

const ev=(type,data,seq=1)=>({type,seq,data:{turn:1,...data}});
const start=ev('turn/start',{}), call=ev('tool/call',{name:toolName,arguments:JSON.stringify(task),callId:'x'});
const result=ev('tool/result',{message:{toolCallId:'x'}}), end=ev('turn/end',{reason:{kind:'completed'}},6);
const answer=ev('assistant/message',{message:{content:[{type:'text',text:'需要我继续吗？'}]}});
const run=(...events)=>events.reduce(fold,initial());
test('普通追问优先于工具提议；没有问题时才显示独立任务',()=>{
  assert.equal(run(start,call,result,answer).visible,null);
  assert.equal(run(start,call,result,answer,end).visible.card.kind,'question');
  assert.deepEqual(run(start,call,result,end).visible,{seq:6,card:task});
  assert.equal(run(start,call,end).visible.card,null);
  assert.equal(run(start,call,ev('tool/result',{message:{toolCallId:'x',isError:true}}),end).visible.card,null);
  assert.equal(run(start,call,result,ev('turn/end',{reason:{kind:'aborted'}})).visible,null);
});
test('只采用最后一条助手答复，新一轮清除旧问题',()=>{
  assert.equal(run(start,answer,end).visible.card.kind,'question');
  assert.equal(run(start,answer,ev('assistant/message',{message:{content:[{type:'text',text:'已完成。'}]}}),end).visible.card,null);
  assert.equal(run(start,answer,end,ev('turn/start',{turn:2})).visible,null);
});
test('只接受可见正文，不允许隐藏指令或自定义操作',()=>{
  assert.equal(taskCard({...task,prompt:'other'}),null);assert.equal(taskCard({...task,title:'  '}),null);
  assert.equal(taskCard({...task,kind:'session_choice'}).kind,'session_choice');
});
test('宿主声明的 schema 能保存并恢复实际卡片',async()=>{
  let projection,tool;
  await apply({effect(){},on(){},connection:{fetch:{register(){}}},inject(){},sessionProjections:{register:async d=>{projection=d;}},tools:{register:d=>{tool=d;}},systemPrompt:{section(){}}},{enabled:{get:()=>true},childSessions:{get:()=>true},reviewModel:{get:()=>''}});
  assert.equal(await tool.execute(task),true); await assert.rejects(tool.execute({...task,kind:'other'}));
  let state=projection.init();for(const event of [start,call,result,end]) state=projection.stateSchema.parse(projection.apply(state,event));
  assert.deepEqual(projection.wire.viewSchema.parse(projection.wire.view(state)).card,task);
  const {card}=projection.wire.viewSchema.parse(run(start,answer,end).visible);
  assert.deepEqual(card,{kind:'question',labels:['好的','暂时不用'],description:'需要我继续吗？'});
  assert.ok(projection.wire.viewSchema.safeParse({seq:6,card:{kind:'question',labels:card.labels}}).success);
});
test('选择检查模型时仍允许助手提议，总开关关闭后拒绝提议',async()=>{
  let enabled=true,childSessions=true,tool,when,prompt;
  await apply({effect(){},on(){},inject(){},connection:{fetch:{register(){}}},sessionProjections:{register(){}},
    tools:{register(d,options){tool=d;when=options.when;}},systemPrompt:{section(d){prompt=d.text;}}},
    {enabled:{get:()=>enabled},childSessions:{get:()=>childSessions},reviewModel:{get:()=>'["p","m"]'}});
  assert.ok(when());assert.match(prompt(),/offer_task_card/);
  for(const kind of ['next_task','session_choice']) assert.equal(await tool.execute({...task,kind}),true);
  childSessions=false;assert.match(prompt(),/Do not use session_choice/);assert.equal(await tool.execute(task),true);
  enabled=false;assert.ok(!when());assert.equal(prompt(),'');await assert.rejects(tool.execute(task));
});
test('新版工具注册表在总开关切换后同步更新列表和单项查询',async()=>{
  let enabled=false,registry;
  await apply({effect(){},on(){},inject(){},connection:{fetch:{register(){}}},sessionProjections:{register(){}},
    tools:{include(source){registry=source;}},systemPrompt:{section(){}}},
    {enabled:{get:()=>enabled},childSessions:{get:()=>true},reviewModel:{get:()=>''}});
  assert.deepEqual(registry.getAll(),[]);
  enabled=true;
  const tool=registry.get(toolName);
  assert.equal(tool.name,toolName);
  assert.deepEqual(registry.getAll(),[tool]);
  assert.equal(registry.get('other'),undefined);
  assert.equal(await tool.execute(task),true);
  enabled=false;
  assert.deepEqual(registry.getAll(),[]);
  assert.equal(registry.get(toolName),undefined);
  await assert.rejects(tool.execute(task),/disabled/);
});
test('普通问题与明确任务不被检查模型覆盖，两种配置遵循同样的优先级',()=>{
  const route='["p","m"]';
  for(const kind of ['next_task','session_choice']){
    const offer=ev('tool/call',{...call.data,arguments:JSON.stringify({...task,kind})});
    const local=run(start,offer,result,answer,end).visible.card;
    assert.equal(local.kind,'question');
    assert.equal(reviewRouteForCard(local,route),'');
    const offered=run(start,offer,result,end).visible.card;
    assert.equal(offered.kind,kind);assert.equal(reviewRouteForCard(offered,route),'');
  }
  const failed=ev('tool/result',{message:{toolCallId:'x',isError:true}});
  for(const {card} of [run(start,call,failed,end).visible,run(start,end).visible]){
    assert.equal(reviewRouteForCard(card,route),route);
    assert.equal(reviewRouteForCard(card,''),'');
  }
});
test('明确询问执行位置时，有任务才提供真正的会话路由',async()=>{
  const placement={...task,kind:'session_choice'}, route='["p","m"]';
  const offer=ev('tool/call',{...call.data,arguments:JSON.stringify(placement)});
  for (const text of ['在这里继续，还是在新会话中开始？','在本次会话继续，还是另开一个？','你希望在这里修改文档，还是在新会话中修改？','你希望在这里修复文档，还是在新会话中修复？','要我在新会话中开始吗？','Would you prefer a new chat or this chat?']) {
    const ask=ev('assistant/message',{message:{content:[{type:'text',text}]}});
    const routed=run(start,offer,result,ask,end).visible.card;
    assert.deepEqual(routed,placement);
    const {ctx,calls,create}=setup();const target=taskActions(routed.kind,true).at(-1);
    await deliver(ctx,{requestId:'placement'},target,routed.title+'\n\n'+routed.description,origin,()=>{},create);
    assert.equal(calls[0][0],'create');assert.deepEqual(calls.at(-1),['open','child']);
    const question=run(start,ask,end).visible.card;
    assert.equal(question.kind,'question');assert.equal(reviewRouteForCard(question,route),route);
    assert.deepEqual(reviewedCard(question,placement),placement);
    for(const fallback of [null,task])assert.deepEqual(reviewedCard(question,fallback),question);
  }
  for(const text of ['你想修改这里的图标，还是新会话的按钮？','Would you prefer a screenshot of this chat or a screenshot of a new chat?']){
    const aboutUI=ev('assistant/message',{message:{content:[{type:'text',text}]}});
    const question=run(start,offer,result,aboutUI,end).visible.card;
    assert.equal(question.kind,'question');assert.equal(reviewRouteForCard(question,route),'');
    const {ctx,calls}=setup();await deliver(ctx,{requestId:'reply'},'here',question.labels[1],origin,()=>{});
    assert.deepEqual(calls.map(c=>c.slice(0,2)),[['using','parent'],['prompt',[{type:'text',text:question.labels[1]}]]]);
  }
  assert.deepEqual(reviewedCard(null,task),task);
});
test('开放问题中的“还是”不会产生选项或盖住独立建议',()=>{
  const text='为什么重试后还是失败？';
  const ask=ev('assistant/message',{message:{content:[{type:'text',text}]}});
  assert.equal(run(start,ask,end).visible.card,null);
  assert.deepEqual(run(start,call,result,ask,end).visible.card,task);
});
function setup(){
  const calls=[]; let reject=false;
  const session={getSnapshot:()=>({openState:'open'}),prompt:async(...args)=>{calls.push(['prompt',...args]);return reject?{ok:false,error:{message:'offline'}}:{ok:true,value:{accepted:true}};}};
  const ctx={sessions:{using:async(id,opts,cb)=>{calls.push(['using',id]);return cb({binding:{session}});}},uiWorkspace:{openSession:id=>calls.push(['open',id])}};
  return {ctx,calls,create:async(_sessions,parentId,id,text)=>{calls.push(['create',parentId,id,text]);if(reject)throw Error('offline');return 'child';},failure:v=>{reject=v;}};
}
const origin={id:'parent'};
test('普通建议提供次要的新会话操作，两个按钮各自只向所选会话发送正文',async()=>{
  const text=task.title+'\n\n'+task.description;
  const [newSession,here]=taskActions(task.kind,true);
  assert.deepEqual(taskActions(task.kind,true),['new','here']);
  assert.deepEqual(taskActions(task.kind,false),['here']);
  const current=setup();
  await deliver(current.ctx,{requestId:'offer'},here,text,origin,()=>{});
  assert.deepEqual(current.calls,[['using','parent'],['prompt',[{type:'text',text}],'queue',undefined,'offer']]);
  const fresh=setup(), attempt={requestId:'offer'};
  await deliver(fresh.ctx,attempt,newSession,text,origin,()=>{},fresh.create);
  assert.deepEqual(fresh.calls,[['create','parent',attempt.candidate,text],['open','child']]);
  assert.deepEqual(taskActions('session_choice',false),['here','new']);
});
test('关闭子会话时，历史和模型给出的会话选择仍可在当前会话执行',()=>{
  const placement={...task,kind:'session_choice'};
  const where=closingDecision('在这里继续，还是在新会话中开始？');
  const card=cardForChildSessions(reviewedCard(where,placement),false);
  assert.deepEqual(card,task);
  assert.deepEqual(taskActions(card.kind,false),['here']);
  assert.equal(cardForChildSessions(placement,true),placement);
  assert.equal(cardForChildSessions(where,true),where);
  assert.equal(cardForChildSessions(where,false),null);
  const checkFailed=reviewedCard(where,undefined);
  assert.equal(checkFailed,where);
  assert.equal(cardForChildSessions(checkFailed,false),null);
  const question=closingDecision('需要我继续吗？');
  assert.equal(cardForChildSessions(question,false),question);
});
test('关闭开关时只有发送未确认的子会话需提示到该会话核对',()=>{
  const receipt={action:'new',possiblySent:true};
  assert.equal(childRetryDisabled(receipt,false),true);
  assert.equal(childRetryDisabled(receipt,true),false);
  assert.equal(childRetryDisabled({...receipt,possiblySent:false},false),false);
  assert.equal(childRetryDisabled({...receipt,action:'here'},false),false);
});
test('正文序号和结束序号不同，仍匹配到正确回合',()=>{
  const view=run(start,answer,end).visible;
  assert.equal(viewForTail({seq:3,turn:{end}},view),view);
  assert.equal(viewForTail({seq:6,turn:{end:{seq:12}}},view),null);
});
test('明确拒绝可改投，重试复用候选会话 ID',async()=>{
  const a={requestId:'r'},ids=[];
  const fail=async (_sessions,_parent,id)=>{ids.push(id);return createChildSession(null,_parent,id,'t',async()=>Response.json({error:'capacity'},{status:429}));};
  for(let n=0;n<2;n++) await assert.rejects(deliver({sessions:{}},a,'new','t',origin,()=>{},fail));
  assert.match(ids[0],/^suggest-agent-/);assert.equal(ids[0],ids[1]);assert.ok(!a.possiblySent);
});
test('只有明确未入队才解除未确认状态并更换子代理 ID',async()=>{
  const {ctx,create}=setup(),a={action:'new'};
  const fail=async(s,p,id,text)=>createChildSession(s,p,id,text,async()=>Response.json({error:'not-submitted'},{status:409}));
  await assert.rejects(deliver(ctx,a,'new','t',origin,()=>{},async()=>{throw Error('offline');}));
  const first=a.candidate;
  await assert.rejects(deliver(ctx,a,'new','t',origin,()=>{},fail));
  assert.equal(a.possiblySent,false);
  await deliver(ctx,a,'new','t',origin,()=>{},create);
  assert.notEqual(first,a.candidate);
});
test('派发原文并等待目录确认原生父子关系',async()=>{
  let list={byId:{}};
  const sessions={list:{getSnapshot:()=>list},refresh:async()=>{list={byId:{child:{parentId:'parent',origin:'subagent'}}};}};
  const created=await createChildSession(sessions,'parent','child','正文',async(path,options)=>{
    assert.equal(path,'api/dsh-suggest-card.spawn');
    assert.equal(options.method,'POST');
    assert.deepEqual(JSON.parse(options.body),{sessionId:'child',parentId:'parent',text:'正文'});
    return Response.json({sessionId:'child'});
  });
  assert.equal(created,'child');
  await assert.rejects(createChildSession(sessions,'other','child','正文',async()=>Response.json({sessionId:'child'})),/not yet available/);
});
test('旧版未发送的回执可以重新创建，可能已发送的回执不能改投',()=>{
  const receipt={action:'new',candidate:'suggest-child-'+crypto.randomUUID(),target:'old'};
  assert.deepEqual(currentReceipt(receipt),{});
  assert.equal(currentReceipt({...receipt,possiblySent:true}).legacyUnconfirmed,true);
  assert.equal(currentReceipt({...receipt,done:true}).done,true);
});
test('新会话点击后直接发送，收到回执再导航',async()=>{
  const {ctx,calls,create}=setup(), a={requestId:'id'};
  await deliver(ctx,a,'new','标题\n\n说明',origin,()=>{},create);
  assert.deepEqual(calls,[['create','parent',a.candidate,'标题\n\n说明'],['open','child']]);assert.equal(a.done,true);
});
test('当前会话只发送原文，不新建、切换或读写草稿',async()=>{
  const {ctx,calls}=setup();await deliver(ctx,{requestId:'id'},'here','暂时不用',origin,()=>{});
  assert.deepEqual(calls,[['using','parent'],['prompt',[{type:'text',text:'暂时不用'}],'queue',undefined,'id']]);
});
test('未确认的发送重试复用已建会话和请求标识',async()=>{
  const {ctx,calls,failure,create}=setup(),a={requestId:'id'};failure(true);
  await assert.rejects(deliver(ctx,a,'new','t',origin,()=>{},create),/offline/);assert.ok(!a.done);
  assert.equal(a.possiblySent,true);
  failure(false);await deliver(ctx,a,'new','t',origin,()=>{},create);
  assert.deepEqual(calls,[['create','parent',a.candidate,'t'],['create','parent',a.candidate,'t'],['open','child']]);
});
