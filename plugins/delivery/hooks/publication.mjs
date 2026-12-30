import {hash,revision,sessionRun} from '../scripts/store.mjs'
import {reviewing} from './invocation.mjs'
import {checkedFile} from '../scripts/pr-file.mjs'
import {segments} from '../scripts/gate-equivalence.mjs'
import {ticketHold} from '../scripts/ticket-hold.mjs'

function action(command){
  // Identify the operation prefix even if --description uses a substitution.
  const prefix=command.split(/\s+(?:--(?:body(?:-file)?|description)|-[Fbd])(?=[=\s])/)[0]
  for(const [words] of segments(prefix)){
    let i=0
    while(/^(?:env|command|[A-Za-z_]\w*=.*)$/.test(words[i]))i++
    const args=words.slice(i).join(' ')
    if(/^(?:(?:gh\w* pr|glab mr) create|az repos pr create)(?: |$)/.test(args))return 'create'
    if(/^az repos pr update\b/.test(args) && / --auto-complete(?:[= ]true)?(?: |$)/i.test(args) &&
       !/ --auto-complete[= ]false\b/i.test(args))return 'autocomplete'
    if(/^(?:gh\w* pr edit|glab mr update|az repos pr update)\b/.test(args) &&
       /\s(?:--(?:body(?:-file)?|description)|-[Fbd])(?=[=\s])/.test(command))return 'edit'
  }
}

// Accept one literal input. Only recognize a quoted file read for hosts
// without a body-file flag. Do not expand shell syntax or inspect other paths.
function matchesPayload(command,p,run){
  const digest=run.publicationText.payload
  const parts=[...segments(command)]
  if(parts.length!==1 || parts[0][1])return false
  const [words]=parts[0]
  const inputs=[]
  for(let i=0;i<words.length;i++){
    const match=/^(--body-file|-F|--body|-b|--description|-d)(?:=(.*))?$/s.exec(words[i])
    if(match)inputs.push([match[1],match[2]??words[++i]])
  }
  if(inputs.length!==1)return false
  const [[key,value]]=inputs
  if(!value)return false
  if(key==='--body-file'||key==='-F')return checkedFile(p,run,value,digest)
  if(hash(value)===digest)return true
  const cat=/^\$\(cat '([^'\n]+)'\)$/.exec(value)
  return !!cat && checkedFile(p,run,cat[1],digest)
}

// Match literal options, never text embedded in the PR title or description.
// An omitted transition choice can reuse a setting from the live PR.
function* azureWrites(command){
  for(const [words] of segments(command)){
    let i=0
    while(/^(?:env|command|exec|[A-Za-z_]\w*=.*)$/.test(words[i]))i++
    if(!/(?:^|\/)az$/.test(words[i]) || words[i+1]!=='repos' || words[i+2]!=='pr')continue
    const operation=words[i+3]
    if(['create','update','set-vote'].includes(operation))yield {operation,args:words.slice(i+4)}
  }
}

function azureHold(writes,run){
  for(const {operation,args} of writes){
    if(operation==='set-vote')continue
    const values=name=>args.flatMap((arg,index)=>arg===name?[args[index+1]]:
      arg.startsWith(name+'=')?[arg.slice(name.length+1)]:[])
    if(operation==='update'){
      const pr=run.pr??run.ci?.previousPR
      if(pr?.host!=='azure')continue
      const ids=values('--id')
      if(ids.length===1 && /^\d+$/.test(ids[0]) && Number(ids[0])!==Number(pr.url.split('/').at(-1)))continue
    }
    const transitions=values('--transition-work-items')
    if(transitions.length===1 && /^false$/i.test(transitions[0]))continue
    if(transitions.length || values('--auto-complete').some(v=>!/^false$/i.test(v)) ||
       values('--status').some(v=>/^completed$/i.test(v)))return ticketHold(run,'azure')
  }
}

export function publicationProblem(event,p){
  const command=event.tool_input.command,op=action(command)
  const review=reviewing(event)
  const writes=/az\s+repos\s+pr\b/.test(command)?[...azureWrites(command)]:[]
  if(review && (op || writes.length || /^(?:az repos pr (?:update|create|set-vote)\b|(?:gh\w* pr|glab mr) (?:edit|merge|update|approve|review|comment|close)\b)/.test(command.trim())))
    return 'Standalone PR review is read-only. Report the finding without changing the branch, PR or completion settings.'
  const checkAzure=writes.length && /--(?:auto-complete|status|transition-work-items)\b/.test(command)
  if(review || (!op && !checkAzure))return
  const run=sessionRun(p,event.session_id)
  if(!run || !run.publicationFlow || run.scope==='local')return
  if(run.mergedAt){
    if(op==='edit' && run.publicationText?.needsSync)
      return 'The linked PR merged before refresh. Discard the stale description update and report the gap.'
    return
  }
  if(checkAzure){
    const hold=azureHold(writes,run)
    if(hold)return hold
  }
  if(!op)return
  if(event.agent_id||event.agent_type)return 'Only the coordinator can publish a PR.'
  if(op==='autocomplete')return 'A partial Azure update can clear completion choices. Use pr-options with the latest live snapshot and verified authorization.'
  if(op==='create' && (run.pr||run.ci?.previousPR))return 'Update the existing PR. Use link and pr-sync on the new head.'
  const proof=run.publicationText
  if(!proof || proof.token!==run.candidate?.token || proof.session!==event.session_id || proof.head!==revision(p).head)
    return run.pr?'Recheck the linked head, then use pr-sync on a fresh snapshot. Preserve edits.':
      'Dispatch pr-agent once and run pr-text --agent on the reviewed commit first. Use an explicit fallback only if unavailable or invalid.'
  if(op==='edit' && run.pr?.head!==proof.head)return 'Link this head to the original PR before pr-sync.'
  if(!matchesPayload(command,p,run))
    return 'Keep the complete managed section. Use the current bodyFile from pr-text for create or pr-sync for update. Use --body-file where supported. Verify the live PR before any retry.'
}
