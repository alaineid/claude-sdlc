// The record and row shapes of a Claude Desktop session started by another session,
// with synthetic IDs, folders and text. No real session data.
import {randomUUID} from 'node:crypto'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {execFile,execFileSync} from 'node:child_process'
import {promisify} from 'node:util'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const hooks=fileURLToPath(new URL('../plugins/delivery/hooks/',import.meta.url))
export const localId=()=>'local_'+randomUUID()
const reminder='<system-reminder>\nYou are operating in a git worktree.\nWorktree path: /work/example\nWorktree name: example\n</system-reminder>\n\n'

// What Desktop 20.x sent for a prompt that already began with its own Task heading.
export const launchPrompt=(kind,args)=>reminder+'Task (from the session that started this one):\n'+
  'Background (from the session that started this one):\nPR 12 added the toolbar. This is the follow-up PR.\n\n'+
  'Not checked yet, so do not claim it: printing on paper.\n\n'+
  'Task:\nTask:\n/delivery:'+kind+' '+args+'\n\nStart from the current main branch.\n\n'+
  '**Limits**\n- Do not merge or start a release.\n\nShared notes folder for this group of sessions: /work/notes'

export function desktop(t,{profile='Claude',config='.claude'}={}){
  const home=mkdtempSync(join(tmpdir(),'delivery-desktop-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const support=process.platform==='darwin'?join(home,'Library/Application Support'):
    process.platform==='win32'?join(home,'AppData/Roaming'):join(home,'.config')
  const data=join(support,profile),account=randomUUID(),organization=randomUUID()
  const store=join(data,'claude-code-sessions',account,organization)
  const projects=join(home,config,'projects','example')
  for(const dir of [store,projects])mkdirSync(dir,{recursive:true})
  const save=(id,fields,dir=store)=>{
    mkdirSync(dir,{recursive:true})
    writeFileSync(join(dir,id+'.json'),JSON.stringify({recordKind:'ccd',sessionId:id,cwd:home,...fields}))
  }
  const start=(parent=localId())=>{
    const host=localId(),session=randomUUID(),path=join(projects,session+'.jsonl')
    save(parent,{cliSessionId:randomUUID()})
    save(host,{cliSessionId:session,spawnedFrom:{sessionId:parent,taskId:'task_example',title:'Example',sideSession:true,name:'example'},
      startChain:{firstSessionId:parent,depth:1}})
    const env={PATH:process.env.PATH,HOME:home,CLAUDE_CONFIG_DIR:join(home,config),CLAUDE_CODE_ENTRYPOINT:'claude-desktop',
      CLAUDE_CODE_HOST_SESSION_ID:host,CLAUDE_CODE_ACCOUNT_UUID:account,CLAUDE_CODE_ORGANIZATION_UUID:organization}
    const base={sessionId:session,cwd:home,isSidechain:false,entrypoint:'claude-desktop',userType:'external'}
    const now=(ms=0)=>new Date(Date.now()+ms).toISOString()
    // As in the affected session: neither derived-from nor bridge-session exists.
    const opening=[{type:'queue-operation',operation:'enqueue',sessionId:session,timestamp:now(),content:'launch'},
      {type:'queue-operation',operation:'dequeue',sessionId:session,timestamp:now()},
      {...base,type:'user',uuid:randomUUID(),timestamp:now(),promptSource:'sdk',turnOrigin:'host_synthetic',hostSaysNotTyped:true,
        message:{role:'user',content:'launch'}}]
    const origin=(body,from)=>({kind:'peer',from,name:'Coordinator',body,hostInjected:true})
    const wrap=(body,from)=>'<cross-session-message from="'+from+'" from-name="Coordinator">\n'+body+'\n</cross-session-message>'
    const peer=(body,{from=parent,age=0}={})=>[
      {type:'queue-operation',operation:'enqueue',sessionId:session,timestamp:now(-age),content:wrap(body,from)},
      {type:'queue-operation',operation:'dequeue',sessionId:session,timestamp:now(-age)},
      {...base,type:'user',uuid:randomUUID(),timestamp:now(-age),isMeta:true,origin:origin(body,from),promptSource:'system',turnOrigin:'peer',
        message:{role:'user',content:'Another Claude session sent a message:\n'+wrap(body,from)+'\n\nHost reminder.'}}]
    // Delivered while Claude was working: sent earlier, taken off the queue now.
    const queued=(body,{from=parent,sent=0}={})=>[
      {type:'queue-operation',operation:'enqueue',sessionId:session,timestamp:now(-sent),content:wrap(body,from)},
      {...base,type:'user',uuid:randomUUID(),timestamp:now(),message:{role:'user',content:[{type:'tool_result',content:'done'}]}},
      {type:'queue-operation',operation:'remove',sessionId:session,timestamp:now(),content:wrap(body,from)},
      {...base,type:'attachment',uuid:randomUUID(),timestamp:now(-sent),attachment:{type:'queued_command',commandMode:'prompt',isMeta:true,
        prompt:wrap(body,from),source_uuid:randomUUID(),delivery_id:randomUUID(),origin:origin(body,from),timestamp:now(-sent)}}]
    const write=(...rows)=>writeFileSync(path,[...opening,...rows.flat()].map(r=>JSON.stringify(r)).join('\n')+'\n')
    write()
    const event={session_id:session,transcript_path:path,cwd:home}
    const parse=out=>out?JSON.parse(out).hookSpecificOutput:undefined
    const options=extra=>({cwd:home,encoding:'utf8',env:{...env,...extra}})
    const submit=prompt=>parse(execFileSync(process.execPath,[hooks+'approval.mjs'],
      {...options(),input:JSON.stringify({...event,hook_event_name:'UserPromptSubmit',prompt})}))
    const input=(kind,args,edits)=>JSON.stringify({...event,hook_event_name:'PreToolUse',tool_name:'Skill',tool_use_id:randomUUID(),
      tool_input:{skill:'delivery:'+kind,args},...edits})
    const skill=(kind,args,edits,extra)=>parse(execFileSync(process.execPath,[hooks+'invocation.mjs'],{...options(extra),input:input(kind,args,edits)}))
    const skillAsync=async(kind,args)=>{
      const call=promisify(execFile)(process.execPath,[hooks+'invocation.mjs'],options())
      call.child.stdin.end(input(kind,args))
      return parse((await call).stdout)
    }
    return {parent,host,session,env,path,base,peer,queued,write,submit,skill,skillAsync}
  }
  return {home,support,data,account,organization,store,save,start}
}
