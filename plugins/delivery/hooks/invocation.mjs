// A delegated task may load exactly one named skill. Never approve permissions,
// run a command, persist the task text, or infer intent from an ordinary request.
import {lstatSync,mkdirSync,readFileSync,realpathSync,unlinkSync,writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {hash,project,sessionRun} from '../scripts/store.mjs'
import {scopeShell} from './shell.mjs'
import {Refused} from './desktop.mjs'
import {launchTask} from './handoff.mjs'
import {peerTask} from './peer-task.mjs'
import {scopeReads} from './source.mjs'

const directory=join(homedir(),'.claude','delivery-v1','intake')
const marker=session=>join(directory,hash(session))
const digest=(event,name,args)=>hash(JSON.stringify([event.session_id,realpathSync(event.cwd),name,args]))

// Session and checkout hash only. Used for bounded-output advice until
// the next user prompt, never as a permission or a delivery checkpoint.
const reviewFile=session=>join(directory,'review-'+hash(session))
function markReview(event,review){
  const file=reviewFile(event.session_id)
  try{unlinkSync(file)}catch(error){if(error.code!=='ENOENT')throw error}
  if(!review || !event.cwd)return
  mkdirSync(directory,{recursive:true,mode:0o700})
  writeFileSync(file,hash(realpathSync(event.cwd)),{flag:'wx',mode:0o600})
}
export function reviewing(event){
  const file=reviewFile(event.session_id)
  const stat=lstatSync(file,{throwIfNoEntry:false})
  return stat?.isFile() && stat.size===64 && Date.now()-stat.mtimeMs<86400000 &&
    readFileSync(file,'utf8')===hash(realpathSync(event.cwd))
}

// Independent of tracker capture. Local work must also use the developer.
const workFile=session=>join(homedir(),'.claude','delivery-v1','work-'+hash(session))
function markWork(event,enabled){
  const file=workFile(event.session_id)
  try{unlinkSync(file)}catch(error){if(error.code!=='ENOENT')throw error}
  if(!enabled || !event.cwd)return
  mkdirSync(join(homedir(),'.claude','delivery-v1'),{recursive:true,mode:0o700})
  writeFileSync(file,hash(realpathSync(event.cwd)),{flag:'wx',mode:0o600})
}
export function implementing(event){
  const file=workFile(event.session_id)
  const stat=lstatSync(file,{throwIfNoEntry:false})
  return stat?.isFile() && stat.size===64 && Date.now()-stat.mtimeMs<86400000 &&
    readFileSync(file,'utf8')===hash(realpathSync(event.cwd))
}

const followFile=session=>join(directory,'follow-'+hash(session))
export function clearFollowup(session){
  try{unlinkSync(followFile(session))}catch(e){if(e.code!=='ENOENT')throw e}
}
export function pendingFollowup(event,p){
  const file=followFile(event.session_id)
  const stat=lstatSync(file,{throwIfNoEntry:false})
  return stat?.isFile() && stat.size===64 && Date.now()-stat.mtimeMs<86400000 &&
    readFileSync(file,'utf8')===hash(p.root)
}
// Only an exact, top-level Desktop task card in a completed Delivery context.
// Do not infer work, inherit a ticket, or grant exceptions from the card.
function taskCard(event,text,onCommand){
  const m=/^Do this task here: (?:“([^“”\x00-\x1f]{1,900})”|"([^"\x00-\x1f]{1,900})")$/.exec(text)
  if(!m || !event.cwd || event.isMeta || event.is_meta)return
  const args=(m[1]??m[2]).trim()
  if(!args || /^[-/<>]/.test(args) || /(?:^|\s)\/(?:delivery:)?(?:build-feature|fix-bug|review-pr)\b/.test(args))return
  const p=project(event.cwd),prior=sessionRun(p,event.session_id)
  const review=/^review (?:the )?(?:PR|MR|pull request|merge request)\b/i.test(args)
  if(prior && prior.phase!=='complete')return
  if(!prior && !(review && reviewing(event)))return
  const kind=review?'review-pr':/^(?:fix|correct|repair|resolve)\b/i.test(args)?'fix-bug':
    /^(?:build|implement|add|create)\b/i.test(args)?'build-feature':prior?.kind
  if(!['fix-bug','build-feature','review-pr'].includes(kind))return
  const skill='delivery:'+kind
  mkdirSync(directory,{recursive:true,mode:0o700})
  writeFileSync(marker(event.session_id),digest(event,skill,args),{flag:'wx',mode:0o600})
  markReview(event,review)
  markWork(event,!review)
  scopeReads(event,review?undefined:args)
  if(!review)writeFileSync(followFile(event.session_id),hash(p.root),{flag:'wx',mode:0o600})
  onCommand?.(kind,args)
  return 'Explicit Desktop follow-up. Use Skill once with '+skill+' and only the exact title inside the quotes as args. '+
    (review?'Standalone read-only review. Do not start a run.':'Start a new checkpoint before edits. Choose a separate branch first. No resume or inherited ticket, gates, approval or PR. Preserve restrictions and unfinished work.')+
    ' No permissions are granted.'
}

export function intake(event,onCommand){
  if(event.hook_event_name!=='UserPromptSubmit' || !event.session_id || event.agent_id || event.agent_type)return
  scopeShell(event.session_id)
  const file=marker(event.session_id)
  try{unlinkSync(file)}catch(error){if(error.code!=='ENOENT')throw error}
  if(typeof event.prompt!=='string')return
  // Desktop may prepend both linked-session and worktree reminders. Ignore only that prefix.
  let text=event.prompt.trim().replace(/\r\n/g,'\n')
  while(text.startsWith('<system-reminder>')){
    const end=text.indexOf('</system-reminder>')
    if(end<0 || text.slice(1,end).includes('<system-reminder>'))break
    text=text.slice(end+'</system-reminder>'.length).trimStart()
  }
  const direct=/^\/(?:delivery:)?(build-feature|fix-bug|review-pr)(?:\s+([\s\S]*))?$/.exec(text)
  clearFollowup(event.session_id)
  const card=taskCard(event,text,onCommand)
  if(card)return card
  markReview(event,direct?.[1]==='review-pr')
  markWork(event,direct && direct[1]!=='review-pr')
  scopeReads(event,direct && direct[1]!=='review-pr'?(direct[2]??''):undefined)
  if(direct)onCommand?.(direct[1],direct[2]??'')
  let task
  try{task=launchTask(text)}
  catch(error){
    if(!(error instanceof Refused))throw error
    return 'Delivery cannot start this delegated task. '+error.message+' Do not call its Skill or do the work manually. Report this and ask the launching session to send a corrected Task.'
  }
  if(!task)return
  const {name,args}=task
  const value=digest(event,name,args)
  mkdirSync(directory,{recursive:true,mode:0o700})
  writeFileSync(file,value,{flag:'wx',mode:0o600})
  onCommand?.(name.slice('delivery:'.length),args)
  return 'For this explicit Delivery task use Skill once with '+name+' and the exact arguments from its Task line. Preserve all background and restrictions. This authorizes no additional actions.'
}

function guard(event){
  const {skill,args}=event.tool_input??{}
  if(event.tool_name!=='Skill' || !/^(?:delivery:)?(?:build-feature|fix-bug|review-pr)$/.test(skill))return
  let reason=''
  try{
    if(event.agent_id || event.agent_type)throw new Refused('Only the main conversation can start Delivery, not a subagent.')
    if(event.hook_event_name==='PreToolUse' && event.session_id && typeof args==='string'){
      const file=marker(event.session_id)
      const stat=lstatSync(file,{throwIfNoEntry:false})
      const age=Date.now()-stat?.mtimeMs
      if(stat?.isFile() && stat.size===64 && age>=-1000 && age<300000 &&
         readFileSync(file,'utf8')===digest(event,skill,args)){
        unlinkSync(file)
      }else{
        // A waiting launch task explains a refusal better than a missing message does.
        if(stat)reason=age<300000?'The Skill call does not match the command, exact arguments and folder of the launch task.':
          'The launch task is more than five minutes old.'
        const message=peerTask(event)
        mkdirSync(directory,{recursive:true,mode:0o700})
        // Atomic single use even if two Skill calls arrive concurrently.
        const receipt=join(directory,'peer-'+hash(JSON.stringify([event.session_id,message])))
        try{writeFileSync(receipt,'',{flag:'wx',mode:0o600})}
        catch(error){throw error.code==='EEXIST'?new Refused('This task was already used once. Ask the launching session to send a new message.'):error}
      }
      markReview(event,skill==='delivery:review-pr')
      markWork(event,skill!=='delivery:review-pr')
      scopeReads(event,skill==='delivery:review-pr'?undefined:args)
      return
    }
  }catch(error){
    // Missing, expired or contested handoff. Fail closed for Delivery only.
    if(error instanceof Refused)reason||=error.message
  }
  return {hookEventName:'PreToolUse',permissionDecision:'deny',
    permissionDecisionReason:'Delivery needs a direct slash command or an explicit coordinator Task with the same namespaced command and exact arguments. '+(reason && 'Reason: '+reason+' ')+'Stop this delivery and report the blocked handoff. Do not continue manually. For a fresh Desktop assignment, have the launching coordinator send Task: on the first line and /delivery:build-feature, /delivery:fix-bug or /delivery:review-pr with the exact arguments on the second. If the reason names missing Claude Desktop records, use a direct slash command.'}
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const decision=guard(JSON.parse(readFileSync(0,'utf8')))
  if(decision)console.log(JSON.stringify({hookSpecificOutput:decision}))
}
