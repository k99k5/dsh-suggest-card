// 内置工作区已由插件包停用，使用其默认导航设置和只读订阅接口。
const constant=value=>({getSnapshot:()=>value,subscribe:()=>()=>{}});
export const workspaceDefaults={recentViewLimit:constant(10),searchRetryMs:constant(2000),searchRetryMaxMs:constant(30000)};

function contains(node,id){
  return node.subagents?.some(child=>child.id===id||contains(child,id))??false;
}

export function createBranch(React){
  const h=React.createElement;
  return function Branch({Row,node,currentId,drag,onReveal,...props}){
    const active=currentId!==undefined&&contains(node,currentId);
    const [expanded,setExpanded]=React.useState(active);
    React.useEffect(()=>{if(active)setExpanded(true);},[active,currentId]);
    const toggle=node.subagents?.length?h('button',{
      type:'button','aria-expanded':expanded,'aria-label':node.title,
      style:{flex:'none',padding:'0 5px',color:'inherit',cursor:'pointer'},
      onMouseDown:event=>event.stopPropagation(),onDoubleClick:event=>event.stopPropagation(),
      onKeyDown:event=>{if(event.key==='Enter'||event.key===' ')event.stopPropagation();},
      onClick:event=>{event.stopPropagation();setExpanded(value=>!value);},
    },expanded?'▾':'▸'):null;
    return h(React.Fragment,null,
      h(Row,{...props,node,currentId,drag,onReveal,branchToggle:toggle}),
      expanded&&node.subagents?.map(child=>h('div',{key:child.id,style:{paddingInlineStart:16}},
        h(Branch,{...props,Row,node:child,currentId}))));
  };
}
