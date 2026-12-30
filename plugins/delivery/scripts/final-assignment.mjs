// Only a content digest is stored. Never persist a second copy of commands,
// ticket text or local evidence. This records preparation, not test approval.
import {lstatSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {hash} from './store.mjs'

export function finalAssignment(run){
  return run.exactTester && run.coordinated && run.phase==='review' && run.verification?.final
}

function receipt(p,run,text,to){
  const {checkId,batch,attempts,passed}=run.verification
  const digest=hash(JSON.stringify([run.session,run.candidate?.token,checkId,batch,attempts,
    passed,run.work?.gates,run.testerSources,to,text]))
  return join(p.dir,run.id+'.tester-'+digest)
}

export function preparedTester(p,run,input){
  if(finalAssignment(run)){
    const path=receipt(p,run,input.prompt??input.message,input.to)
    try{writeFileSync(path,'',{flag:'wx',mode:0o600})}
    catch(error){if(error.code!=='EEXIST'||!lstatSync(path).isFile())throw error}
  }
  return input
}

export function testerProblem(p,run,text,to){
  if(!finalAssignment(run))return
  if(to && /^(?:stop|pause|wait|cancel|stand down|status|report status)(?: now)?[.!?]?$/i.test(text?.trim()))return
  if(!run.verification.hold && typeof text==='string'){
    try{
      const marker=lstatSync(receipt(p,run,text,to),{throwIfNoEntry:false})
      if(marker?.isFile() && marker.size===0)return
    }catch{ /* missing preparation must not authorize a changed instruction */ }
  }
  return 'Final tester assignment changed or stale. Use dispatch '+run.id+' tester with the current gates and any original evidence. Send the exact returned '+(to?'message':'prompt')+' unchanged. No extra probes or exceptions.'
}
