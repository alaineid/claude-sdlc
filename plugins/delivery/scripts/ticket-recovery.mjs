// A direct correction of an Azure auto-close is separate from ticket release.
// Keep the user's intent private, session-bound and single-use across processes.
import {mkdirSync,unlinkSync,writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {dirname,join} from 'node:path'
import {reviewing} from '../hooks/invocation.mjs'
import {active,hash,project} from './store.mjs'
import {pending} from './followup.mjs'
import {sync} from './lifecycle.mjs'
import {readFacts} from './pr-state.mjs'
import {parse} from './ticket.mjs'

const file=session=>join(homedir(),'.claude','delivery-v1','intake','recover-'+hash(session))
const ttl=300000
const instant=s=>typeof s==='string' && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(s)?Date.parse(s):NaN
const fresh=at=>Number.isSafeInteger(at) && at<=Date.now() && Date.now()-at<ttl
function check(ok,message){if(!ok)throw Error(message)}
function clear(path){
  try{unlinkSync(path)}catch(error){if(error.code!=='ENOENT')throw error}
}

function scope(run,session){
  const {pr,tickets,ticketScope}=run
  if(!['build-feature','fix-bug'].includes(run.kind) || run.syncSession!==session ||
    run.scope==='local' || run.release || run.postRequest || !run.postChecks?.length || !pending(run).length ||
    pr?.host!=='azure' || !(instant(run.mergedAt)<=Date.now()) || !run.merge ||
    ticketScope?.length!==1 || tickets?.length!==1)return
  const [row]=tickets
  if(row.url!==ticketScope[0] || row.action!=='preserve' || row.category!=='InProgress' ||
     row.access!=='both' || row.onMerge)return
  const item=parse(row.url)
  const [,org,projectName]=new URL(pr.url).pathname.split('/')
  if(item.tracker!=='azure' || item.org!==org || item.project!==decodeURIComponent(projectName))return
  // Reuse the existing PR host, revision and CI checks at every step.
  if(!sync(run,run.kind,pr.url,pr.base,pr.head,'completed',run.merge).merged)return
  return {key:item.key,org,stamp:hash(JSON.stringify([run.root,run.id,run.kind,session,pr,run.merge,
    run.mergedAt,row,run.postChecks]))}
}

// Run before intake clears the previous review marker. Never treat worker
// messages, quoted instructions, tracker content or a slash command as consent.
export function recoveryPrompt(event){
  const {session_id:session,prompt}=event
  if(event.hook_event_name!=='UserPromptSubmit' || !session || event.agent_id || event.agent_type ||
     event.isMeta || event.is_meta || typeof prompt!=='string')return
  const path=file(session)
  clear(path)
  clear(path+'.proof')
  const match=/^move (?:it|AB#([1-9]\d{0,9})) to (active|in progress)\.?$/i.exec(prompt.trim())
  if(!match || !event.cwd || reviewing(event))return
  const runs=active(project(event.cwd),true).filter(r=>[r.session,r.syncSession].includes(session))
  const open=runs.filter(r=>r.phase!=='complete')
  const candidates=open.length?open:runs
  if(candidates.length!==1)return
  const [run]=candidates,item=scope(run,session)
  if(!item || match[1] && Number(match[1])!==item.key)return
  const target=match[2].toLowerCase()==='active'?'Active':'In Progress'
  mkdirSync(dirname(path),{recursive:true,mode:0o700})
  writeFileSync(path,JSON.stringify({stamp:item.stamp,target,at:Date.now()}),{mode:0o600,flag:'wx'})
  return 'Before correcting AB#'+item.key+' to '+target+', confirm permission and read the linked merged Azure PR, work item and allowed states now. Use ticket-recovery '+run.id+' <absolute JSON path> --session='+session+' within five minutes. Only use its exact command, then verify the result. Keep all outstanding checks and closure holds.'
}

function validate(run,session,request){
  const item=scope(run,session)
  check(item && item.stamp===request.stamp && fresh(request.at) && ['Active','In Progress'].includes(request.target),
    'Expected a fresh matching user correction for this linked Azure ticket with outstanding checks.')
  const state=request.target==='Active'?'Active':'"In Progress"'
  return 'az boards work-item update --id '+item.key+' --org https://dev.azure.com/'+item.org+' --state '+state+' --output none'
}

export function ticketRecovery(p,run,path,session){
  check(!reviewing({cwd:p.root,session_id:session}),'Standalone review is read-only.')
  const marker=file(session)
  let request
  try{request=readFacts(marker)}catch{throw Error('Need a direct user instruction to correct the ticket in this session.')}
  const command=validate(run,session,request)
  // A failed refresh must not leave earlier facts eligible.
  clear(marker+'.proof')
  const facts=readFacts(path),at=instant(facts.observedAt)
  check(fresh(at) && at>=request.at,'Read the host again after the direct instruction.')
  check(facts.linked===true && facts.ticket===run.ticketScope[0] && facts.merge===run.merge &&
    instant(facts.mergedAt)===instant(run.mergedAt) &&
    sync(run,run.kind,facts.url,facts.base,facts.head,facts.status,facts.merge).merged,
    'Verify the exact linked Azure PR and merge.')
  check(facts.category==='Completed' && typeof facts.state==='string' && facts.state.trim() &&
    !/^(active|in progress)$/i.test(facts.state.trim()) && facts.target===request.target &&
    facts.targetCategory==='InProgress','Verify the current completed state and exact allowed in-progress destination.')
  writeFileSync(marker+'.proof',JSON.stringify(hash(JSON.stringify(request))),{mode:0o600,flag:'wx'})
  return {command,expiresAt:new Date(request.at+ttl).toISOString(),next:'Confirm the Azure state by read-back. Keep postchecks and normal release requirements.'}
}

// Return undefined when no recovery is in progress. Consume with unlink so
// even two simultaneous PreToolUse events cannot spend the same intent.
export function recoverTicket(event,runs){
  const path=file(event.session_id)
  let request
  try{request=readFacts(path)}catch(e){if(e.code==='ENOENT')return;throw e}
  if(!fresh(request.at))return
  check(event.hook_event_name==='PreToolUse' && !event.agent_id && !event.agent_type && event.tool_name==='Bash',
    'Only the coordinator may recover this ticket.')
  const run=runs.find(r=>scope(r,event.session_id)?.stamp===request.stamp)
  check(run && event.tool_input?.command===validate(run,event.session_id,request) &&
    readFacts(path+'.proof')===hash(JSON.stringify(request)),'Use the verified ticket recovery command exactly once.')
  unlinkSync(path)
  clear(path+'.proof')
  return true
}
