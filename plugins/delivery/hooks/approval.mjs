// The user prompt event is the sole source of exceptions. Ordinary prompts stay private.
import {commandTitle,reviewTitle} from '../scripts/session-title.mjs'
import {checkoutAdvice} from '../scripts/inspect.mjs'
import {begin,continued} from '../scripts/timing.mjs'
import {complexityAdvice} from '../scripts/policy.mjs'
import {intake} from './invocation.mjs'
import {recoveryPrompt} from '../scripts/ticket-recovery.mjs'
import {readFileSync} from 'node:fs'
import {active,load,project,save,usage} from '../scripts/store.mjs'
import {approveBootstrap} from '../scripts/bootstrap.mjs'
import {approve} from '../scripts/deferrals.mjs'
import {allowPendingPush,holdPush,pushKeys} from '../scripts/push-condition.mjs'

function record(event){
  if(event.hook_event_name!=='UserPromptSubmit' || typeof event.prompt!=='string' ||
     !event.session_id || event.agent_id || event.agent_type)return
  const text=event.prompt.trim()
  const id=/^(?:approve deferral|approve bootstrap|allow push for CI) ([a-f0-9]{10}) /.exec(text)?.[1]
  // An explicit request for checks after a merge is a hold, never a grant
  // to run a command. Store no user text, and touch only the same session.
  const requested=/\b(?:run|rerun|execute)\b.{0,110}\b(?:tests?|suite|checks?)\b/i.test(text) &&
    /\b(?:merged|after merge|post[- ]merge|after deployment)\b/i.test(text)
  if(requested && !text.startsWith('/')){
    const projectInfo=project(event.cwd)
    const candidates=active(projectInfo,true).filter(r=>[r.session,r.syncSession].includes(event.session_id) &&
      r.pr && ['complete','ci-verified','deployment-pending'].includes(r.phase) && r.scope!=='local')
    const run=candidates.sort((a,b)=>String(b.updated).localeCompare(String(a.updated)))[0]
    if(run){
      delete run.release
      run.postRequest=true
      save(projectInfo,run)
      return 'Hold ticket changes. Map all requested follow-up checks with postcheck before any transition. Verify the exact merge, inspect authorized results and cleanup, then use a separate fresh sync --release. No permission is granted by this hook.'
    }
  }
  const keys=pushKeys(text)
  if(!id && !keys.length)return
  const p=project(event.cwd)
  const run=id?load(p,id):active(p).find(r=>r.session===event.session_id)
  if(!run || run.session!==event.session_id || run.scope==='local' && keys.length)return
  let message
  if(keys.length)message=holdPush(run,keys)
  else if(text.startsWith('approve bootstrap '))message=approveBootstrap(run,text)
  else if(text.startsWith('allow push for CI '))message=allowPendingPush(run,usage(p,id),event)
  else{
    const key=approve(p,run,event)
    if(key)message=key+' deferral recorded. Use report for the current footer. Keep this row DEFERRED in the PR and final report.'
  }
  if(!message)return
  save(p,run)
  return message
}
function hint(additionalContext,sessionTitle){
  if(additionalContext || sessionTitle)console.log(JSON.stringify({hookSpecificOutput:{
    hookEventName:'UserPromptSubmit',additionalContext:additionalContext||undefined,sessionTitle}}))
}
try {
  const event=JSON.parse(readFileSync(0,'utf8'))
  // Worker notifications and the reports of this session's own agents are data.
  // They cannot grant decisions, ask for checks after a merge, start a new
  // command or clear standalone review restrictions while a task is running.
  // Another session's message has its own tag and still goes through intake.
  if(typeof event.prompt==='string' && (/^\s*<task-notification>\s*<task-id>[^<\r\n]+<\/task-id>/.test(event.prompt) ||
     /^\s*Another Claude session sent a message:\s*<agent-message from="[^"<>\r\n]+">/.test(event.prompt))){
    continued(event)
    process.exit(0)
  }
  const submitted=Date.now()
  const recovery=recoveryPrompt(event)
  let title,review=false,kind,advice
  const message=intake(event,(command,args)=>{
    kind=command
    advice=complexityAdvice([args.slice(0,8000)])
    review=command==='review-pr'
    title=review?reviewTitle(args):commandTitle(args)
  })
  begin(event,kind,submitted)
  // Review input cannot grant exceptions or add a hold to an implementation run.
  const messages=[message,recovery,kind && checkoutAdvice,advice,review || message?.startsWith('Explicit Desktop follow-up')?undefined:record(event)].filter(Boolean)
  hint(messages.join('\n'),title)
}
catch {hint('Unable to record the user restriction or decision. Pause publication and check the delivery run.')}
