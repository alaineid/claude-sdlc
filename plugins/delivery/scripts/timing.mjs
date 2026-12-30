// Coordinator command timing is independent of run checkpoints and approvals.
// Persist only the command and timestamps, outside the project.
import {lstatSync,mkdirSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {hash} from './store.mjs'

const dir=join(homedir(),'.claude','delivery-v1','timing')
const path=session=>join(dir,hash(session)+'.json')
const commands=['build-feature','fix-bug','review-pr']
function read(session){
  const file=path(session)
  const stat=lstatSync(file,{throwIfNoEntry:false})
  if(!stat?.isFile() || stat.size>512)return
  const {command,start,stop}=JSON.parse(readFileSync(file,'utf8'))
  if(commands.includes(command) && Number.isSafeInteger(start) && start>0 &&
     (stop===undefined || Number.isSafeInteger(stop) && stop>=start))return {command,start,stop}
}
function write(session,data){
  mkdirSync(dir,{recursive:true,mode:0o700})
  const file=path(session),tmp=file+'.'+process.pid
  writeFileSync(tmp,JSON.stringify(data),{flag:'wx',mode:0o600})
  renameSync(tmp,file)
}
export function begin(event,command,start=Date.now()){
  if(event.hook_event_name!=='UserPromptSubmit' || !event.session_id || event.agent_id || event.agent_type)return
  try{
    if(commands.includes(command))write(event.session_id,{command,start})
    else unlinkSync(path(event.session_id))
  }catch{} // Optional telemetry must never block intake or grant an exception.
}
// Claude may stop while waiting for a worker and then deliver its handback
// through UserPromptSubmit. Resume the same clock without changing its origin.
export function continued(event){
  if(event.hook_event_name!=='UserPromptSubmit' || !event.session_id || event.agent_id || event.agent_type)return
  try{
    const prior=read(event.session_id)
    if(prior?.stop)write(event.session_id,{command:prior.command,start:prior.start})
  }catch{}
}
export function end(event,now=Date.now()){
  if(event.hook_event_name!=='Stop'||!event.session_id||event.agent_id||event.agent_type)return
  const prior=read(event.session_id)
  if(prior && !prior.stop && prior.start<=now)write(event.session_id,{...prior,stop:now})
}
export function timing(session,now=Date.now()){
  try{
    const data=read(session)
    if(data && data.start<=now){
      const {command,start,stop}=data
      const seconds=Math.round(((stop??now)-start)/10)/100
      return {command,submittedAt:new Date(start).toISOString(),...(stop?
        {status:'stopped',invocationToStopSeconds:seconds}:{status:'active',invocationToReportSeconds:seconds})}
    }
  }catch{}
  return {status:'unavailable'}
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(timing(process.argv[2])))
