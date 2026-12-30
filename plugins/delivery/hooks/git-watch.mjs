// Passive, one-shot reminder. Never signal a process or replay a Git operation.
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,readSync} from 'node:fs'
import {basename,dirname,join} from 'node:path'
import {gitTimeout} from './git-timeout.mjs'
import {taskWatch} from './task-watch.mjs'
import {setTimeout as pause} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'
import {sessionRun,load,project} from '../scripts/store.mjs'
import {gitActions} from './git.mjs'

function publishing(run,event){
  return run.session===event.session_id && run.workflowVersion>=7 && !run.pr &&
    ['pr','default'].includes(run.scope) && ['ready-to-publish','complete'].includes(run.phase)
}

// A fast call can finish before the async hook starts. Include the tail that
// already existed at startup. Skip missing, rotated or very busy transcripts.
function outstanding(event,initial){
  const fd=openSync(event.transcript_path,constants.O_RDONLY|constants.O_NOFOLLOW)
  try{
    const {ino,dev,size}=fstatSync(fd)
    const from=Math.max(0,initial.size-65536)
    if(dev!==initial.dev || ino!==initial.ino || size<initial.size || size-from>2097152)return false
    const buffer=Buffer.alloc(size-from)
    if(readSync(fd,buffer,0,buffer.length,from)!==buffer.length)return false
    const lines=buffer.toString().split('\n')
    if(from)lines.shift()
    for(const line of lines){
      if(!line || !line.includes(event.tool_use_id))continue
      let row
      try{row=JSON.parse(line)}catch{return false}
      if(row.type==='user' && row.sessionId===event.session_id && Array.isArray(row.message?.content) &&
        row.message.content.some(b=>b.type==='tool_result' && b.tool_use_id===event.tool_use_id))return false
    }
    return true
  }finally{closeSync(fd)}
}

// Release the hook as soon as the matching result is visible. A sleeping
// hook can otherwise keep a completed noninteractive CLI invocation alive.
async function waitForResult(ms,event,before){
  const deadline=performance.now()+ms
  for(let delay=250;performance.now()<deadline;delay=Math.min(5000,delay*2)){
    if(!outstanding(event,before))return
    await pause(Math.min(delay,Math.max(0,deadline-performance.now())))
  }
}

export async function gitWatch(event,wait=waitForResult){
  if(event.hook_event_name!=='PreToolUse'||event.tool_name!=='Bash'||event.agent_type||event.agent_id||
    !event.session_id||!event.tool_use_id||event.tool_input?.run_in_background||!event.transcript_path||
    basename(event.transcript_path)!==event.session_id+'.jsonl')return
  try{
    const action=[...gitActions(event.tool_input?.command,event.cwd)].find(a=>['add','stage','commit','push'].includes(a.op))
    if(!action)return
    const p=project(action.base)
    const run=sessionRun(p,event.session_id)
    if(!run || !publishing(run,event))return
    const before=lstatSync(event.transcript_path)
    if(!before.isFile())return
    await wait(120000,event,before)
    const current=load(p,run.id)
    if(!publishing(current,event))return
    // Claude can flush the timeout attachment only after PostToolUse exits.
    // Check it alongside the result, never by delaying the actual command.
    if(!outstanding(event,before))return gitTimeout(event,action,p,current)
    return 'Git '+action.op+' has no recorded result after 120 seconds. Check the current task, hook output and HEAD, plus the remote head for a push. Do not interrupt active work, skip hooks or retry until the process has ended and its outcome is known.'
  }catch{ /* No reliable evidence of a pending operation. */ }
}

// Keep the original publication reminder. Other foreground reads and tests
// use the same progress checks as background jobs, including in subagents.
export async function watchCommand(event,options){
  try{
    const {session_id:session,agent_id:id,transcript_path:path,tool_input:input}=event
    if(!path || !session || !event.tool_use_id || !input?.command || input.run_in_background)return
    if([...gitActions(input.command,event.cwd)].length)return gitWatch(event)
    let file=path
    if(id){
      if(!/^[\w-]+$/.test(id))return
      const name='agent-'+id+'.jsonl'
      if(basename(file)!==name)file=join(dirname(path),session,'subagents',name)
    }else if(basename(file)!==session+'.jsonl')return
    const before=lstatSync(file)
    if(!before.isFile())return
    const own={...event,transcript_path:file}
    return await taskWatch(event,()=>outstanding(own,before)?{status:'running',signature:'pending'}:undefined,options)
  }catch{ /* No reliable transcript for this operation. */ }
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const warning=await watchCommand(JSON.parse(readFileSync(0,'utf8')))
  if(warning){console.error(warning);process.exitCode=2}
}
