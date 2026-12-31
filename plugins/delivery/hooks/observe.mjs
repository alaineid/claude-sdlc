// Advisory only. Never change a tool response or retain logs or browser content.
import {readFileSync} from 'node:fs'
import {observeBaseline} from '../scripts/reporting.mjs'
import {testInvocation} from '../scripts/test-policy.mjs'
import {reviewing} from './invocation.mjs'
import {active,project} from '../scripts/store.mjs'
import {observeExport} from '../scripts/generated.mjs'
import {successful,observeRunner} from '../scripts/runner.mjs'

function observe(event){
  const {tool_name:name,session_id:session,tool_input:input,tool_response:response,cwd}=event
  if(!session || !cwd || !input)return
  const bash=name==='Bash' && typeof input.command==='string'
  const large=response!=null && Buffer.byteLength(JSON.stringify(response))>24000
  if(!large && (!bash || (!testInvocation(input.command) && !/\b(?:export|generate|build|pack|unpack|sync|enable-table|generatecode|codegen)(?:[._-]|\b)|xunit\.console/i.test(input.command))))return
  const p=project(cwd)
  const standalone=reviewing(event)
  const run=standalone?undefined:active(p).find(r=>r.session===session)
  if(!standalone && !run && !(large && event.agent_type?.startsWith('delivery:')))return
  const notices=[]
  if(run && bash){
    if(successful(event) || (event.hook_event_name==='PostToolUse' && response?.backgroundTaskId && !response.interrupted && !response.is_error && !response.isError))notices.push(observeExport(p,run,event))
    notices.push(observeRunner(p,run,event),observeBaseline(p,run,event))
  }
  if(large)notices.push('Large output. Keep the original evidence and exit status. Use bounded ranges, selected fields or one browser locator next. Record only references, totals, failures and unresolved decisions. Do not repeat the whole query.')
  return notices.filter(Boolean).join(' ')
}
try{
  const event=JSON.parse(readFileSync(0,'utf8'))
  const additionalContext=observe(event)
  if(additionalContext)console.log(JSON.stringify({hookSpecificOutput:{hookEventName:event.hook_event_name,additionalContext}}))
}catch{console.error('Delivery observation unavailable. Check export and runner evidence before continuing.')}
