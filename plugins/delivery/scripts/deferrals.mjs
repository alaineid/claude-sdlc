import {randomBytes} from 'node:crypto'
import {recheck} from './checks.mjs'
import {usage} from './store.mjs'

function refresh(p,run){
  if(run.verification)recheck(p,run,usage(p,run.id))
}

export function request(p,run,key,reason){
  if(!(run.workflowVersion>=5) || !/^R[1-9]\d*$/.test(key) || !run.criteria[Number(key.slice(1))-1])
    throw Error('Use an existing requirement ID on a current run')
  const v=run.verification
  if((v?.hold && v.holdFor!==key) || run.repairs?.some(task=>!task.evidence))
    throw Error('Resolve confirmed blockers first. A deferral cannot clear a repair.')
  run.deferrals??={}
  if(run.deferrals[key])throw Error('Withdraw the earlier deferral for this requirement first')
  if(Object.keys(run.deferrals).length+1>=run.criteria.length)throw Error('Cannot defer the entire request')
  const nonce=randomBytes(8).toString('hex')
  run.deferrals[key]={status:'pending',reason,nonce,heldGap:v?.hold}
  refresh(p,run)
  return 'approve deferral '+run.id+' '+key+' '+nonce
}

export function withdraw(p,run,key){
  if(!/^R[1-9]\d*$/.test(key) || !run.deferrals?.[key])throw Error('No such deferral')
  delete run.deferrals[key]
  refresh(p,run)
}

export function approve(p,run,event){
  if(event.hook_event_name!=='UserPromptSubmit'||event.session_id!==run.session||event.agent_id||event.agent_type)return
  return approveDeferral(p,run,event.prompt?.trim())
}

export function approveDeferral(p,run,prompt){
  const parts=/^approve deferral ([a-f0-9]{10}) (R[1-9]\d*) ([a-f0-9]{16})$/.exec(prompt)
  if(!parts || parts[1]!==run.id || run.phase==='complete')return
  const entry=run.deferrals?.[parts[2]]
  if(!entry || entry.status!=='pending' || parts[3]!==entry.nonce)return
  // Only the precise, sole scope gap named when this decision was requested
  // can be released. Unrelated or later findings still require a repair.
  const v=run.verification
  if(v?.holdFor===parts[2] && v.hold===entry.heldGap){
    delete v.hold
    delete v.holdFor
  }
  entry.status='approved'
  entry.approvedAt=new Date().toISOString()
  entry.session=run.session
  delete entry.nonce
  refresh(p,run)
  return parts[2]
}
