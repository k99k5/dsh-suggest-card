import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {build} from 'esbuild';
import {initial,fold} from '../logic.js';

test('下一轮早于发送确认时，原轮次仍展示只读问题、说明和选项',async()=>{
  const bundle=await build({entryPoints:['client-entry.js'],bundle:true,write:false,plugins:[{
    name:'workspace-stub',setup(b){
      b.onLoad({filter:/ui-workspace\.generated\.js$/},()=>({contents:'export const createWorkspaceClient=()=>({inject:[],apply(){}})'}));
    },
  }]});
  const settings={status:'ready',value:{enabled:true,reviewModel:''}};
  const answer='要我现在打包新版 Runner 吗？';
  let view=[{type:'turn/start',data:{turn:1}},
    {type:'assistant/message',data:{turn:1,message:{content:[{type:'text',text:`构建通过。\n\n${answer}`}]}}},
    {type:'turn/end',seq:6,data:{turn:1,reason:{kind:'completed'}}}].reduce(fold,initial()).visible;
  const receipt=Promise.withResolvers(),storage=new Map();
  let factory,tail;
  runInNewContext(bundle.outputFiles[0].text,{window:{__ModuleLoader__:{load:m=>{factory=m.factory;}}},crypto,
    sessionStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)}});
  const react={memo:f=>f,useSyncExternalStore:(_,get)=>get(),useState:v=>[typeof v==='function'?v():v,()=>{}],
    createElement:(type,props,...children)=>typeof type==='function'?type(props):{type,props,children:children.flat()}};
  const ctx={workspaces:{},get(){},effect(){},inject(keys,fn){if(keys.includes('slots'))fn(ctx);},
    configForms:{get:()=>({getSnapshot:()=>settings})},locale:{bind:()=>key=>key},
    slots:{inject:(_,fn)=>fn(),register:({name},fn)=>{if(name==='conversation.chat.turnTail')tail=fn;}},
    sessions:{using:()=>receipt.promise}};
  factory(()=>react).apply(ctx);
  const render=(sessionId='a')=>tail({sessionId,turn:{end:{seq:6}},useProjection:(_,select)=>select(view),
    useAccess:()=>true,useRemoteAccess:()=>false,useSessions:()=>'/project'});
  const find=(node,type)=>node?.type===type?[node]:node?.children?.flatMap(child=>find(child,type))??[];
  const sending=find(render(),'button')[0].props.onClick();
  view=null;
  assert.equal(render(),null);
  receipt.resolve({ok:true,value:{accepted:true}});
  await sending;
  const history=render();
  assert.ok(find(history,'details')[0].props.open);
  assert.equal(find(history,'summary')[0].children[0],answer);
  assert.match(JSON.stringify(history),/构建通过/);
  assert.equal(find(history,'li').map(li=>li.children[0]).join(','),'好的,暂时不用');
  assert.equal(find(history,'button').length,0);
  assert.equal(render('b'),null);
  assert.doesNotMatch([...storage.values()].join(''),/Runner|构建通过|好的/);
});
