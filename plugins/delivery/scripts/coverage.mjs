// A plan for the frozen candidate, never test evidence or an approval.
import {liveKeys} from './acceptance.mjs'
import {hash} from './store.mjs'
import {boundaryCheck} from './policy.mjs'
const fingerprint=run=>hash(JSON.stringify([run.candidate?.token,run.criteria,run.work?.gates,run.deferrals,run.acceptance,run.dependencies]))
export function coverage(run){
  const v=run.verification
  if(!v || run.phase!=='review' || !run.coordinated || !run.work?.capture?.some(Boolean))return
  const rows=v.coverage?.fingerprint===fingerprint(run)?v.coverage.rows:{}
  const missing=run.criteria.map((_,i)=>'R'+(i+1)).filter(key=>!rows[key] && run.deferrals?.[key]?.status!=='approved')
  return {rows,missing,action:missing.length?
    'Before final use coverage <id> <token> with one quoted R#|test|file and case, R#|gate|G# scenario, R#|ci|build and case or R#|live|scenario per row. Resolve missing cases before running broad suites. '+boundaryCheck:
    'Coverage mapped. Independent results still required.'}
}
export function mapCoverage(run,values){
  if(!coverage(run) || run.verification.final || run.verification.hold || !values.length)
    throw Error('Plan coverage on a frozen delegated candidate before final.')
  const rows={}
  for(const value of values){
    const [key,type,ref,...extra]=value.split('|')
    if(!/^R[1-9]\d*$/.test(key) || !run.criteria[Number(key.slice(1))-1] || rows[key] || extra.length ||
      !['test','gate','ci','live'].includes(type) || !ref || ref.trim().length<8 ||
      /^(?:tbd|missing|none|pending|pass|unknown|not covered|skip)\b/i.test(ref.trim()))
      throw Error('Map each R number once to a specific test, gate, CI or live scenario. Resolve coverage gaps before final.')
    if(type==='gate'){
      const gate=/^G([1-9]\d*)\s+\S/.exec(ref)
      if(!gate || !run.work.gates[Number(gate[1])-1])throw Error('Unknown gate in coverage for '+key)
    }
    if(type==='ci' && !run.ci?.suites?.length)throw Error('No CI suite configured for '+key)
    if(type==='live' && !liveKeys(run).includes(key))throw Error('Declare the live acceptance requirement for '+key+' first.')
    rows[key]={type,ref}
  }
  run.verification.coverage={fingerprint:fingerprint(run),rows}
  requireCoverage(run)
}
export function requireCoverage(run){
  if(run.verification?.final)return
  const missing=coverage(run)?.missing
  if(missing?.length)throw Error('Map coverage before final for '+missing.join(', ')+'. Use coverage <id> <token> with one quoted R#|test|file and case or R#|gate|G# scenario per row. Fix missing cases now.')
}
