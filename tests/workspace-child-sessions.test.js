import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {newChildSessionId} from '../child-session.js';

// 直接测试生成产物里的纯列表派生，不启动宿主或模拟 React。
for(const version of ['ui','environment']){
const source=readFileSync(new URL(`../vendor/${version}-workspace.generated.js`,import.meta.url),'utf8');
const start=source.indexOf('const UNGROUPED_KEY=');
const end=source.indexOf('function deriveFlat(',start);
assert.ok(start>=0 && end>start,'未找到工作区列表派生代码');
const paths=version==='environment'?source.slice(source.indexOf('function resolveWorkingDirectory('),source.indexOf('function isWindowsStylePath(')):'';
const {deriveGroups}=await import(`data:text/javascript,${encodeURIComponent(paths+source.slice(start,end)+';export {deriveGroups};')}`);

test(`${version} 工作区关闭分组后，卡片创建的子会话回到工作区根行，普通 fork 始终独立`,()=>{
  const parent='parent', child='suggest-child-'+crypto.randomUUID(), worker=newChildSessionId(), fork='fork';
  const summary=(id,extra={})=>({id,title:id,displayTitle:id,blank:false,updatedAt:1,retainedBy:{},...extra});
  const list={ids:[parent,child,worker,fork],byId:{
    [parent]:summary(parent,{cwd:'/old',projectionValues:{workingDirectory:'/new'}}), [child]:summary(child,{parentId:parent}),
    [worker]:summary(worker,{parentId:parent,origin:'subagent',retainedBy:{mainView:1}}),
    [fork]:summary(fork,{parentId:parent}),
  },projectionsBySession:{[parent]:{values:{subagentCatalog:[{id:worker}]}}}};
  const workspaces=[{workspaceId:'project',sessionIds:[parent,child,fork]}];
  const rowState={archivedSessionIds:[],pinnedSessionIds:[],archivedFilter:'default'};
  const statuses=new Map([[worker,{running:true}]]);
  const group=enabled=>deriveGroups(list,workspaces,rowState,statuses,{expandedGroups:['project']},enabled)[0];

  const on=group(true), off=group(false);
  assert.equal(on.sessions[0].cwd,version==='environment'?'/new':'/old');
  assert.deepEqual(on.sessions.map(row=>row.id),[parent,fork]);
  assert.deepEqual(on.sessions[0].subagents.map(row=>row.id),[worker,child]);
  assert.equal(on.sessions[0].subagents[1].taskChild,true);
  assert.equal(on.containsCurrent,true);
  assert.deepEqual(off.sessions.map(row=>row.id),[parent,child,fork]);
  assert.equal(off.sessions[0].subagents,undefined);
  assert.equal(off.sessions[0].runningSubagentCount,1);
  assert.equal(off.sessions[1].taskChild,undefined);
  assert.equal(off.containsCurrent,false);
  assert.deepEqual(group(true),on);
});
}
