import {readFileSync} from 'node:fs'
import {end} from '../scripts/timing.mjs'

let event
try{
  event=JSON.parse(readFileSync(0,'utf8'))
  if(event.hook_event_name==='Stop' && !event.stop_hook_active && event.session_id && event.cwd &&
    !event.agent_id && !event.agent_type && typeof event.last_assistant_message==='string' && event.last_assistant_message){
    const {handoffReminder}=await import('./handoff-reminder.mjs')
    const reason=handoffReminder(event)
    if(reason)console.log(JSON.stringify({decision:'block',reason}))
    else end(event)
  }else end(event)
}catch{try{if(event)end(event)}catch{}} // Unavailable checkpoints cannot hold a turn.
