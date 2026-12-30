// Test evidence has distinct scopes. Neither an observed baseline failure
// nor an environment follow-up changes any gate, approval or live verdict.
import {lstatSync,readdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {hash} from './store.mjs'
import {testInvocation} from './test-policy.mjs'
import {liveKeys} from './acceptance.mjs'
import {followup} from './followup.mjs'

const prefix=run=>run.id+'.baseline-'
export function observeBaseline(p,run,event){
  const {command,description}=event.tool_input
  if(run.verification || (run.work && !/^Baseline: /.test(description??'')) || !testInvocation(command))return
  const r=event.tool_response??{}
  const output=typeof r==='string'?r:[r.stdout,r.stderr].filter(Boolean).join('\n')
  const failures=/(?:^|\n)\s*(?:[✖×]|not ok \d+|FAIL(?:ED)?\b|# fail [1-9])|(?:\bFailed:\s*|\bFailures:\s*)[1-9]|\b[1-9]\d* failed\b/im
  const failed=event.hook_event_name==='PostToolUseFailure' || r.is_error || r.isError || r.error ||
    Number(r.exitCode??r.exit_code??0)!==0 || failures.test(output)
  if(!failed)return
  const id=hash(JSON.stringify([event.cwd,command])).slice(0,16)
  try{writeFileSync(join(p.dir,prefix(run)+id),'',{flag:'wx',mode:0o600})}
  catch(error){if(error.code!=='EEXIST')throw error}
  return 'Baseline failure or failed launch '+id+'. Inspect the original exit and log. Record the suite, cause and scope with baseline '+run.id+' '+id+' and a sanitized summary. Keep narrower passes separate.'
}

function observed(p,run){
  return readdirSync(p.dir).filter(name=>name.startsWith(prefix(run)) &&
    /^[a-f0-9]{16}$/.test(name.slice(prefix(run).length)) && lstatSync(join(p.dir,name)).isFile())
    .map(name=>name.slice(prefix(run).length)).sort()
}
export function annotate(p,run,id,summary){
  if(id==='manual')id='manual-'+hash(summary).slice(0,16)
  else if(!observed(p,run).includes(id))throw Error('Use an observed baseline ID or manual for an external failure.')
  run.baselineNotes??={}
  run.baselineNotes[id]=summary
}
export function results(p,run,tester){
  const ids=new Set([...observed(p,run),...Object.keys(run.baselineNotes??{})])
  const baselineFailures=[...ids].map(id=>({id,summary:run.baselineNotes?.[id]??'Unclassified failure or launch error. Inspect the baseline log.'}))
  const localPassed=[...new Set([...(tester?.retained??[]),...(tester?.gates??[]).filter(g=>g.status==='PASS').map(g=>g.id)])]
  const head=run.pr?.head
  const builds=head && run.ci?.results?.head===head?run.ci.results.builds:[]
  const suites=run.ci?.suites??[]
  const byName=new Map(builds.map(b=>[b.name,b]))
  const required=suites.map(name=>byName.get(name)??{name,status:'PENDING'})
  const status=run.scope==='local' || run.ci?.deploymentOnly && run.ci.results?.noRequiredBuilds && run.ci.results.head===head?'NOT_APPLICABLE':
    !required.length?'UNVERIFIED':required.some(b=>b.status==='FAIL')?'FAIL':
    required.some(b=>b.status==='BLOCKED')?'BLOCKED':required.every(b=>b.status==='PASS')?'PASS':'PENDING'
  const observedLive=run.liveEvidence??tester?.live??{}
  const pending=liveKeys(run).filter(key=>!observedLive[key])
  return {localPassed,baselineFailures,ci:{status,head,required},live:{observed:observedLive,pending},
    downstream:run.dependencies??[],postMerge:followup(run)}
}
