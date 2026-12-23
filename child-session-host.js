import {childSessionPath,isChildSessionId} from './child-session.js';

function json(value, status = 200) {
  return Response.json(value, {status, headers:{'cache-control':'no-store'}});
}

export function installChildSessionRoute(ctx, enabled) {
  const pending = new Map();
  const conflict = () => json({error:'child-conflict'},409);

  async function dispatch(parentId, sessionId, text, signal) {
    const archived = () => ctx.workspaceRegistry.archivedSessionIds.some(id => id === parentId || id === sessionId);
    if (archived()) return json({error:'session-archived'},409);
    const previous = await ctx.sessionPersistence.stat(sessionId);
    const label = text.split('\n',1)[0].trim().slice(0,100) || 'Task';
    if (previous) {
      // 仅有会话头不能证明首条输入已被接受；启动失败也可能留下会话头。
      if (previous.header.origin !== 'subagent' || previous.header.parentSession !== parentId) return conflict();
      const snapshot = await ctx.sessionQuery.observeSession(parentId,{signal});
      try {
        const catalog = snapshot.projections?.values.subagentCatalog;
        // 新版投影停止更新时仍会返回旧值，不能据此认定任务未派发。
        if (!catalog || snapshot.projections.meta?.subagentCatalog?.error) return conflict();
        const entry = catalog.find(item=>item.id===sessionId);
        if (entry) return entry.mode==='continuable' && entry.label===label ? json({sessionId}) : conflict();
      } finally { snapshot[Symbol.dispose](); }
      // 只允许已离线、没有任何投递或执行记录的启动残留换号重试。
      if (ctx.agents.get(sessionId)) return conflict();
      const {events} = await ctx.sessionQuery.readSession(sessionId);
      if (ctx.agents.get(sessionId) || events.some(({type})=>/^(agent\/inbox\/|turn\/|assistant\/|tool\/)/.test(type))) return conflict();
      return json({error:'not-submitted'},409);
    }
    // 使用宿主的普通会话恢复流程，不能把持久化 header 当作运行中的 Agent。
    const parent = ctx.agents.get(parentId) ?? await ctx.typert.lookups.get('agent')?.resolve(parentId);
    if (!parent || parent.id !== parentId) return json({error:'parent-unavailable'},404);
    if (!enabled()) return json({},403);
    if (archived()) return json({error:'session-archived'},409);
    const activation = await ctx.subagents.startActivation({
      provider:'spawn', childId:sessionId, parent, label, signal, delivery:'parent',
      maxDepth:ctx.subagents.resolveMaxDepth(),
      prompt:[{type:'text',text}],
    });
    // 框架负责唤醒父代理并投递结果；这里只消费异常，不重复发送或提前 dispose。
    activation.result.catch(error=>ctx.logger.warn('suggest card: child result unavailable',error));
    return json({sessionId:activation.childId});
  }

  async function submit(input,signal){
    if(!enabled())return json({},403);
    const {parentId,sessionId,text} = input ?? {};
    if (typeof parentId !== 'string' || !/^[\w-]{1,200}$/.test(parentId) || !isChildSessionId(sessionId) || sessionId === parentId
      || typeof text !== 'string' || !text.trim() || text.length>3402) return json({}, 400);
    const active = pending.get(sessionId);
    if (active) {
      if (active.parentId !== parentId || active.text !== text) return conflict();
      return (await active.result).clone();
    }
    const result = dispatch(parentId,sessionId,text,signal).catch(error => {
      ctx.logger.warn('suggest card: child dispatch failed', error);
      if(error.code==='ACTIVATION_LIMIT_REACHED') return json({error:'capacity'},429);
      return json({error:'dispatch-failed'},503);
    });
    pending.set(sessionId, {parentId,text,result});
    try { return (await result).clone(); }
    finally { pending.delete(sessionId); }
  }

  if(ctx.connection.rpc?.handle)ctx.inject(['connection','webServer'],scope=>{
    scope.connection.rpc.handle('/dsh-suggest-card-child',async(method,input,signal,peer)=>{
      if(peer.principal.kind!=='owner'||method!=='spawn')return {ok:true,value:{status:403,receipt:{}}};
      signal.throwIfAborted();
      const response=await submit(input,signal);
      return {ok:true,value:{status:response.status,receipt:await response.json()}};
    });
  });
  ctx.connection.fetch.register({path:`/${childSessionPath}`,methods:['POST'],requestBody:'buffered',fetch:async req=>{
    if (ctx.connection.admit(req).peer?.principal.kind !== 'owner' || !enabled()) return json({}, 403);
    if (req.headers.get('content-type')?.split(';')[0] !== 'application/json') return json({}, 415);
    let input;
    try { input = JSON.parse(await req.text()); }
    catch { return json({}, 400); }
    return submit(input,req.signal);
  }});
}
