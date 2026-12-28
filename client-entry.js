import {cardForChildSessions, childRetryDisabled, currentReceipt, deliver, loadReview, reviewedCard, reviewRouteForCard, taskActions, viewForTail} from './actions.js';
import {childSessionsEnabled,createSettings,settingsCopy,visibleCard} from './settings.js';
import {cardMarkdown} from './card-markdown.js';
import {createWorkspaceClient} from './vendor/ui-workspace.generated.js';
import {createEnvironmentWorkspace,workspaceMeta} from './vendor/environment-workspace.generated.js';
import {createBranch,workspaceDefaults} from './workspace.js';

const ns = 'dsh-suggest-card';
const css = `
.dsc-wrap{max-width:37rem;min-width:0;margin-block:16px 0;color:var(--dsw-alias-label-primary);font:inherit;font-size:var(--dsh-content-font-size,14px);overflow-wrap:anywhere}
.dsc-card{box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);border-radius:8px;color:inherit}
.dsc-card{width:100%;max-width:26rem;overflow:hidden;text-align:start;font:inherit}
.dsc-caption{padding:4px 12px;background:var(--dsw-alias-bg-layer-1);font-weight:550;line-height:1.4}
.dsc-wrap:has(>.dsc-next){width:85%}
.dsc-next{zoom:.85;width:auto;max-width:32rem;font-size:max(1rem,var(--dsh-content-font-size,1rem));box-shadow:0 2px 6px color-mix(in srgb,var(--dsw-alias-label-primary) 8%,transparent)}
.dsc-caption-next{display:flex;align-items:center;justify-content:space-between;gap:.5rem;padding:.625rem .75rem 0 1rem;background:transparent;font-size:1.0625em;font-weight:550}
.dsc-caption-next>.dsc-close{flex:none;padding:0;font-weight:400}
.dsc-body{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:start;gap:4px;padding:6px 8px 6px 12px}
.dsc-next .dsc-body{display:block;padding:.625rem 1rem 0}
.dsc-copy{display:grid;gap:2px}.dsc-title{font-weight:550;line-height:1.45}.dsc-desc{color:var(--dsw-alias-label-secondary);line-height:1.5;white-space:pre-wrap}
.dsc-next .dsc-copy{gap:.375rem}.dsc-next .dsc-title{font-weight:600}
.dsc-md{min-width:0;white-space:normal;overflow-wrap:anywhere}.dsc-md :where(p,ul,ol,li,pre,blockquote,h1,h2,h3,h4,h5,h6){margin:0}
.dsc-md :where(p,ul,ol,pre,blockquote,h1,h2,h3,h4,h5,h6)+:where(p,ul,ol,pre,blockquote,h1,h2,h3,h4,h5,h6){margin-block-start:.375em}
.dsc-md :where(h1,h2,h3,h4,h5,h6){font:inherit;font-weight:600}.dsc-md :where(ul,ol){padding-inline-start:1.4em}.dsc-md ul{list-style:disc}.dsc-md ol{list-style:decimal}
.dsc-md blockquote{padding-inline-start:.75em;border-inline-start:2px solid var(--dsw-alias-border-l1)}
.dsc-md code{padding:.08em .35em;border-radius:.25em;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-family:ui-monospace,monospace;font-size:.94em;box-decoration-break:clone;-webkit-box-decoration-break:clone}
.dsc-md pre{padding:.5em .75em;border-radius:.375rem;background:var(--dsw-alias-bg-layer-1);white-space:pre-wrap;overflow-wrap:anywhere}.dsc-md pre code{padding:0;background:none}.dsc-md pre small{display:block}.dsc-raw{white-space:pre-wrap}
.dsc-actions,.dsc-placements,.dsc-replies{display:flex;flex-wrap:wrap;align-items:center;gap:6px}.dsc-actions,.dsc-replies{padding:0 12px 6px}.dsc-placements{max-width:100%;margin-inline-start:auto;justify-content:flex-end}.dsc-actions .dsc-btn:not(.dsc-primary){background:transparent}.dsc-question{padding:6px 12px}
.dsc-wrap button{cursor:pointer}.dsc-btn,.dsc-close{border:0;font:inherit;color:inherit}.dsc-btn{max-width:100%;padding:6px 12px;border-radius:6px;line-height:1.4;overflow-wrap:anywhere;background:var(--dsw-alias-bg-layer-1)}
.dsc-btn.dsc-primary{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-base)}.dsc-close{font-size:1.25em;background:transparent;line-height:1;width:28px;height:28px;border-radius:5px}
.dsc-next .dsc-actions{padding:.75rem 1rem .875rem}.dsc-next .dsc-primary{padding:.4em 1em;font-weight:550}
.dsc-wrap button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}.dsc-wrap button:disabled{opacity:.6;cursor:default}
@media(hover:hover){.dsc-close:hover:not(:disabled),.dsc-btn:not(.dsc-primary):hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}.dsc-primary:hover:not(:disabled){opacity:.85}}
.dsc-note{color:var(--dsw-alias-label-secondary);margin-top:5px}.dsc-error{color:var(--dsw-alias-state-error-primary)}
.dsc-history{max-width:none;line-height:1.5}
.dsc-sent-status{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.dsc-history>summary{display:flex;align-items:baseline;gap:.75em;width:fit-content;max-width:100%;cursor:pointer;font-weight:550;list-style:none}
.dsc-history>summary::-webkit-details-marker{display:none}
.dsc-history>summary::after{content:'';flex:none;width:.35em;height:.35em;margin-inline-end:.25em;border:solid var(--dsw-alias-label-secondary);border-width:0 1.5px 1.5px 0;transform:translateY(-.2em) rotate(-45deg)}
.dsc-history[open]>summary::after{transform:translateY(-.3em) rotate(45deg)}
.dsc-history>summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dsc-history>.dsc-desc,.dsc-history>ul{margin:.5em 0 0;color:var(--dsw-alias-label-secondary)}
.dsc-history>ul{padding-inline-start:2em;list-style:disc}
`;
const dict = {
  zh:{next:'下一步建议',placement:'选择会话',here:'在这里做',new:'在子会话中开始',close:'关闭建议',sent:'已发送',busy:'正在发送…',failed:'未确认发送，请重试：',attachFailed:'会话已创建，但未能加入工作区，任务未发送。',reply:'快捷回复',replyHint:'请选择本轮问题的答复。',unavailable:'当前不可发送'},
  en:{next:'Suggested next step',placement:'Choose a session',here:'Do it here',new:'Start in a child session',close:'Dismiss suggestion',sent:'Sent',busy:'Sending…',failed:'Delivery not confirmed. Retry: ',attachFailed:'The session was created but could not be added to the workspace. The task was not sent.',reply:'Quick reply',replyHint:'Choose a reply to the question above.',unavailable:'Sending unavailable'}
};

window.__ModuleLoader__.load({id:'@k99k5/dsh-suggest-card',meta:workspaceMeta,factory(require){
  const React = require('react'), h = React.createElement;
  let form;
  const listeners = new Set();
  const notify = () => {for(const listener of listeners) listener();};
  const subscribe = listener => {listeners.add(listener);return ()=>listeners.delete(listener);};
  const readChildSessions = () => childSessionsEnabled(form?.getSnapshot());
  const useChildSessions=()=>React.useSyncExternalStore(subscribe,readChildSessions);
  return {inject:['workspaces'],apply(ctx){
    const environments=!!ctx.workspaces.environments;
    const workspace=environments
      ? createEnvironmentWorkspace(require,useChildSessions,createBranch(React))
      : createWorkspaceClient(require,useChildSessions);
    // 工作区列表不依赖设置服务才能挂载；可用时再订阅已保存的值。
    ctx.inject(['configForms'], child => {child.effect(()=>{
      form=child.configForms.get(ns);
      const stop=form.subscribe(notify);
      notify();
      return ()=>{stop();form=undefined;notify();};
    });});
    ctx.inject(workspace.inject,child=>{workspace.apply(child,workspaceDefaults);});
    ctx.inject(['slots','locale','sessions','uiWorkspace','configForms'],child=>{installCards(child,environments);});
  }};

  function installCards(ctx,environments){
    const rpc=ctx.get('connection')?.rpc;
    const uiLocale = `${ns}.ui`;
    ctx.effect(()=>ctx.locale.register(uiLocale,{zh:{...dict.zh,...settingsCopy.zh},en:{...dict.en,...settingsCopy.en}}));
    ctx.effect(()=>ctx.locale.register(`${uiLocale}.receipts`, {
      zh:{legacy:'旧版可能已发送这项任务，请在原来创建的会话中确认。',childUnconfirmed:'未确认任务是否已发送，请到已创建的子会话中核对。'},
      en:{legacy:'An earlier version may have already sent this task. Check the session it created.',childUnconfirmed:'Delivery not confirmed. Check the child session for this task.'},
    }));
    const t = ctx.locale.bind(uiLocale);
    const tReceipt = ctx.locale.bind(`${uiLocale}.receipts`);
    let catalog;
    ctx.inject(['remote',environments?'remote:models':'remote.models'],child=>{
      child.effect(()=>{
        catalog=()=>child.remote.models.catalog();
        return ()=>{catalog=undefined;};
      });
    });
    const {Page,useSettings}=createSettings(React,ctx.configForms.get(ns),t,()=>catalog?.());
    const TaskCopy=React.memo(function TaskCopy({title,description}){
      return h('div',{className:'dsc-copy'},
        h('div',{className:'dsc-title dsc-md',dangerouslySetInnerHTML:{__html:cardMarkdown(title,true)}}),
        h('div',{className:'dsc-desc dsc-md',dangerouslySetInnerHTML:{__html:cardMarkdown(description)}}));
    });
    ctx.slots.inject('settings.section',()=>ctx.slots.register({name:'settings.section',id:ns,order:95,label:()=>t('page'),locale:uiLocale},Page));
    // 只把路由回执写入 sessionStorage，原文限于本页内存。
    const history = new Map();
    function History({card,actions}){
      const question=card.kind==='question';
      const body=question?card.context:card.description;
      const labels=question?card.labels:actions.map(where=>t(where));
      return h('div',null,h('style',null,css),
        h('span',{className:'dsc-sent-status',role:'status'},t('sent')),
        h('details',{className:'dsc-wrap dsc-history',open:true},
          h('summary',null,question?card.description||t('reply'):card.title),
          body&&h('div',{className:'dsc-desc dsc-md',dangerouslySetInnerHTML:{__html:cardMarkdown(body)}}),
          h('ul',null,labels.map((label,i)=>h('li',{key:i},label)))));
    }
    const memory = new Map(), locks = new Set();
    function save(key, state){ memory.set(key,state); try {sessionStorage.setItem(key,JSON.stringify(state));} catch {} }
    function load(key){ if(memory.has(key)) return memory.get(key); try {return currentReceipt(JSON.parse(sessionStorage.getItem(key)) || {});} catch {return {};} }
    function Card({card, origin, identity, lookupKey, allowHere, allowNew, childSessions}){
      const [receipt,setReceipt] = React.useState(()=>load(identity));
      const [busy,setBusy] = React.useState(false), [error,setError] = React.useState('');
      const actions=taskActions(card.kind,allowNew);
      const remember = state => {
        save(identity,state);
        if(state.done){
          // 下一轮可能先于发送回执到达，此时原卡片已卸载。
          history.set(lookupKey,{card,actions});
          if(history.size>256) history.delete(history.keys().next().value);
          notify();
        }
        setReceipt({...state});
      };
      async function send(where, text, action){
        const prior = load(identity);
        if(locks.has(identity) || prior.done || prior.dismissed || prior.legacyUnconfirmed || (where==='new' ? !allowNew||!readChildSessions() : !allowHere) || (prior.possiblySent && prior.action!==action)) return;
        locks.add(identity);setBusy(true);setError('');
        try {
          const attempt = prior.action===action ? {...prior} : {action,requestId:crypto.randomUUID()};
          remember(attempt);
          await deliver(ctx,attempt,where,text,origin,()=>remember(attempt));
        } catch(e){setError(e.message || String(e));}
        finally{locks.delete(identity);setBusy(false);}
      }
      if(receipt.dismissed) return null;
      if(receipt.done) return h('div',{className:'dsc-wrap dsc-note',role:'status'},t('sent'));
      const text = card.kind==='question' ? '' : `${card.title}\n\n${card.description}`;
      const disabled = (action, where) => busy || receipt.legacyUnconfirmed || !!(receipt.possiblySent && receipt.action!==action) || (where==='new' ? !allowNew : !allowHere);
      const btn = (label,action,where,value,primary) => h('button',{type:'button',key:action,className:'dsc-btn'+(primary?' dsc-primary':''),disabled:disabled(action,where),onClick:()=>send(where,value,action)},label);
      let content;
      if(card.kind==='question') content=h('div',{className:'dsc-card',role:'group','aria-label':card.description||t('reply')},
        h('div',{className:'dsc-caption'},t('reply')),
        h('div',{className:'dsc-question dsc-desc'},card.description||t('replyHint')),
        h('div',{className:'dsc-replies'},card.labels.map((label,i)=>btn(label,String(i),'here',label,i===0))));
      else {
        const isNext=card.kind==='next_task';
        const primary=isNext?'here':'new';
        const close=h('button',{type:'button',className:'dsc-close',disabled:busy,title:t('close'),'aria-label':t('close'),onClick:()=>remember({dismissed:true})},'×');
        content=h('div',{className:isNext?'dsc-card dsc-next':'dsc-card',role:'group','aria-label':card.title},
          h('div',{className:isNext?'dsc-caption dsc-caption-next':'dsc-caption'},t(isNext?'next':'placement'),isNext&&close),
          h('div',{className:'dsc-body'},
            h(TaskCopy,{title:card.title,description:card.description}),
            !isNext&&close),
          h('div',{className:'dsc-actions'},h('div',{className:'dsc-placements'},actions.map(where=>btn(t(where),where,where,text,where===primary)))));
      }
      const denied = !allowHere && (card.kind==='question' || !allowNew);
      const failure = receipt.legacyUnconfirmed ? tReceipt('legacy')
        : !busy && childRetryDisabled(receipt,childSessions) ? tReceipt('childUnconfirmed')
        : error ? t('failed')+error : '';
      return h('div',{className:'dsc-wrap'},h('style',null,css),content,h('div',{role:'status',className:'dsc-note'+(failure?' dsc-error':'')},failure || (busy?t('busy'):denied?t('unavailable'):null)));
    }
    function Reviewed({lookup,local,childSessions,...props}){
      const [result,setResult]=React.useState(null);
      React.useEffect(()=>{
        const c=new AbortController();
        function finish(value){
          if(c.signal.aborted)return;
          console.debug('[dsh-suggest-card] review',value.status??'legacy');
          setResult(value);
        }
        loadReview(lookup,c.signal,fetch,rpc).then(finish,()=>finish({error:true,status:'request-error'}));
        return ()=>c.abort();
      },[lookup]);
      if(!result)return null;
      const candidate=reviewedCard(local,result.card);
      if(!candidate && result.error)return h('small',{role:'status'},t('reviewError'));
      const card=cardForChildSessions(candidate,childSessions);
      return card?h(Card,{...props,card,childSessions}):null;
    }
    function Tail(p){
      const settings=useSettings();
      const view = p.useProjection('suggestCardV2',v=>viewForTail(p,v));
      const allowHere = p.useAccess('session/prompt');
      const allowCreate = p.useRemoteAccess('session/create');
      const cwd = p.useSessions(v=>v.byId[p.sessionId]?.cwd);
      const lookup=`${p.sessionId}:${p.turn.end?.seq}`;
      const sent=React.useSyncExternalStore(subscribe,()=>history.get(lookup));
      if(!visibleCard(settings)) return null;
      if(sent)return h(History,{key:lookup,...sent});
      if(!view)return null;
      const childSessions=childSessionsEnabled(settings);
      const route=reviewRouteForCard(view.card,settings.value.reviewModel);
      const identity=`${ns}:${lookup}:${route||'local'}`;
      const props={key:identity,identity,lookupKey:lookup,allowHere,allowNew:childSessions&&allowHere&&allowCreate&&!!cwd,childSessions,origin:{id:p.sessionId}};
      if(route)return h(Reviewed,{...props,lookup,local:view.card});
      const card=cardForChildSessions(view.card,childSessions);
      return card?h(Card,{...props,card}):null;
    }
    ctx.slots.inject('conversation.chat.turnTail',()=>ctx.slots.register({name:'conversation.chat.turnTail',id:ns,order:-5},Tail));
  }
}});
