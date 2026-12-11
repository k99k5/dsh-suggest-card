import {childSessionPath,isChildSessionId} from './child-session.js';

function json(value, status = 200) {
  return Response.json(value, {status, headers:{'cache-control':'no-store'}});
}

export function installChildSessionRoute(ctx, enabled) {
  const pending = new Map();
  const {sessions, sessionPersistence, workspaceRegistry} = ctx;
  const headerOf = async id => sessions.get(id)?.header ?? (await sessionPersistence.stat(id))?.header;

  async function prepare(parentId, sessionId) {
    const parent = await headerOf(parentId);
    if (!parent?.cwd) return json({error:'parent-unavailable'}, 404);
    if (workspaceRegistry.archivedSessionIds.some(id => id === parentId || id === sessionId)) {
      return json({error:'session-archived'}, 409);
    }
    const workspaces = workspaceRegistry.list();
    let owner = parent;
    let workspace = workspaces.find(item => item.sessionIds.includes(owner.id));
    const seen = new Set([parentId]);
    while (!workspace && owner.origin === 'subagent' && owner.parentSession && !seen.has(owner.parentSession)) {
      seen.add(owner.parentSession);
      owner = await headerOf(owner.parentSession);
      if (!owner || owner.cwd !== parent.cwd) break;
      workspace = workspaces.find(item => item.sessionIds.includes(owner.id));
    }
    const cwd = workspace?.path ?? parent.cwd;
    const matches = header => header?.parentSession === parentId && !header.isSeeded && !header.origin && header.cwd === cwd;
    const previous = await headerOf(sessionId);
    if (previous && !matches(previous)) return json({error:'child-conflict'}, 409);
    if (!previous) {
      const preset = await ctx.get('agentPresets')?.resolve(undefined);
      const meta = {cwd, parentSession:parentId, ...(preset && {agentPreset:preset.id})};
      const header = sessions.prepare(sessionId, {meta}).header;
      let handle;
      try {
        handle = await sessionPersistence.create(header);
      } catch (error) {
        if (error?.name !== 'SessionAlreadyExistsError') throw error;
        if (!matches(await headerOf(sessionId))) return json({error:'child-conflict'}, 409);
      }
      if (handle) {
        try { await handle.flush(); }
        finally { await handle.close(); }
      }
    }
    if (workspace) {
      try { await workspace.attachSession(sessionId); }
      catch (error) {
        ctx.logger.warn('suggest card: child workspace attachment failed', error);
        return json({error:'workspace-attach-failed'}, 503);
      }
    }
    return json({sessionId});
  }

  ctx.connection.fetch.register({path:`/${childSessionPath}`,methods:['POST'],requestBody:'buffered',fetch:async req=>{
    if (ctx.connection.admit(req).peer?.principal.kind !== 'owner' || !enabled()) return json({}, 403);
    if (req.headers.get('content-type')?.split(';')[0] !== 'application/json') return json({}, 415);
    let input;
    try { input = JSON.parse(await req.text()); }
    catch { return json({}, 400); }
    const {parentId,sessionId} = input ?? {};
    if (typeof parentId !== 'string' || !/^[\w-]{1,200}$/.test(parentId) || !isChildSessionId(sessionId) || sessionId === parentId) return json({}, 400);
    const active = pending.get(sessionId);
    if (active) {
      if (active.parentId !== parentId) return json({error:'child-conflict'}, 409);
      return (await active.result).clone();
    }
    const result = prepare(parentId, sessionId).catch(error => {
      ctx.logger.warn('suggest card: child session creation failed', error);
      return json({}, 503);
    });
    pending.set(sessionId, {parentId,result});
    try { return (await result).clone(); }
    finally { pending.delete(sessionId); }
  }});
}
