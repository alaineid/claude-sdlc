// Record native task references for diagnostics. Only testers can submit gate receipts.
import {readFileSync} from 'node:fs'
try{
  const event=JSON.parse(readFileSync(0,'utf8'))
  if(event.agent_type?.startsWith('delivery:')&&event.tool_response?.backgroundTaskId){
    const {observeWorker}=await import('../scripts/workers.mjs')
    observeWorker(event)
  }
  if(['PostToolUse','PostToolUseFailure'].includes(event.hook_event_name) && event.tool_name==='Bash' &&
    event.agent_type==='delivery:tester' && event.tool_input?.run_in_background===true &&
    event.session_id && event.cwd){
    const {active,project}=await import('../scripts/store.mjs')
    const {gateId,reservation}=await import('../scripts/checks.mjs')
    const {captured,recordOutput,launchKey,outputFor}=await import('../scripts/gate-output.mjs')
    const p=project(event.cwd)
    const run=active(p).find(r=>r.session===event.session_id && r.phase==='review')
    const i=run?.work?.gates.indexOf(gateId(event.tool_input.command,p.root,event.cwd))
    if(i>=0 && captured(run,i)){
      const file=reservation(p,run,i),key=launchKey(event)
      if(key && readFileSync(file,'utf8')===key){
        const {settle}=await import('../scripts/schedule.mjs')
        if(event.hook_event_name==='PostToolUseFailure')settle(run,key)
        else {
          recordOutput(file,event)
          settle(run,key,outputFor(file))
        }
      }
    }
  }
}catch{ /* Missing receipts stay visible to the coordinator. */ }
