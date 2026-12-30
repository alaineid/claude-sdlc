// Passive asyncRewake diagnostics. Never signal processes, read command lines,
// classify a test verdict, release a slot or request a retry.
import {lstatSync,readFileSync} from 'node:fs'
import {basename,dirname} from 'node:path'
import {pathToFileURL} from 'node:url'
import {setTimeout as sleep} from 'node:timers/promises'
import {active,project} from '../scripts/store.mjs'
import {needsOutput} from '../scripts/gate-output.mjs'
import {taskState,validTask} from '../scripts/native-task.mjs'
import {sample} from '../scripts/process-tree.mjs'
import {implementing,reviewing} from './invocation.mjs'
import {segments} from '../scripts/gate-equivalence.mjs'

const quiet=60,interval=30,uncertain=180
function gitCall(command){
  for(const [words] of segments(command)){
    let i=0
    while(/^(?:command|env|exec|[A-Za-z_]\w*=.*)$/.test(words[i]))i++
    if(basename(words[i]??'')==='git')return true
  }
}
function identity(event,git){
  const {session_id:session,cwd}=event
  if(reviewing(event))return git?'review-pr':undefined
  const p=project(cwd)
  const run=active(p).find(r=>r.session===session && ['build-feature','fix-bug'].includes(r.kind))
  if(run)return run.id
  if(implementing(event))return 'intake'
}

export function diagnosis(before,after,idle){
  if(idle<quiet+interval || !before || !after || before.active || after.active ||
     before.members!==after.members || after.cpu<before.cpu || after.cpu-before.cpu>0.1)return
  const held=after.git.find(g=>!g.active && g.elapsed>=interval && before.git.some(p=>
    p.pid===g.pid && p.parent===g.parent && p.cpu===g.cpu && g.elapsed-p.elapsed>=interval-2))
  if(held)return {kind:'git',pid:held.pid}
  if(idle>=uncertain)return {kind:'quiet'}
}

// Reset both the timer and the CPU baseline on new evidence. A quiet log
// alone can justify a status check, never a claim that Git is hung.
export async function watchProgress(job,read,{clock=Date.now,pause=sleep,inspect=sample}={}){
  const start=clock()
  let changed=start,signature,previous,measured=0,delay=250
  while(clock()-start<3600000){
    const state=read()
    if(state?.status!=='running')return
    const now=clock()
    if(signature!==state.signature){
      signature=state.signature
      changed=now
      previous=undefined
      measured=0
    }
    const idle=Math.floor((now-changed)/1000)
    if(idle>=quiet && (!measured || now-measured>=interval*1000)){
      const current=inspect({...job,age:(now-start)/1000})
      const finding=diagnosis(previous,current,idle) ??
        (!previous && !current && measured && idle>=uncertain?{kind:'unknown'}:undefined)
      if(finding){
        const check=read()
        if(check?.status!=='running')return
        if(check.signature===signature)return {...finding,idle}
      }
      previous=current
      measured=now
    }
    await pause(delay)
    delay=Math.min(5000,delay*2)
  }
}

export function warning(result,id){
  const subject=id?'Background task '+id:'Foreground command'
  const reason=result.kind==='git'?'Possible Git stall. Git PID '+result.pid+
    ' stayed idle in this process tree across two samples. Check its parent, Git file monitor and any credential prompt.':
    result.kind==='unknown'?'Process details unavailable. A slow check can still be healthy.':'No active CPU or child progress observed. Check for an expected wait.'
  return subject+' has no new '+(id?'output':'result')+' for '+result.idle+' seconds. '+reason+
    ' Report the current blocker or progress promptly. Keep the original task and evidence. Do not kill, retry, release capacity or infer failure from this warning.'
}

export async function taskWatch(event,foreground,options){
  try{
    const {session_id:session,tool_input:input,agent_type:role,tool_response:response}=event
    if(!session || !event.cwd || !event.tool_use_id || event.tool_name!=='Bash' ||
       typeof input?.command!=='string' || role && !role.startsWith('delivery:'))return
    const pre=!!foreground
    if(pre?event.hook_event_name!=='PreToolUse'||input.run_in_background:
       event.hook_event_name!=='PostToolUse'||!response?.backgroundTaskId||response.interrupted||response.is_error||response.isError)return
    const git=gitCall(input.command)
    if(!git && !needsOutput(input.command) && !(role==='delivery:tester' && !pre))return
    const scope=identity(event,git)
    if(!scope)return
    const job={session}
    let read=foreground
    if(!pre){
      const {backgroundTaskId:taskId,backgroundOutputPath:path}=response
      if(!validTask(taskId,path)||basename(dirname(path))!=='tasks'||basename(dirname(dirname(path)))!==session)return
      Object.assign(job,{taskId,path})
      const first=lstatSync(path)
      if(!first.isFile()||first.size>0 && Date.now()-first.mtimeMs>300000)return
      read=()=>{
        const stat=lstatSync(path)
        if(!stat.isFile()||stat.dev!==first.dev||stat.ino!==first.ino)return
        return {status:taskState(job).status,signature:stat.size+':'+stat.mtimeMs}
      }
    }
    const result=await watchProgress(job,read,options)
    if(result && identity(event,git)===scope && read()?.status==='running')return warning(result,job.taskId)
  }catch{ /* Never make a permission decision or assert progress on incomplete data. */ }
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const message=await taskWatch(JSON.parse(readFileSync(0,'utf8')))
  if(message){console.error(message);process.exitCode=2}
}
