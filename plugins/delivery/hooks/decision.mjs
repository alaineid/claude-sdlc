// AskUserQuestion may itself be answered by a hook. A matching native user
// decision is required before recording any exception. Never grant tools.
import {closeSync,constants,fstatSync,mkdirSync,openSync,readFileSync,readSync,unlinkSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {isDeepStrictEqual} from 'node:util'
import {hash,load,project,save,usage} from '../scripts/store.mjs'
import {nativeTranscript} from '../scripts/native-task.mjs'
import {readFacts} from '../scripts/pr-state.mjs'
import {decisionQuestion} from '../scripts/decision.mjs'
import {nodeCommand} from '../scripts/commands.mjs'
import {approveDeferral} from '../scripts/deferrals.mjs'
import {approveBootstrap} from '../scripts/bootstrap.mjs'
import {approvePush,pendingPush} from '../scripts/push-condition.mjs'
import {reviewing} from './invocation.mjs'

const dir=join(homedir(),'.claude','delivery-v1','intake')
const marker=session=>join(dir,'decision-'+hash(session))
const pending='No verified approval recorded. Keep the existing restriction.'
function* requests(p,run){
  const b=run.bootstrap
  if(b?.session===run.session && b.status==='pending')
    yield 'approve bootstrap '+run.id+' '+b.nonce
  for(const [key,entry] of Object.entries(run.deferrals??{}))
    if(entry.status==='pending')yield 'approve deferral '+run.id+' '+key+' '+entry.nonce
  if(run.pushConditions){
    const agents=usage(p,run.id)
    for(const key of Object.keys(run.pushConditions)){
      const {line}=pendingPush(run,agents,key)
      if(line)yield line
    }
  }
}

function context(cwd,id,session){
  if(reviewing({cwd,session_id:session}))throw Error()
  const p=project(cwd),run=load(p,id)
  if(run.session!==session || run.phase==='complete' || !['build-feature','fix-bug'].includes(run.kind))throw Error()
  return {p,run}
}
// The Desktop app leaves annotations out when the user added none. That equals an
// empty object. Notes, a preview or any other difference is not a plain Allow.
function allowed(result,request){
  return isDeepStrictEqual({annotations:{},...result},
    {...request,answers:{[request.questions[0].question]:'Allow'},annotations:{}})
}

function observe(event){
  const {hook_event_name:stage,session_id:session,prompt_id:prompt,tool_use_id:tool,transcript_path:file,
    tool_input:input,tool_response:response,cwd}=event
  if(!['PreToolUse','PostToolUse'].includes(stage) || event.tool_name!=='AskUserQuestion' ||
     !session || !prompt || !tool || !cwd || event.agent_id || event.agent_type || event.isMeta || event.is_meta)return
  const id=/ \[([a-f0-9]{10})\/[a-f0-9]{16}\]$/.exec(input?.questions?.[0]?.question)?.[1]
  if(!id || !nativeTranscript(session,file))return
  const {p,run}=context(cwd,id,session)
  const line=[...requests(p,run)].find(text=>isDeepStrictEqual(input.questions,decisionQuestion(run,text).questions))
  if(!line)return
  const path=marker(session),request=decisionQuestion(run,line)
  const reference={cwd,tool,prompt,file,stamp:hash(JSON.stringify([run.root,run.updated,line]))}
  if(stage==='PreToolUse'){
    try{unlinkSync(path)}catch(e){if(e.code!=='ENOENT')throw e}
    if(!isDeepStrictEqual(input,request))return
    mkdirSync(dir,{recursive:true,mode:0o700})
    writeFileSync(path,JSON.stringify(reference),{flag:'wx',mode:0o600})
    return
  }
  if(!isDeepStrictEqual(readFacts(path),reference))return
  unlinkSync(path)
  if(!allowed(input,request) || !allowed(response,request))return pending
  // Claude records the user decision only after PostToolUse returns.
  writeFileSync(path,JSON.stringify({...reference,selected:true}),{flag:'wx',mode:0o600})
  return 'Confirm the user choice before proceeding. Run this once and require success.\n'+
    nodeCommand('../hooks/decision.mjs','confirm',id,session)
}

// Check a bounded tail of the original native transcript. The user selection,
// source assistant request and exact single-use tool ID all have to agree.
function clicked(reference,session,request){
  const {file,tool,prompt,cwd}=reference
  if(!nativeTranscript(session,file))return false
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const stat=fstatSync(fd)
    if(!stat.isFile() || process.getuid && stat.uid!==process.getuid())return false
    const buffer=Buffer.alloc(Math.min(stat.size,512*1024))
    const n=readSync(fd,buffer,0,buffer.length,stat.size-buffer.length)
    let source
    for(const s of buffer.toString('utf8',0,n).split('\n').reverse()){
      if(!s.includes(tool))continue
      let row
      try{row=JSON.parse(s)}catch{continue}
      if(row.isSidechain || row.sessionId!==session || row.cwd!==cwd || !Array.isArray(row.message?.content))continue
      if(row.type==='user' && row.message.content.some(x=>x.type==='tool_result' && x.tool_use_id===tool && !x.is_error)){
        const d=row.permissionDecision
        if(row.promptId!==prompt || d?.decision!=='accept' || d.source!=='user_temporary' ||
          d.grantScope!=='once' || !allowed(row.toolUseResult,request))return false
        source=row.sourceToolAssistantUUID
      }
      if(source && row.type==='assistant' && row.uuid===source)
        return row.message.content.some(x=>x.type==='tool_use' && x.name==='AskUserQuestion' &&
          x.id===tool && isDeepStrictEqual(x.input,request))
    }
  }finally{closeSync(fd)}
}

function confirm(id,session){
  const {p,run}=context(process.cwd(),id,session)
  const path=marker(session),ref=readFacts(path)
  const line=[...requests(p,run)].find(text=>hash(JSON.stringify([p.root,run.updated,text]))===ref.stamp)
  if(!line || !ref.selected || !clicked(ref,session,decisionQuestion(run,line)))return
  unlinkSync(path)
  let message
  if(line.startsWith('approve bootstrap '))message=approveBootstrap(run,line)
  else if(line.startsWith('allow push for CI '))message=approvePush(run,usage(p,id),line)
  else{
    const key=approveDeferral(p,run,line)
    if(key)message=key+' deferral recorded. Keep this row DEFERRED in the PR and final report.'
  }
  if(!message || load(p,id).updated!==run.updated)return
  save(p,run)
  return message
}

if(process.argv[2]==='confirm'){
  let message
  try{message=confirm(process.argv[3],process.argv[4])}catch{}
  if(message)console.log(message)
  else{console.error(pending);process.exitCode=1}
}else try{
  const event=JSON.parse(readFileSync(0,'utf8'))
  const additionalContext=observe(event)
  if(additionalContext)console.log(JSON.stringify({hookSpecificOutput:{hookEventName:event.hook_event_name,additionalContext}}))
}catch{ /* Missing or ambiguous evidence cannot change a workflow decision. */ }
