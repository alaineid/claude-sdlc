// Use the native Bash background task log. No redirect, command wrapper,
// copied stdout, permission override or alternate runner. A task receipt is
// evidence of a launch, never a verdict. The tester must still check the exit.
import {lstatSync,readFileSync,writeFileSync} from 'node:fs'
import {basename,isAbsolute,join} from 'node:path'
import {testInvocation} from './test-policy.mjs'
import {hash} from './store.mjs'

export function reservation(p,run,index){
  const {batch,attempts}=run.verification
  return join(p.dir,run.id+'.gate-'+hash(JSON.stringify([batch,index,attempts[index]])))
}
export function needsOutput(command){
  return testInvocation(command) || /(?:^|\s)(?:\S*\/)?xunit\.console\S*\.exe\b/i.test(command) ||
    /(?:^|\s)(?:npm|pnpm|yarn)\s+(?:--prefix(?:=|\s+)(?:'[^']+'|"[^"]+"|\S+)\s+)?(?:run\s+)?(?:check|bench|benchmark)(?:\s|$)/.test(command)
}

export function captured(run,i){
  return run.suiteCapture && run.verification?.final && run.work?.capture?.[i]
}
export function launchKey(event){
  if(!event?.tool_use_id || !event.agent_id)return
  return hash(JSON.stringify([event.session_id,event.agent_id,event.tool_use_id]))
}

function valid(id,path){
  return /^[a-z0-9_-]{1,128}$/i.test(id) && typeof path==='string' && isAbsolute(path) &&
    !/[\x00-\x1f]/.test(path) && basename(path)===id+'.output'
}
export function recordOutput(file,event){
  const key=launchKey(event),response=event.tool_response
  if(!key || !response || response.interrupted || response.is_error || response.isError ||
    !event.tool_input.run_in_background || !valid(response.backgroundTaskId,response.backgroundOutputPath) ||
    !lstatSync(file).isFile() || readFileSync(file,'utf8')!==key)return
  const item={taskId:response.backgroundTaskId,path:response.backgroundOutputPath}
  try{writeFileSync(file+'.output',JSON.stringify(item),{flag:'wx',mode:0o600})}
  catch(error){if(error.code!=='EEXIST')throw error}
}

export function outputFor(file){
  const plan={run_in_background:true}
  try{
    const receipt=file+'.output'
    if(!lstatSync(receipt).isFile())return plan
    const {taskId,path}=JSON.parse(readFileSync(receipt,'utf8'))
    if(valid(taskId,path))Object.assign(plan,{taskId,path})
  }catch{ /* A missing or malformed receipt cannot establish a launch. */ }
  return plan
}

export function hasOutput(file){
  const {path}=outputFor(file)
  if(!path)return false
  try{
    const stat=lstatSync(path)
    return stat.isFile() && stat.size>0
  }catch{return false}
}
