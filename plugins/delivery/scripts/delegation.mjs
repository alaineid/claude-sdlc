import {hash,usage} from './store.mjs'

// Slash commands and explicit coordinator runs use the same contract.
// A scope revision requires new implementation. Reopen architecture only
// for new design work, avoiding a duplicate decision for an agreed change.
export function delegate(run,design=false){
  const architect=design || (run.kind==='build-feature' && run.tier!=='simple') ||
    run.tier==='complex' || /(?:^|,)(security|api|data|concurrency)(?:,|$)/.test(run.domains)
  run.delegation={architect,design:run.criteria.length,developer:true}
}
export function assignment(run,role){
  if(!run.delegation || !['architect','developer'].includes(role))return
  const n=role==='architect'?run.delegation.design:run.criteria.length
  return hash(JSON.stringify([run.id,role,run.criteria.slice(0,n)]))
}
export function discoveryScope(run){
  const stage=run.timeline?.at(-1)
  if(stage?.stage==='discovery')return hash(JSON.stringify([run.session,run.criteria,stage.at,run.delegation?.design]))
}
export function assignmentLine(run,role){
  const id=assignment(run,role)
  if(id)return 'Delivery assignment '+id.slice(0,20)
}
export function missingWorker(p,run,verify=false){
  if(!run.delegation)return
  const rows=usage(p,run.id)
  for(const role of verify?['architect','developer']:['architect']){
    if(!run.delegation[role])continue
    const id=assignment(run,role)
    if(!rows.some(row=>row.role===role && row.assignment===id))
      return 'Wait for delivery:'+role+' to complete this scope. '+(role==='architect'?
        'Delegate one material design decision before implementation.':
        'Delegate the approved change and inspect its diff and focused result before verify.')
  }
}
