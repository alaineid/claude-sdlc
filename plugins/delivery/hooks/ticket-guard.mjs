// Guard recognized state transitions only. A successful preflight never grants
// permission, substitutes for host checks or executes user-supplied commands.
import {readFileSync,readdirSync} from 'node:fs'
import {basename,isAbsolute} from 'node:path'
import {load,project} from '../scripts/store.mjs'
import {parse} from '../scripts/ticket.mjs'
import {reviewing} from './invocation.mjs'
import {recoverTicket} from '../scripts/ticket-recovery.mjs'

function option(args,...names){
  const values=[]
  for(const [i,word] of args.entries()){
    if(names.includes(word))values.push(args[i+1]?.startsWith('--')?'':args[i+1]??'')
    else for(const name of names)if(word.startsWith(name+'='))values.push(word.slice(name.length+1))
  }
  return values
}

// Inspect only direct literal CLI calls. Never interpret a quoted script as a command.
function cli(args){
  while(/^(?:[A-Za-z_]\w*=|(?:env|command|exec|then|do|if|!)$)/.test(args[0]))args.shift()
  const verb=[basename(args[0]??''),...args.slice(1,4)].join(' ')
  if(verb==='az boards work-item update'){
    const states=option(args,'--state')
    if(args.includes('--fields')||args.some(a=>a.startsWith('--fields=')))
      for(const a of args)if(/^(?:--fields=)?System\.State=/i.test(a))states.push(a.replace(/^(?:--fields=)?System\.State=/i,''))
    if(!states.length)return []
    const orgs=option(args,'--org','--organization')
    const ids=option(args,'--id')
    return ids.map(key=>({tracker:'azure',key,org:orgs.length===1?orgs[0]:undefined,state:states[0],
      invalid:orgs.length!==1||!orgs[0]||ids.length!==1||states.length!==1}))
  }
  if(verb==='acli jira workitem transition'){
    const keys=option(args,'--key')
    const states=option(args,'--status')
    return keys.flatMap(k=>k.split(',')).map(key=>({tracker:'jira',key:key.trim(),state:states[0],
      invalid:states.length!==1||keys.length!==1||keys[0].includes(',')}))
  }
  return []
}

function requested(tool,input){
  if(tool==='Bash'){
    const command=input?.command
    if(typeof command!=='string'||!/(?:work-item|workitem)/.test(command))return []
    const words=command.match(/(?:[^\s;&|()'"\\]|\\[\s\S]|'[^']*'|"[^"]*")+|[;&|()\n]+/g)??[]
    let args=[]
    const writes=[]
    for(const part of [...words,';']){
      if(/^[;&|()\n]/.test(part)){writes.push(...cli(args));args=[]}
      else args.push(part.replace(/'([^']*)'|"([^"]*)"|\\(.)/g,(_,a,b,c)=>a??b??c))
    }
    return writes
  }
  if(!tool?.startsWith('mcp__') || !input)return []
  const name=tool.toLowerCase().replace(/[-_]/g,'')
  if(/(?:updateworkitem|workitem(?:write|update))$/.test(name)){
    const patches=input.updates??input.patch??input.fields
    const states=Array.isArray(patches)?patches.filter(x=>/^\/?(?:fields\/)?System\.State$/i.test(x?.path) && x.op!=='test')
      .map(x=>x.value):Object.entries(patches??{}).filter(([key])=>/^System\.State$/i.test(key)).map(([,value])=>value)
    if('state' in input)states.push(input.state)
    return states.length?[{tracker:'azure',key:input.id??input.workItemId,org:input.organization??input.org,
      project:input.project,state:states[0],invalid:states.length!==1}]:[]
  }
  if(name.includes('jira') && name.includes('transition') && !/(?:get|list).*transitions/.test(name)){
    const id=input.transition?.id??input.transitionId??input.transition_id
    const state=input.transition?.to?.name??input.status
    return [{tracker:'jira',key:input.issueIdOrKey??input.issueKey??input.issue_key??input.key,
      site:input.site??input.siteUrl??input.cloudId,state,byId:/^[1-9]\d*$/.test(id)}]
  }
  return []
}

function matches(url,item){
  const t=parse(url)
  if(t.tracker!==item.tracker || String(t.key)!==String(item.key).toUpperCase())return false
  if(t.tracker==='jira'){
    if(!/^https:\/\//i.test(item.site))return true
    try {return new URL(item.site).origin===t.site}catch{return false}
  }
  const org=String(item.org??'').replace(/^https:\/\/dev\.azure\.com\//i,'').replace(/\/$/,'')
  return (!org || org.toLowerCase()===t.org.toLowerCase()) &&
    (!item.project || String(item.project).toLowerCase()===t.project.toLowerCase())
}

const sha=value=>typeof value==='string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value)
const instant=value=>typeof value==='string' && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value)?Date.parse(value):NaN
function check(run,url,item,event){
  if(event.agent_id || event.agent_type)return 'Only the coordinator may transition a tracked ticket.'
  const t=run.tickets?.find(row=>row.url===url)
  if(!t)return 'Register the scoped ticket before changing its state.'
  const access=t.access??(t.action==='read-only'?'read-only':'both')
  if(access==='read-only' || ['blocked','terminal'].includes(t.action))return 'This ticket is read-only or blocked.'
  if(item.invalid || (!item.byId && (typeof item.state!=='string'||!item.state.trim()||/[$\x60\x00-\x1f]/.test(item.state))))
    return 'Use one exact ticket, organization and literal destination per transition.'
  if(t.action==='transition' && !run.pr && run.phase!=='complete'){
    if(['both','start-only'].includes(access) && t.target && (item.state===t.target || (item.byId&&!item.state)))return
    return 'Only the registered start transition is eligible before work.'
  }
  if(!['both','close-only'].includes(access))return 'This ticket has no merge transition permission.'
  const r=run.release
  const at=instant(r?.at),merged=instant(run.mergedAt),now=Date.now()
  const early=r?.early===true && t.onMerge===true && !!t.mergeState && ['ci-verified','deployment-pending','complete'].includes(run.phase)
  if(!(r?.early?early:run.phase==='complete') || r?.session!==event.session_id || !Array.isArray(r.tickets) || !r.tickets.includes(url) ||
     !sha(r.head) || r.head!==run.pr?.head || !sha(r.merge) || r.merge!==run.merge ||
     !Number.isFinite(merged) || !Number.isFinite(at) || at<merged-60000 || at>now+60000 || now-at>600000)
    return 'Wait for all required follow-up checks and a fresh successful merge sync in this session. Confirm this ticket is released before issuing a separate transition.'
  if(t.mergeState && (item.state!==undefined || early) && item.state!==t.mergeState)return 'Use the exact authorized destination recorded for this ticket.'
}

function guard(event){
  const {cwd,session_id:session,tool_name,tool_input}=event
  if(!session || !cwd || !isAbsolute(cwd))return
  const writes=requested(tool_name,tool_input)
  if(!writes.length)return
  if(reviewing(event))return 'Standalone PR review is read-only. Never transition a ticket during review.'
  const p=project(cwd)
  const runs=[]
  for(const name of readdirSync(p.dir)){
    if(!/^[a-f0-9]{10}\.json$/.test(name))continue
    try{
      const run=load(p,name.slice(0,10))
      if(run.scope!=='local' && [run.session,run.syncSession,run.release?.session].includes(session))runs.push(run)
    }catch{ /* An unrelated invalid record must not disable checks on a valid run. */ }
  }
  if(writes.some(item=>item.tracker==='azure')){
    try{if(recoverTicket(event,runs))return}
    catch{return 'Azure recovery requires the coordinator, fresh evidence and the exact one-use ticket-recovery command.'}
  }
  runs.sort((a,b)=>Number(a.phase==='complete')-Number(b.phase==='complete') || String(b.updated).localeCompare(String(a.updated)))
  for(const item of writes){
    for(const run of runs){
      const scope=run.ticketScope??run.tickets?.map(t=>t.url)??[]
      const urls=scope.filter(url=>{
        try{return matches(url,item)}catch{return false}
      })
      if(!urls.length)continue
      if(urls.length!==1)return 'Ambiguous scoped ticket. Confirm the tracker and project.'
      const reason=check(run,urls[0],item,event)
      if(reason)return reason
      break
    }
  }
}

try{
  const reason=guard(JSON.parse(readFileSync(0,'utf8')))
  if(reason)console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',
    permissionDecision:'deny',permissionDecisionReason:reason}}))
}catch{ /* No matching readable project or checkpoint. */ }
