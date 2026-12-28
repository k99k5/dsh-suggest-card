import {asksWhere} from './logic.js';
import {childSessionPath,isChildSessionId,newChildSessionId} from './child-session.js';

export function viewForTail(owner, view) {
  return view && view.seq === owner.turn.end?.seq ? view : null;
}

// This selects what to display; the Host schedules the review independently.
export function reviewRouteForCard(card, route) {
  return !card || asksWhere(card) ? route : '';
}

export async function loadReview(lookup,signal,request=fetch,rpc) {
  const url=`api/dsh-suggest-card.result?key=${encodeURIComponent(lookup)}`;
  async function read(){
    if(rpc?.call){
      const result=await rpc.call('/dsh-suggest-card','result',lookup,signal);
      if(!result.ok)throw Error(result.error.code);
      return result.value;
    }
    const response=await request(url,{signal,cache:'no-store'});
    if(!response.ok)throw Error(`HTTP ${response.status}`);
    return response.json();
  }
  const delays=[150,350,750];
  for(let attempt=0;;attempt++) {
    signal.throwIfAborted();
    const value=await read();
    if(value.status!=='missing' || attempt===delays.length)return value;
    signal.throwIfAborted();
    await new Promise((resolve,reject)=>{
      const cancel=()=>{clearTimeout(timer);reject(signal.reason);};
      const timer=setTimeout(()=>{signal.removeEventListener('abort',cancel);resolve();},delays[attempt]);
      signal.addEventListener('abort',cancel,{once:true});
    });
  }
}

// Without a task payload, answering a placement question must not create a session.
export function reviewedCard(local, reviewed) {
  return local && reviewed?.kind !== 'session_choice' ? local : reviewed ?? local;
}

export function cardForChildSessions(card, enabled) {
  if (enabled) return card;
  if (card?.kind === 'session_choice') return {...card,kind:'next_task'};
  return asksWhere(card) ? null : card;
}

export function taskActions(kind, allowNew) {
  if (kind === 'next_task') return allowNew ? ['new','here'] : ['here'];
  return ['here','new'];
}

export function currentReceipt(receipt) {
  if (receipt.done || receipt.dismissed || receipt.action !== 'new' || isChildSessionId(receipt.candidate)) return receipt;
  if (receipt.possiblySent) return {...receipt, legacyUnconfirmed:true};
  return {};
}

export function childRetryDisabled(receipt, childSessions) {
  return !childSessions && receipt.action === 'new' && receipt.possiblySent === true;
}

export async function createChildSession(sessions, parentId, sessionId, text, request = fetch, rpc) {
  const input={parentId,sessionId,text};
  let status,receipt;
  if(rpc?.call){
    // 连接中断时可能已经派发，不能自动改用 HTTP 再发一次。
    const result=await rpc.call('/dsh-suggest-card-child','spawn',input);
    if(!result.ok)throw Error(result.error.code);
    ({status,receipt}=result.value);
  }else{
    const response = await request(childSessionPath, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});
    status=response.status;
    receipt=await response.json().catch(() => null);
  }
  if (status!==200 || receipt?.sessionId !== sessionId) {
    const messages = {
      'parent-unavailable':'Parent session unavailable',
      'session-archived':'The parent or child session is archived',
      'child-conflict':'The child session could not be matched',
      'capacity':'Subagent limit reached',
      'not-submitted':'Task was not submitted. Retry or choose another session.',
    };
    const error=Error(Object.hasOwn(messages,receipt?.error) ? messages[receipt.error] : `Child session unavailable (${status})`);
    error.rejected=[400,401,403,404,415,429].includes(status);
    error.notSubmitted=status===409 && receipt?.error==='not-submitted';
    throw error;
  }
  const known = () => {
    const child=sessions.list.getSnapshot().byId[sessionId];
    return child?.origin==='subagent' && child.parentId===parentId;
  };
  if (!known()) await sessions.refresh();
  // The first refresh may join a catalog request that started before creation.
  if (!known()) await sessions.refresh();
  if (!known()) throw Error('Child session not yet available');
  return sessionId;
}

// Once created, retry the same target and request id without queueing twice.
export async function deliver(ctx, attempt, placement, text, origin, remember, createChild = createChildSession) {
  if (placement === 'new') {
    if (!isChildSessionId(attempt.candidate)) attempt.candidate = newChildSessionId();
    const uncertain=attempt.possiblySent;
    attempt.possiblySent=true;
    remember();
    try {
      attempt.target = await createChild(ctx.sessions,origin.id,attempt.candidate,text,undefined,ctx.get?.('connection')?.rpc);
    } catch(error) {
      if(error.notSubmitted){
        delete attempt.candidate;
        attempt.possiblySent=false;
      } else if(error.rejected && !uncertain) attempt.possiblySent=false;
      remember();
      throw error;
    }
    attempt.done=true;
    remember();
    ctx.uiWorkspace.openSession(attempt.target);
    return;
  }
  attempt.target = origin.id;
  const result = await ctx.sessions.using(attempt.target, {source:'controllerOperation'}, ({binding}) => {
    const snap = binding.session.getSnapshot();
    if (snap.openState !== 'open') throw Error(snap.openError?.message || 'Session unavailable');
    attempt.possiblySent = true;
    remember();
    return binding.session.prompt([{type:'text',text}], 'queue', undefined, attempt.requestId);
  });
  if (!result.ok || !result.value?.accepted) throw Error(result.error?.message || 'No acceptance receipt');
  attempt.done = true;
  remember();
}
