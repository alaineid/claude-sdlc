// Store restrictions, never prompt contents. Only a direct user event may relax one.
import {randomBytes} from 'node:crypto'
import {decisionQuestion} from './decision.mjs'
import {hash} from './store.mjs'
import {reviewedTree} from './tree.mjs'

export function pushKeys(prompt){
  // Common direct requests. The coordinator must record less structured
  // instructions explicitly, including ones received before a run exists.
  const text=prompt.trim()
  if(!/^(?:please\s+)?(?:(?:can|could|would) you (?:please )?)?(?:push|only|do not|don['’]?t|wait|hold|once|after|when|if|before|until|no push|commit|make sure)\b/i.test(text))return []
  if(!/\bpush(?:ing)?\b/i.test(text) || !/\b(?:once|after|when|until|unless|if|before|requires?)\b/i.test(text) ||
    !/\b(?:pass(?:ed|es|ing)?|approv(?:e|ed|es|al)|sign(?:ed|s)?[- ]off|green)\b/i.test(text))return []
  return [...new Set(text.toUpperCase().match(/\bR[1-9]\d*\b/g))]
}

export function holdPush(run,keys){
  if(run.phase==='complete' || run.scope==='local' || !keys.length || keys.some(k=>!/^R[1-9]\d*$/.test(k)))
    throw Error('Use push-hold on a publishable run with numbered requirements')
  run.pushConditions??={}
  for(const key of keys)run.pushConditions[key]={nonce:randomBytes(8).toString('hex')}
  return keys.join(', ')+' must receive tester PASS before pushing. Keep this restriction through repairs. If only CI can settle it, explain the dependency and wait for an explicit user decision.'
}

function current(run,agents,key){
  const id=run.verification?.checkId
  if(!id || !run.criteria[Number(key.slice(1))-1])return 'MISSING'
  const verdict=[...agents].reverse().find(a=>a.role==='tester' && a.checkId===id)?.verdict
  return verdict?.checkId===id && verdict.statuses?.[key] || 'MISSING'
}

// Repeating the instruction, changing session, changing the snapshot or
// assigning a new check invalidates any previous permission to publish early.
function exception(run,key,status){
  const entry=run.pushConditions?.[key]
  if(!entry?.nonce || status!=='CI' || !run.ci || !run.verification?.final || !run.candidate?.token ||
    run.verification.hold || !['review','ready-to-publish'].includes(run.phase))return
  const nonce=hash(JSON.stringify([entry.nonce,run.session,run.verification.checkId,run.candidate.token])).slice(0,16)
  return 'allow push for CI '+run.id+' '+key+' '+nonce
}

export function allowPendingPush(run,agents,event){
  if(event.hook_event_name!=='UserPromptSubmit' || event.agent_id || event.agent_type || event.session_id!==run.session)return
  return approvePush(run,agents,event.prompt?.trim())
}

export function pendingPush(run,agents,key){
  const status=current(run,agents,key)
  const line=exception(run,key,status)
  const approved=run.pushConditions?.[key]?.approval
  const granted=line && approved?.session===run.session && approved?.checkId===run.verification.checkId &&
    approved?.token===run.candidate.token
  return {status,granted:!!granted,line:granted?undefined:line}
}

export function approvePush(run,agents,prompt){
  const key=/^allow push for CI [a-f0-9]{10} (R[1-9]\d*) [a-f0-9]{16}$/.exec(prompt)?.[1]
  if(!key || prompt!==pendingPush(run,agents,key).line)return
  run.pushConditions[key].approval={session:run.session,checkId:run.verification.checkId,
    token:run.candidate.token,at:new Date().toISOString()}
  return key+' may be pushed for CI on this candidate only. It still requires tester PASS for acceptance.'
}

// Called just before prepublish or local finish and again at the Git boundary.
export function requirePushPass(run,agents,p){
  if(!run.pushConditions)return
  for(const key of Object.keys(run.pushConditions)){
    const {status,granted,line}=pendingPush(run,agents,key)
    if(status==='PASS' || granted)continue
    throw Error('User requires tester PASS on '+key+' before push. Current verdict is '+status+'. '+
      (line?'Explain the dependency. Pass this decision unchanged to AskUserQuestion and wait for a recorded choice. '+
        JSON.stringify(decisionQuestion(run,line))+' Internal reference '+line:
        'Wait for the current tester to confirm the requirement.'))
  }
  // Local workflows finish before committing. Preserve proof for the push.
  if(!run.ci && run.phase==='review' && p)run.pushTree=reviewedTree(p,run)
}
