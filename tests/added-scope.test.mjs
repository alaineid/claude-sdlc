import test from 'node:test'
import assert from 'node:assert/strict'
import {fixture} from './delivery-fixture.mjs'

for(const kind of ['build-feature','fix-bug'])test(kind+' lets one developer take a criterion added after the last repair and nothing else',t=>{
  const {run,call,hook,stop,write}=fixture(t,kind,{slash:true})
  const send=(role,task)=>{
    const input=run('dispatch',role,'standard',task)
    return {input,result:hook('route','Agent',input)}
  }
  const develop=task=>{
    const {input,result}=send('developer',task)
    assert.deepEqual(result,{},task)
    stop('developer',{model:'claude-'+input.model,effort:input.effort})
  }
  const architect=send('architect','Choose the guard')
  assert.deepEqual(architect.result,{})
  stop('architect',{model:'claude-'+architect.input.model,effort:architect.input.effort})
  run('implement','Add the guard')
  develop('Add the guard')
  write('guard.js','first')
  const {candidate}=run('verify','none')
  const plan=run('revise',candidate.token,'blocker','Review finding','guard.js|guard|refuse an empty name|check an empty name')
  develop('Refuse an empty name')
  write('guard.js','fixed')
  run('resolved','F1.1','an empty name is refused')

  // Without new scope a resolved round stays closed.
  assert.match(send('developer','Improve the guard').result.permissionDecisionReason,/No open repair/)

  run('add','The guard names the field')
  assert.match(call('verify','none').stderr,/delivery:developer/)
  const {input,result}=send('developer','Name the field in the refusal')
  assert.deepEqual(result,{})
  const altered=(from,to)=>hook('route','Agent',{...input,prompt:input.prompt.replace(from,to)}).permissionDecisionReason
  assert.match(altered('Name the field in the refusal',plan.repair.prompt),/without a repair line/)
  assert.match(altered(/^Delivery assignment .*$/m,'Delivery assignment '+'0'.repeat(20)),/assignment line/)
  stop('developer',{model:'claude-'+input.model,effort:input.effort})

  // The added scope is handled once, then the change can be frozen.
  assert.match(send('developer','Add one more thing').result.permissionDecisionReason,/No open repair/)
  assert.equal(run('verify','none').progress.round,2)
})
