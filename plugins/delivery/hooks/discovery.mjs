// Scope discovery controls to this session, worktree and stage. Store hashes
// of successful searches only. Never store source, questions or answers.
import {lstatSync,lutimesSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {active,hash,project} from '../scripts/store.mjs'
import {discoveryLimits,discoveryRoles} from '../scripts/policy.mjs'
import {countRead,searchCommand} from './inspection.mjs'

export const discovering=run=>run?.workflowVersion>=7 && run.timeline?.at(-1)?.stage==='discovery'

export function briefProblem(run,role,text){
  if(!discovering(run) || !discoveryRoles.includes(role) || typeof text!=='string')return
  const limit=discoveryLimits(run.tier)?.promptChars
  const body=text.replace(/^\s*Risk:[^\n]*\n[^\n]*\n/,'').replace(/\x60[^\x60\n]*\x60|https?:\/\/\S+/g,'')
  const questions=body.match(/\?(?=\s|$)/g)??[]
  const labels=body.match(/^\s*(?:question|decision|task)\s*\d*\s*:/gim)??[]
  const numbered=body.match(/^[ \t]*\d{1,2}[.)][ \t]+(?=[A-Za-z])/gm)??[]
  const inline=/(?:^|:[ \t]+)1([.)])[ \t]+[A-Za-z][^\n]*?[ \t]2\1[ \t]+[A-Za-z]/m.test(body)
  if(text.length>limit || questions.length>1 || labels.length>1 || numbered.length>1 || inline)
    return 'Narrow discovery to one question in '+limit+' characters including the header. Do not compress a list of decisions. Give one outcome, cite input paths and stop when answered. Keep all other requirements with the coordinator.'
}

export function handbackProblem(run,type,text){
  if(!discovering(run) || !type?.startsWith('delivery:') || !discoveryRoles.includes(type.slice(9)) ||
    typeof text!=='string')return
  // Allow a small overrun. Writing the same report again costs more than it saves.
  if(text.length>2400 || (text.match(/\S+/g)?.length??0)>300)
    return 'Condense the existing evidence to 250 words and 2400 characters total, including references. Keep the decision or cause, locations, check result, risks and one gap. Do not investigate again or omit a blocker.'
}

function searchKey(p,run,event){
  const {tool_name:name,tool_input:input,cwd}=event
  if(!discovering(run) || !input)return
  let args
  if(name==='Grep'||name==='Glob')args=Object.entries(input).sort(([a],[b])=>a.localeCompare(b))
  else if(name==='Bash' && typeof input.command==='string' &&
    searchCommand(input.command) &&
    !/[\r\n;&<>$\x60]|\|(?!\s*(?:head|tail|grep|sort|wc)\s)|\s-(?:exec\w*|ok\w*|delete|fprint\w*)\b/.test(
      input.command.replace(/'[^']*'|"[^"$\x60\\]*"/g,'Q').replace(/ 2>\/dev\/null(?= |$)/g,'')))args=input.command.trim()
  else return
  return join(p.dir,run.id+'.search-'+hash(JSON.stringify([run.session,run.timeline.at(-1).at,cwd,name,args])))
}

export function coordinatorSearch(p,run,event,budget){
  const limit=budget?.discovery?.coordinatorSearches
  if(!limit || event.agent_type || event.agent_id)return
  const path=searchKey(p,run,event)
  if(!path)return
  const prior=lstatSync(path,{throwIfNoEntry:false})
  if(prior?.isFile() && Date.now()-prior.mtimeMs<120000)
    return 'Reuse this successful discovery search from the current session or worker handback. For a remaining gap, inspect the specific file or narrow the query.'
  const count=countRead(p,run,event,['coordinator',budget.start])
  if(count>limit)return 'Coordinator discovery search limit reached. Reuse findings and delegate only a missing question. Read confirmed paths directly. Keep required checks and ticket evidence.'
  if(count===limit || count===limit/2)return {additionalContext:'Coordinator discovery has used '+count+' of '+limit+' searches. Stop surveying the repository. Reuse worker evidence or delegate the one unresolved question.'}
}

function remember(event){
  if(event.hook_event_name!=='PostToolUse'||!event.session_id||event.tool_response==null ||
     event.tool_response.is_error || event.tool_response.interrupted || event.tool_response.exitCode ||
     event.tool_response.exit_code || event.tool_response.error ||
     (event.agent_id || event.agent_type) && !discoveryRoles.some(r=>event.agent_type==='delivery:'+r))return
  if(event.tool_name==='Bash' && !searchCommand(event.tool_input?.command) ||
     event.tool_input?.run_in_background || event.tool_response.backgroundTaskId)return
  const p=project(event.cwd)
  const run=active(p).find(r=>r.session===event.session_id)
  const path=searchKey(p,run,event)
  if(!path)return
  try {writeFileSync(path,'',{flag:'wx',mode:0o600})}
  catch(error){
    if(error.code==='EEXIST' && lstatSync(path).isFile()){
      const now=new Date()
      lutimesSync(path,now,now)
    }
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  try {remember(JSON.parse(readFileSync(0,'utf8')))} catch { /* No receipt available for reuse. */ }
}
