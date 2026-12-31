// Session-local observations only. A quiet tool stream cannot prove an agent is
// idle. Never stop a process or treat a stop event as approval or a verdict.
import {homedir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {lstatSync,mkdirSync,readFileSync,readdirSync,renameSync,utimesSync,writeFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {hash} from './store.mjs'
import {taskState,validTask} from './native-task.mjs'
const base=join(homedir(),'.claude','delivery-v1','workers')
const directory=session=>join(base,hash(session))
const stat=file=>lstatSync(file,{throwIfNoEntry:false})
const valid=id=>typeof id==='string'&&/^[\w-]{1,128}$/.test(id)
function save(file,obj){
  const tmp=file+'.'+randomUUID()
  writeFileSync(tmp,JSON.stringify(obj),{mode:0o600,flag:'wx'})
  renameSync(tmp,file)
}
function read(file){
  if(!stat(file)?.isFile())return
  return JSON.parse(readFileSync(file,'utf8'))
}
function jobs(dir,id){
  return readdirSync(dir).filter(name=>name.startsWith(hash(id)+'.task-')).map(name=>read(join(dir,name))).filter(Boolean)
}
export function observeWorker(e){
  try{
    const {agent_id:id,session_id:session,agent_type:type,hook_event_name:event}=e
    if(!valid(id)||!valid(session)||!/^delivery:[a-z-]+$/.test(type))return
    const dir=directory(session),file=join(dir,hash(id))
    if(event==='SubagentStart')mkdirSync(dir,{recursive:true,mode:0o700})
    if(!stat(dir)?.isDirectory())return
    if(event==='SubagentStart'){
      save(file,{id,role:type.slice(9),started:Date.now(),returned:false})
      return
    }
    const record=read(file)
    if(!record||record.role!==type.slice(9))return
    if(event==='SubagentStop')save(file,{...record,returned:true})
    else if(event==='PreToolUse'){
      // Some hosts resume the same agent without another start hook.
      if(record.returned)save(file,{...record,started:Date.now(),returned:false})
      else utimesSync(file,new Date(),new Date())
    }else if(event==='PostToolUse'&&e.tool_name==='Bash'){
      const {backgroundTaskId:taskId,backgroundOutputPath:path}=e.tool_response??{}
      if(validTask(taskId,path))save(file+'.task-'+hash(taskId),{taskId,path,started:record.started})
    }
  }catch{ /* Optional diagnostics never affect permissions. */ }
}
// A live tester has a start record before its first usage row.
export function worker(session,id){
  if(!valid(session)||!valid(id))return
  try{return read(join(directory(session),hash(id)))}catch{return}
}
export const workerRole=(session,id)=>worker(session,id)?.role
export function workers(session){
  const rows=[]
  if(!valid(session))return rows
  const dir=directory(session)
  try{
    if(!stat(dir)?.isDirectory())return rows
    for(const name of readdirSync(dir)){
      if(!/^[a-f0-9]{64}$/.test(name))continue
      const file=join(dir,name),data=read(file)
      if(!data)continue
      const {id,role,returned,started}=data
      const quietSeconds=Math.max(0,Math.floor((Date.now()-stat(file).mtimeMs)/1000))
      const tasks=[]
      for(const job of jobs(dir,id)){
        const {status,exit,mtime}=taskState(job)
        if(job.started!==started && status==='ended')continue
        const outputQuietSeconds=status==='running'?Math.max(0,Math.floor((Date.now()-mtime)/1000)):undefined
        tasks.push({taskId:job.taskId,status,exit,outputQuietSeconds})
      }
      const state=tasks.some(t=>t.status==='running')?'waiting-task':
        tasks.some(t=>t.status==='unknown')?'check-task':
        returned?'handed-back':tasks.length?'collect-results':quietSeconds>=120?'check-status':'working'
      rows.push({id,role,returned,state,quietSeconds,tasks})
    }
  }catch{ /* Missing information is never proof of completion. */ }
  return rows
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const [session,...args]=process.argv.slice(2)
  const wait=args.at(-1)==='--wait'
  if(wait)args.pop()
  const end=Date.now()+125000
  let rows
  do{
    rows=workers(session).filter(row=>!args.length||args.includes(row.id))
    if(!wait||!rows.length||rows.some(row=>!['working','waiting-task'].includes(row.state))||Date.now()>=end)break
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1250)
  }while(true)
  console.log(JSON.stringify({workers:rows}))
}
