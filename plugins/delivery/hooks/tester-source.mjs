// Unrelated reads never inspect a project or leave a receipt.
import {readFileSync} from 'node:fs'

try{
  const event=JSON.parse(readFileSync(0,'utf8'))
  if(event.hook_event_name==='PostToolUse' && event.tool_name==='Read' && event.session_id &&
      event.agent_type==='delivery:tester' && event.agent_id && event.cwd &&
      event.tool_response?.file?.content?.startsWith('https://')){
    const {project,active}=await import('../scripts/store.mjs')
    const p=project(event.cwd)
    const run=active(p).find(r=>r.session===event.session_id && r.sourceReview===true)
    if(run){
      const {observeSource}=await import('../scripts/tester-source.mjs')
      observeSource(p,run,event)
    }
  }
}catch{ /* Missing evidence remains visible as a blocking sourceStatus gap. */ }
