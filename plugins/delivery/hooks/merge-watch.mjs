// PostToolUse runs with asyncRewake. No arbitrary Bash evaluation, ticket
// changes, detached process or untrusted host text in the wake-up message.
import {readFileSync,realpathSync} from 'node:fs'
import {resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {load,project} from '../scripts/store.mjs'
import {linkOptions} from '../scripts/monitor.mjs'
import {watchRun} from '../scripts/watch.mjs'

const runner=fileURLToPath(new URL('../scripts/run.mjs',import.meta.url))
function invocation(event){
  if(event.hook_event_name!=='PostToolUse' || event.tool_name!=='Bash' || !event.session_id ||
     event.agent_id || event.agent_type || !event.cwd)return
  const command=event.tool_input?.command
  const reply=event.tool_response
  if(typeof command!=='string' || !command.includes('run.mjs') || !reply ||
     reply.interrupted || reply.is_error || reply.exitCode || reply.exit_code ||
     command.length>128*1024 || /[\r\n\0]/.test(command))return
  const args=[]
  const input=command.trim()
  const token=/(?:'([^']*)'|"([^"$\x60\\]*)"|([\w./,:=%+-]+))(?:[ \t]+|$)/y
  while(token.lastIndex<input.length){
    const part=token.exec(input)
    if(!part)return
    args.push(part[1]??part[2]??part[3])
  }
  const [node,path,op,id,...params]=args
  if(!/^(?:\/[^\n]*\/)?node$/.test(node) || !['link','finish','monitor'].includes(op) ||
     !/^[a-f0-9]{10}$/.test(id) || realpathSync(resolve(event.cwd,path))!==realpathSync(runner))return
  const out=JSON.parse(typeof reply==='string'?reply:reply.stdout)
  if(out.id!==id)return
  const p=project(event.cwd)
  if(!p.git)return
  const run=load(p,id)
  const retry=op==='monitor'
  const {pr}=run
  if(!pr || out.phase!==run.phase || (run.session!==event.session_id && !(retry && run.syncSession===event.session_id)))return
  if(retry){
    if(params.length===2 && params[1]==='--session='+event.session_id)params.pop()
    if(params.length!==1 || params[0]!=='auto' || run.monitor!=='auto' || out.monitor!=='auto')return
  }else{
    if(run.phase!=='complete')return
    if(op==='link'){
      const {snapshot,monitor}=linkOptions(params.slice(3))
      if(monitor || snapshot && (out.prSync?.status!=='verified' || out.prSync.head!==pr.head ||
         out.prSync.url!==pr.url || out.prSync.base!==pr.base || run.publicationText?.head!==pr.head ||
         !run.publicationText.confirmed))return
      if(params[0]!==pr.url || params[1]!==pr.base || params[2]!==pr.head ||
         out.url!==pr.url || out.base!==pr.base || out.head!==pr.head)return
    }else if(!run.ci || params[0]!==pr.head)return
  }
  return {p,run,retry}
}

export async function mergeWatch(event,fetch,pause){
  let request
  try{request=invocation(event)}catch{return}
  if(!request)return
  const {p,run,retry}=request
  if(!['build-feature','fix-bug'].includes(run.kind))return
  let status
  try{status=await watchRun(p,run,retry,fetch,pause)}catch{status='error'}
  if(!status || status==='cancelled')return
  const sync='/'+run.kind+' --sync '+run.id
  if(status==='merged')return 'Delivery observed a possible merge. Follow lifecycle.md for '+sync+
    ' now. Re-read the live PR and record fresh sync evidence. Respect all pending checks, ticket scope and current permissions. This notification authorizes no writes or live tests.'
  const reason={timeout:'timed out',ended:'ended without a merge',error:'could not verify the linked PR'}[status]
  return 'Delivery merge watch '+reason+'. Leave tickets unchanged. Report the pending handoff and '+sync+
    ' for later reconciliation. Do not loop or automatically retry.'
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const message=await mergeWatch(JSON.parse(readFileSync(0,'utf8')))
  if(message){console.error(message);process.exitCode=2}
}
