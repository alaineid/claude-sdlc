import {appendFileSync,lstatSync} from 'node:fs'
import {join} from 'node:path'
import {discoveryRoles} from '../scripts/policy.mjs'
import {hash} from '../scripts/store.mjs'
import {agentRepair,currentRepair,readyRepairs,setChanged} from '../scripts/repairs.mjs'

// Classification only. Recognize the same inspections when the coordinator
// uses Delivery's fallback search or disables the file monitor per invocation.
export function searchCommand(command){
  return /^\s*(?:grep|ugrep|rg|find|git\s+(?:(?:--no-optional-locks|--no-pager|-c\s+core\.fsmonitor=false)\s+)*grep|node\s+(?:"[^"]*\/inspect\.mjs"|'[^']*\/inspect\.mjs'|\S*\/inspect\.mjs)\s+search)\s/.test(command)
}

// Count inspection requests, never source contents, commands or agent messages.
// Unknown shell syntax and test runners are outside this guard.
function inspection({tool_name,tool_input}){
  if(['Read','Glob','Grep'].includes(tool_name))return true
  if(tool_name!=='Bash' || typeof tool_input.command!=='string')return false
  const cmd=tool_input.command.trim().replace(/ 2>\/dev\/null(?= |$)/g,'')
  if(/[<>\n]/.test(cmd) || /\bsed\s+-\w*i/.test(cmd))return false
  if(/^node\s+(?:"[^"]*\/inspect\.mjs"|'[^']*\/inspect\.mjs'|\S*\/inspect\.mjs)\s+(?:files|docs)\s/.test(cmd))return true
  return searchCommand(cmd) || /^(?:\S*\/)?(?:sed|grep|rg|ugrep|cat|ls|find|head|tail|wc|awk|nl|git\s+(?:(?:--no-optional-locks|--no-pager|-c\s+core\.fsmonitor=false)\s+)*(?:show|log|diff|grep|status|ls-files))(?:\s|$)/.test(cmd)
}

// Append only a byte per call, including when the worker sends a batch.
export function countRead(p,run,event,scope){
  const key=hash(JSON.stringify([run.session,event.agent_id,scope]))
  const path=join(p.dir,run.id+'.reads-'+key)
  try {if(!lstatSync(path).isFile())return} catch(error){if(error.code!=='ENOENT')throw error}
  appendFileSync(path,'.',{mode:0o600})
  return lstatSync(path).size
}

export function discoveryLimit(p,run,event,budget){
  const limits=budget?.discovery
  const role=event.agent_type?.slice('delivery:'.length)
  if(!limits || !event.agent_id || !discoveryRoles.includes(role) || !inspection(event))return
  const count=countRead(p,run,event,['discovery',budget.start,role])
  const {focusAfter,handBackAfter}=limits
  const focus=role==='diagnostician'?'Run the smallest permitted reproduction or identify its prerequisite.':
    role==='architect'?'Decide the open design question from the supplied findings.':'Return the affected path, acceptance gaps and a focused check.'
  if(count>handBackAfter)return 'Discovery reached '+handBackAfter+' inspections. Stop searching. Hand back verified evidence and the one missing fact now. Do not guess, retry or switch tools to evade the limit.'
  if(count===handBackAfter)return {additionalContext:'Last discovery inspection. Hand back the evidence, remaining uncertainty and next focused check now. Preserve any in-flight results.'}
  if(count===focusAfter)return {additionalContext:'Discovery has used '+count+' of '+handBackAfter+' inspections. Stop broad searches. '+focus+' Defer implementation inventory and release planning.'}
}

export function inspectionLimit(p,run,event){
  if(run.workflowVersion<4 || !event.agent_id || event.agent_type!=='delivery:developer' || !inspection(event))return
  const task=currentRepair(run)
  if(!task && (!run.work || run.phase!=='working' || run.repairs))return
  // Parallel developers each answer for their own file. If the host does not
  // expose the assignment, any progress on an open target lifts the limit.
  const sets=task?readyRepairs(run,p):[]
  const own=sets.length>1?agentRepair(run,p,event,sets):sets[0]
  if(own===null)return
  const name=own?.ids[0]??task?.id
  const count=countRead(p,run,event,name??'implementation')
  if(!count)return
  if(!task){
    if(count===16 || count===32)return {additionalContext:'Limit discovery to the current change. Use the existing handoff, finish the smallest safe edit and focused check, or hand back the missing fact. Report any context pressure now.'}
    return
  }
  if(count<8 || (own?[own]:sets).some(set=>setChanged(run,set)))return
  if(count===8)return {additionalContext:name+' has 8 inspections with no target change. Stop broad searches. Use the supplied location and focused check. If unsafe, hand back one specific blocker. Do not guess.'}
  if(count>16)return name+' reached 16 inspections without a target change. Stop searching and hand back the exact missing evidence and any test work now. Do not make a speculative edit, bypass this limit or retry the search.'
}
