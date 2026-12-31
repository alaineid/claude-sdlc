import {observeWorker} from '../scripts/workers.mjs'
import {appendFileSync,existsSync,lstatSync,readFileSync} from 'node:fs'
import {join,basename} from 'node:path'
import {assignment,discoveryScope} from '../scripts/delegation.mjs'
import {handbackProblem} from './discovery.mjs'
import {sourceStatus} from '../scripts/tester-source.mjs'
import {readVerdict} from '../scripts/checks.mjs'
import {paused} from '../scripts/early-tester.mjs'
import {brief,collect,reviewer,scopeId} from '../scripts/review-context.mjs'
import {active,project,sessionRun,usage} from '../scripts/store.mjs'

// Historical billing lookup only. Unknown versions retain usage with a null estimate.
// USD per million, calibrated against Claude Code 2.1.358 list estimates.
// Ordinary input, output, cache hit, five-minute write, one-hour write.
const rates={
  'claude-haiku-5-5':[0.1,0.5,0.01,0.125,0.2],
  'claude-sonnet-5-6':[2,10,0.1,2.5,4],
  'claude-opus-5-6':[4,20,0.2,5,8]
}
function stats(path,e,response,run) {
  const requests=new Map(),reads=new Set()
  if (!path || basename(path)!=='agent-'+e.agent_id+'.jsonl'||!lstatSync(path).isFile()) return {}
  // Ignore copied attachments and time between a handback and a later assignment.
  let first,last,elapsed=0,segments=0
  function endSegment() {
    if(first!==undefined && last!==undefined) {
      elapsed+=Math.max(0,last-first)
      segments++
    }
    first=last=undefined
  }
  for(const line of readFileSync(path,'utf8').split('\n')) {
    if(!line) continue
    let row
    try {row=JSON.parse(line)} catch {continue}
    if(row.agentId!==e.agent_id||row.sessionId!==e.session_id) continue
    const m=row.message
    if(row.type==='user' && m?.role==='user' && run.delegation && ['delivery:developer','delivery:architect'].includes(e.agent_type)){
      const parts=Array.isArray(m.content)?m.content.filter(x=>x.type==='text').map(x=>x.text):[m.content]
      for(const part of parts)response.assigned??=/^Delivery assignment ([0-9a-f]{20})$/m.exec(part)?.[1]
    }
    if(row.type==='user' && m?.role==='user' && run.candidate && reviewer(e.agent_type.slice(9))){
      const parts=Array.isArray(m.content)?m.content.filter(x=>x.type==='text').map(x=>x.text):[m.content]
      if(parts.some(text=>typeof text==='string' && text.includes(brief(run))))response.scopeId=scopeId(run)
      // A packet reference alone is not evidence the worker saw its contents.
      if(Array.isArray(m.content))for(const block of m.content){
        if(block.type!=='tool_result' || block.is_error || !reads.has(block.tool_use_id))continue
        const values=Array.isArray(block.content)?block.content.map(x=>x.text):[block.content]
        if(values.some(text=>typeof text==='string' && text.includes(brief(run))))response.scopeId=scopeId(run)
      }
    }
    if(row.type==='assistant' && Array.isArray(m?.content)){
      // Use only the current assistant response. Never parse quoted tool output.
      for(const block of m.content){
        if(block.type==='tool_use' && block.name==='Read' && block.id)reads.add(block.id)
        if(block.type==='tool_use')response.message=block.name==='SubagentHandback'?block.input?.message:undefined
        if(block.type==='text')response.message=block.text
      }
    }
    const at=Date.parse(row.timestamp)
    if(Number.isFinite(at) && (row.type==='api-request'||row.type==='assistant')) {
      first??=at
      last=Math.max(last??at,at)
      if(row.type==='assistant' && Array.isArray(m?.content) &&
        m.content.some(b=>b.type==='tool_use'&&b.name==='SubagentHandback'))endSegment()
    }
    if(row.type==='assistant'&&m?.usage&&m.id&&m.model!=='<synthetic>') requests.set(m.id,m)
  }
  endSegment()
  if(!requests.size) return {}
  let cost=0,known=true,input=0,output=0,hit=0,written=0
  for(const {model,usage:u} of requests.values()) {
    const prices=rates[model]
    const hour=u.cache_creation?.ephemeral_1h_input_tokens||0
    const parts=[u.input_tokens,u.output_tokens,u.cache_read_input_tokens||0,(u.cache_creation_input_tokens||0)-hour,hour]
    if(!prices||!parts.every(n=>Number.isFinite(n)&&n>=0)) known=false
    else cost+=parts.reduce((sum,n,i)=>sum+n*prices[i],0)
    input+=parts[0]; output+=parts[1]; hit+=parts[2]; written+=parts[3]+parts[4]
  }
  return {requests:requests.size,segments,seconds:segments?Math.round(elapsed/1000):null,input,output,hit,written,
    estimatedUSD:known?Number((cost/1e6).toFixed(6)):null}
}
function record(e) {
  if(e.hook_event_name==='SubagentStart')return observeWorker(e)
  if(e.hook_event_name!=='SubagentStop'||!e.agent_type?.startsWith('delivery:')||!e.session_id||!e.agent_id)return
  const p=project(e.cwd)
  const run=e.agent_type==='delivery:pr-assistant'?sessionRun(p,e.session_id):active(p).find(r=>r.session===e.session_id)
  if(!run)return observeWorker(e)
  // In text mode ask once for a short replacement, without another investigation.
  const problem=handbackProblem(run,e.agent_type,e.last_assistant_message)
  if(problem && !e.stop_hook_active){
    console.log(JSON.stringify({decision:'block',reason:problem}))
    return
  }
  observeWorker(e)
  const path=join(p.dir,run.id+'.usage')
  if(existsSync(path)&&!lstatSync(path).isFile())return
  const row={agent:e.agent_id,role:e.agent_type.slice(9),model:e.model,effort:e.effort?.level??e.effort}
  const response={}
  try {Object.assign(row,stats(e.agent_transcript_path,e,response,run))} catch { /* missing transcript */ }
  if(row.role==='pr-assistant'){
    const line=(e.last_assistant_message||response.message||'').trim()
    row.session=e.session_id
    row.candidate=run.candidate?.token
    // Accept just one missing literal prefix on an observed agent response.
    // The renderer still verifies the route, candidate, fingerprint and exact ID set.
    if(line.length<=8192 && /^(?:PR-ORDER )?[0-9a-f]{16}( R[1-9]\d*)+$/.test(line)){
      if(!line.startsWith('PR-ORDER '))row.normalizedPrefix=true
      row.order=row.normalizedPrefix?'PR-ORDER '+line:line
    }
  }
  const assigned=assignment(run,row.role)
  if(assigned && (!response.assigned || assigned.startsWith(response.assigned)) &&
    (e.last_assistant_message||response.message)?.trim() && !problem && (row.role!=='developer' || run.work))
    row.assignment=assigned
  if(['analyst','architect','diagnostician'].includes(row.role))row.discoveryScope=discoveryScope(run)
  if(reviewer(row.role) || row.discoveryScope || ['tester','developer'].includes(row.role))row.session=e.session_id
  if(reviewer(row.role)){
    const prior=usage(p,run.id).find(a=>a.agent===row.agent && a.role===row.role)
    row.scopeId=response.scopeId??prior?.scopeId
    row.operational=collect(run,row.role,e.last_assistant_message||response.message,prior?.operational)
  }
  if(row.role==='tester' && run.verification?.checkId){
    row.checkId=run.verification.checkId
    row.verdict=readVerdict(p,run,e.last_assistant_message||response.message)
    // A pause for its own background command is not a handback yet.
    // Once it handed back in this round, later pauses do not undo that.
    const {batch}=run.verification
    if(row.verdict || !paused(e.session_id,e.agent_id) ||
      usage(p,run.id).some(a=>a.agent===row.agent && a.batch===batch))row.batch=batch
    // A later Read must never retroactively sign an earlier scope decision.
    if(row.verdict?.statuses.SCOPE==='PASS'){
      const sources=sourceStatus(p,run,e.agent_id)
      if(sources.required.length)row.verdict.sourceSession=e.session_id
      if(sources.missing.length)row.verdict.statuses.SCOPE='MISSING'
    }
  }
  appendFileSync(path,JSON.stringify(row)+'\n',{mode:0o600})
}
// Missing usage is never a reason to block the agent.
try {record(JSON.parse(readFileSync(0,'utf8')))}catch {console.error('Delivery usage unavailable')}
