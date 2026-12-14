function replaceOne(source, before, after) {
  const start = source.indexOf(before);
  if (start === -1 || source.indexOf(before, start + before.length) !== -1) {
    throw new Error(`Unexpected workspace client output: ${before}`);
  }
  return source.slice(0, start) + after + source.slice(start + before.length);
}

// 上游列表继续常驻，只用已保存的开关值控制分组和定位。
export function withChildSessionPreference(body) {
  for (const [before, after] of [
    ['onSessionRevealed,shortcuts}){const panelActive=', 'onSessionRevealed,shortcuts}){const childSessions=useChildSessions();const panelActive='],
    ['function owningSessionGroup(list,workspaces,id){const root=', 'function owningSessionGroup(list,workspaces,id,childSessions){if(!childSessions)return id===void 0?void 0:owningGroupKey(workspaces,id);const root='],
    ['owningSessionGroup(list,workspaces,revealSessionId)', 'owningSessionGroup(list,workspaces,revealSessionId,childSessions)'],
    ['owningSessionGroup(list,workspaces,current)', 'owningSessionGroup(list,workspaces,current,childSessions)'],
    ['function deriveGroups(list,workspaces,rowState,statuses,view)', 'function deriveGroups(list,workspaces,rowState,statuses,view,childSessions)'],
    ['owningSessionGroup(list,workspaces,mainSessionId(list))', 'owningSessionGroup(list,workspaces,mainSessionId(list),childSessions)'],
    ['if(rowState.archivedFilter!==`only`)for(const summary of Object.values(list.byId))', 'if(childSessions&&rowState.archivedFilter!==`only`)for(const summary of Object.values(list.byId))'],
    ['const nested=new Set;for(const summary of g.sessions)', 'const nested=new Set;if(childSessions)for(const summary of g.sessions)'],
    ['ungroupedOrder:ungroupedSessionIds}),[list,workspaces,rowState,statuses,expandedGroups,ungroupedSessionIds]', 'ungroupedOrder:ungroupedSessionIds},childSessions),[list,workspaces,rowState,statuses,expandedGroups,ungroupedSessionIds,childSessions]'],
  ]) body = replaceOne(body, before, after);
  return withRowMenuSize(body);
}

// 两个受支持的宿主分别使用 React 18 / 19，新版菜单由工厂管理样式。
export function withRowMenuSize(body) {
  for (const [kind, name] of [['workspace','label'],['session','title']]) {
    const label = `label:t(\`actions.${kind}.aria\`,{name:${name}})`;
    body = replaceOne(body, `${label},className:Rows_module_css_default.iconButton}`,
      `${label},...react.version.startsWith("18.")?{className:Rows_module_css_default.iconButton}:{size:"row"}}`);
  }
  return body;
}
