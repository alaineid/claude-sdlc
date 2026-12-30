// Match Claude's own cancellation record, never text printed by the command.
// An after-the-fact tree comparison cannot replace missed permission checks.
import {closeSync,constants,fstatSync,openSync,readSync} from 'node:fs'
import {nativeTranscript} from '../scripts/native-task.mjs'
import {revision} from '../scripts/store.mjs'
import {checkCommit,checkStaging} from '../scripts/tree.mjs'

export function cancelled(event){
  const {session_id:session,tool_use_id:id,transcript_path:path}=event
  if(!id||!nativeTranscript(session,path))return
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const stat=fstatSync(fd)
    if(!stat.isFile())return
    const b=Buffer.alloc(Math.min(stat.size,256*1024))
    const n=readSync(fd,b,0,b.length,stat.size-b.length)
    for(const s of b.toString('utf8',0,n).split('\n').reverse()){
      if(!s.includes(id)||!s.includes('hook_cancelled'))continue
      let row
      try{row=JSON.parse(s)}catch{continue}
      const a=row.attachment
      if(row.type==='attachment' && !row.isSidechain && row.sessionId===session && row.cwd===event.cwd &&
         a?.type==='hook_cancelled' && a.timedOut===true && a.toolUseID===id &&
         a.hookName==='PreToolUse:Bash' && a.hookEvent==='PreToolUse')
        return {duration:Number.isSafeInteger(a.durationMs)?a.durationMs:undefined}
    }
  }finally{closeSync(fd)}
}

export function gitTimeout(event,action,checkout,run){
  const timeout=cancelled(event)
  if(!timeout || !['build-feature','fix-bug'].includes(run.kind))return
  const p={...checkout,verifyBy:performance.now()+12000}
  const label='A Bash preflight timed out'+(timeout.duration?' after '+timeout.duration+' ms':'')+
    ' on git '+action.op+'. Do not replay the action. '
  const hold=label+'Pause publication. Recheck the index, reviewed files and HEAD, and verify any remote change before continuing.'
  if(!run.ci?.tree||run.phase!=='ready-to-publish'||event.tool_input.run_in_background)return hold
  try{
    if(['add','stage'].includes(action.op))checkStaging(p,run,run.ci.tree,true)
    else checkCommit(p,run,run.ci.tree,revision(p).head)
    return label+'Delivery rechecked the local tree and index against the reviewed snapshot. They match. Verify any missed permissions and remote result before continuing.'
  }catch{return hold}
}
