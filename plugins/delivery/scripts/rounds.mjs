import {verifyGenerated} from './generated.mjs'
import {exportPairs} from './export-pairs.mjs'
import {targetMerge} from './tree.mjs'
import {approvedNote,reviewNote,checklistBefore,checklistFocus} from './doc-review.mjs'
import {reviewInputs,targetReview} from './delta-review.mjs'
export {rememberReview,checkReview} from './delta-review.mjs'
import {discoveryLimits} from './policy.mjs'
import {newCheck} from './checks.mjs'
import {frozenAt} from './early-tester.mjs'
import {hash,snapshot} from './store.mjs'

const stages=['discovery','implementation','review','revision','waiting-user','waiting-environment','publication','waiting-ci','complete']
export function stage(run,name,now=Date.now()) {
  // Returning from a wait restores timing only. The checkpoint still owns phase and approvals.
  if(name==='return')name=run.timeline?.findLast(e=>!e.stage.startsWith('waiting-'))?.stage??'discovery'
  if(!stages.includes(name))throw Error('Unknown stage')
  const at=new Date(now).toISOString()
  if(!run.timeline)run.timeline=[{stage:'discovery',at:run.started}]
  if(run.timeline.at(-1).stage!==name)run.timeline.push({stage:name,at})
}

// Advisory minutes per active stage, in discovery, implementation, review, revision order.
const minutes={simple:[3,5,4,3],standard:[5,10,7,5],complex:[10,20,12,10]}
function budget(run,events,end) {
  const name=events.at(-1).stage
  const limit=minutes[run.tier]?.[stages.indexOf(name)]
  if(!limit)return
  let active=0,start
  for(let i=events.length-1;i>=0;i--){
    const event=events[i]
    if(event.stage.startsWith('waiting-'))continue
    if(event.stage!==name)break
    start=event.at
    const stop=i+1<events.length?Date.parse(events[i+1].at):end
    active+=Math.max(0,stop-Date.parse(start))
  }
  return {stage:name,start,limitSeconds:limit*60,activeSeconds:Math.floor(active/1000),
    reassess:active>=limit*60000,
    ...(name==='discovery' && run.workflowVersion>=7?{discovery:discoveryLimits(run.tier)}:{})}
}

// Stage intervals are disjoint wall time. Concurrent agent durations are separate.
export function progress(run,now=Date.now()) {
  const events=run.timeline??[{stage:run.phase,at:run.started}]
  const current=events.at(-1)
  const end=run.phase==='complete'?Date.parse(run.completed??run.updated):now
  const ms={}
  for(const [i,event] of events.entries()) {
    const stop=i+1<events.length?Date.parse(events[i+1].at):end
    ms[event.stage]=(ms[event.stage]??0)+Math.max(0,stop-Date.parse(event.at))
  }
  const seconds=n=>Math.max(0,Math.round(n/1000))
  const limit=budget(run,events,end)
  const linked=Date.parse(run.pr?.linkedAt)
  const timing={}
  if(Number.isFinite(linked)){
    timing.checkpointToPrSeconds=seconds(linked-Date.parse(run.started))
    timing.toPrSeconds=timing.checkpointToPrSeconds // Legacy checkpoint-to-link alias.
    timing.publicationSeconds=seconds(linked-(Date.parse(run.ci?.local?.at)||end))
    timing.mergeWaitSeconds=run.mergedAt?seconds(Date.parse(run.mergedAt)-linked):null
    if(!run.mergedAt)timing.sinceLinkSeconds=seconds(now-linked)
  }
  return {...timing,...(limit?{budget:limit}:{}),stage:current.stage,round:run.round??0,elapsedSeconds:seconds(end-Date.parse(run.started)),
    stageSeconds:seconds(end-Date.parse(current.at)),
    totals:Object.fromEntries(Object.entries(ms).map(([name,value])=>[name,seconds(value)]))}
}

function differences(before,after) {
  const paths=new Set([...Object.keys(before),...Object.keys(after)])
  return [...paths].filter(file=>before[file]!==after[file]).sort()
}

// Conservative widening for common changes to build or runtime inputs.
// The coordinator still checks repository-specific inputs and ignored files.
const sharedInput=/(^|\/)(?:\.gitmodules|\.gitattributes|package\.json|[^/]*\.lock|(?:package|pnpm|packages)-lock\.(?:json|yaml)|bun\.lockb|npm-shrinkwrap\.json|[^/]*\.config\.[^/]+|tsconfig[^/]*\.json|[^/]*\.(?:csproj|fsproj|sln|props|targets)|global\.json|go\.(?:mod|sum)|requirements[^/]*\.txt|pyproject\.toml|Cargo\.toml|pom\.xml|build\.gradle(?:\.kts)?|Makefile|Dockerfile)$/i

// A prior summary is context only. Every candidate still needs independent
// review and all required checks. Only compare adjacent, explicitly reviewed rounds.
export function freeze(p,run,forceFull=false,fullMutations=false,reuseTests='') {
  const files=Object.create(null)
  const contents=new Map()
  const candidate=snapshot(p,files,contents)
  // Refuse an unsupported merge now, before anyone reviews or tests it.
  if(p.git && run.ci)targetMerge(p,run)
  verifyGenerated(p,run,files,candidate)
  files.exportPairs=exportPairs(contents,run.protectedPaths,run.exportPlan?.paths)
  const basis=hash(JSON.stringify([run.session,run.criteria,run.required,run.domains,candidate.head,candidate.branch]))
  const prior=run.previous
  const same=run.phase==='review' && p.git && run.candidate?.token===candidate.token && run.manifest?.basis===basis
  const held=run.verification?.hold
  const reused=run.verification?.reusedReviewers?.length
  if(same && !forceFull && !files.manual && !run.manifest.manual &&
     (!reused || (!fullMutations && run.manifest.reviewInputs===reviewInputs(run)))) {
    run.manifest.exportPairs=files.exportPairs
    stage(run,'review')
    if(fullMutations)run.verification.fullMutations=true
    return {...run.verification,alreadyFrozen:true}
  }
  const canCompare=!forceFull && p.git && prior?.basis===basis && prior.round===run.round &&
    prior.index===files.index && !files.manual && !prior.manual
  const changed=canCompare?differences(prior.paths,files.paths):null
  const mode=changed===null || changed.some(file=>sharedInput.test(file))?'full':changed.length?'focused':'unchanged'
  const round=(run.round??0)+1
  // A repeated freeze of the same content keeps the testers already at work on it.
  const since=run.phase==='review' && run.candidate?.token===candidate.token?frozenAt(run):Date.now()
  run.round=round
  run.candidate=candidate
  run.manifest={...files,basis,round,reviewInputs:reviewInputs(run)}
  run.verification={...(run.workflowVersion>=3?newCheck(run):{}),mode,round,frozenAt:since,fullSuiteOwner:'tester',changedPaths:changed,fullMutations,
    handoff:run.work?.handoff,gateCount:run.work?.gates.length,
    previous:mode!=='full'?{token:prior.token,summary:prior.summary}:undefined,
    checks:'Focus on affected cases during review. Defer registered suites and expensive checks until final. Require independent evidence on this candidate.'}
  // Reuse context, never approval, on a small localized repair. Include all
  // changed paths separately so generated artifacts and related edits remain visible.
  if(mode==='focused' && !fullMutations && changed.length<=3 && prior.reviewInputs===run.manifest.reviewInputs){
    const fixes=(run.repairHistory??[]).filter(r=>r.id?.startsWith('F'+prior.round+'.'))
    if(fixes.length && fixes.length<=6 && fixes.every(r=>r.evidence && changed.includes(r.path))){
      run.verification.focus=fixes.map(({id,path,anchor,check,evidence})=>({id,path,anchor,check,evidence}))
      run.verification.checks='Review every changed path and affected caller. Check all listed findings together, including retries, reversed order and failure paths. Collect one consolidated verdict from each required role. Keep all final checks.'
    }
  }
  if(run.verification.focus)checklistFocus(run,prior)
  if(reuseTests)targetReview(p,run,reuseTests,!forceFull && !fullMutations && !same && !held)
  else if(canCompare && !fullMutations && !held)reviewNote(p,run,prior)
  delete run.previous
  run.phase='review'
  stage(run,'review')
  return run.verification
}

export function revise(run,summary,approved,reason) {
  if(!run.manifest)throw Error('Freeze this candidate with the current plugin first')
  const note=approvedNote(run,approved,reason,reviewInputs(run))
  run.previous={...run.manifest,checklist:checklistBefore(run),token:run.candidate.token,summary,...(note?{approvedNote:note}:{})}
  run.notes.push(summary)
  invalidate(run)
  stage(run,'revision')
}

export function invalidate(run) {
  delete run.candidate
  delete run.manifest
  delete run.verification
  run.phase='working'
}
