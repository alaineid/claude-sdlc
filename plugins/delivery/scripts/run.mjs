import {ticketHold} from './ticket-hold.mjs'
import {ticketRecovery} from './ticket-recovery.mjs'
import {help,livePlan,reconcileCommand,ciAdvice} from './commands.mjs'
import {coverage,requireCoverage,mapCoverage} from './coverage.mjs'
import {overlaps} from './overlap.mjs'
import {results,annotate} from './reporting.mjs'
import {delegate,missingWorker} from './delegation.mjs'
import {implementing,pendingFollowup,clearFollowup} from '../hooks/invocation.mjs'
import {dispatch} from './dispatch.mjs'
import {planExport,detectProtected,protect,keepCheckedCommit} from './generated.mjs'
import {brief,reviewEvidence,operational,operationalPlan,reconcileGap,requireOperations} from './review-context.mjs'
import {initialBase,preview,confirm} from './bootstrap.mjs'
import {configure,detectTests,testInvocation} from './test-policy.mjs'
import {prHandoff,inPublication,linkCI,prepareDeployment,prepublish,preserveFinal,recordCI,reopen,verifiedHead} from './ci.mjs'
import {randomBytes} from 'node:crypto'
import {applyTicketTargets} from '../hooks/source.mjs'
import {liveKeys,missingSources,pendingReceipts,recordAcceptance,recordReceipt,requireLive,requireReceipts,requireSources} from './acceptance.mjs'
import {holdPush,requirePushPass} from './push-condition.mjs'
import {handoff} from './handoff.mjs'
import {active,load,project,revision,save,snapshot,hash,usage,hold} from './store.mjs'
import {prPreparation,renderPublication,requireLength,postCIText} from './pr-assistant.mjs'
import {prepareFile} from './pr-file.mjs'
import {readFacts,refresh,completion} from './pr-state.mjs'
import {prRemote} from './pr-remote.mjs'
import {sessionTitle} from './session-title.mjs'
import {timing} from './timing.mjs'
import {classify,plan,complexityAdvice,followupAdvice} from './policy.mjs'
import {planRepairs,resolveRepairs,extendRepair,repairProgress,repairStep,currentRepair,updateRepair,checkRepairEvidence} from './repairs.mjs'
import {recordSource} from './tester-source.mjs'
import {continuing,testersAtWork} from './early-tester.mjs'
import {moveStray,staleCandidate} from './stray.mjs'
import {checkReview,freeze,invalidate,progress,revise,stage} from './rounds.mjs'
import {decisionQuestion} from './decision.mjs'
import {request,withdraw} from './deferrals.mjs'
import {missingInputs,requires} from './gate-inputs.mjs'
import {workers} from './workers.mjs'
import {developerExclusions,testerPlan,gateId,registerGate,pendingStates,newCheck,retry,checks,recheck,retainPassed,restartGates,requireTester,validateFinal,rebind} from './checks.mjs'
import {monitorStatus,monitorAdvice,linkOptions} from './monitor.mjs'
import {currentEvidence,followup,pending,planCheck,reconcile,recordResult,sessionOption} from './followup.mjs'
import {declareTickets,track,ready,link,sync} from './lifecycle.mjs'

function requireValue(ok,message) {if (!ok) throw Error(message)}
function text(value,max=500) {
  requireValue(typeof value==='string' && value.trim() && value.length<=max && !/[\x00-\x1f]/.test(value),'Use a nonempty single-line summary of at most '+max+' characters')
  return value.trim()
}
function syncDescription(p,run,facts){
  const postCI=run.ci?.results?()=>postCIText(p,run,results(p,run,checks(p,run,usage(p,run.id)))):undefined
  const result=refresh(run,facts,postCI)
  if(result.status==='update')Object.assign(result,prepareFile(p,run,result.body))
  else delete run.publicationText.payload
  if(result.status==='verified' && ['ci-verified','deployment-pending'].includes(run.phase) && !run.mergedAt && followup(run)?.checks.some(c=>c.status==='PENDING'))
    result.next='verify-merge-then-deployment'
  return result
}

// Prepare the next Agent inputs in the same call that records a step. The
// step is validated and saved first. A failed preparation never undoes it.
const following={revise:'developers',reopen:'developers',extend:'developers',resolved:'developers',retarget:'developers',verify:'reviewers',final:'tester'}
const followTask={developers:'Make the listed repair, run its focused check and return the diff summary and result.',
  reviewers:'Review the frozen candidate against every requirement and changed path.',
  tester:'Run the pending registered commands on the approved candidate and sign off each requirement.'}
function takeNext(op,rest){
  const marker=rest.findIndex(value=>/^--next=/.test(value))
  if(marker<0 || !Object.hasOwn(following,op))return
  const risk=rest[marker].slice(7),options=rest.splice(marker).slice(1)
  requireValue(/^(?:low|standard|high|escalated)$/.test(risk),'Use --next=low, standard, high or escalated after the other arguments.')
  const task=options.filter(value=>value.startsWith('--task=')).map(value=>value.slice(7))
  requireValue(task.length<=1 && options.every(value=>/^--(?:task|evidence|gate|to)=./.test(value) || value==='--with-tester'),
    'After --next use only --task, --evidence, --gate, --to or --with-tester.')
  return {risk,task:task[0]??followTask[following[op]],options:options.filter(value=>!value.startsWith('--task='))}
}
function prepareNext(p,run,op,plan,next,gates){
  if(!plan)return
  const role=following[op]
  if(role==='developers'?!/^dispatch-(?:one|ready)-repairs?$/.test(next??''):run.phase!=='review' || run.verification?.hold)return
  // Approval never starts a second tester beside one that is still working.
  const early=op==='final' && !plan.options.some(value=>value.startsWith('--to='))?continuing(p,run):{}
  if(early.problem)return {problem:early.problem+' The final step is saved.'}
  if(early.id)plan.options.push('--to='+early.id)
  try{
    return dispatch(p,run,role,plan.risk,plan.task,...plan.options,...gates.map(command=>'--gate='+command))
  }catch(error){return {problem:error.message+' The '+op+' step is saved. Prepare this dispatch separately.'}}
}

function main([op,...args]) {
  if(['--help','-h','help'].includes(op))return help(args[0])
  if(args.length===1&&args[0]==='--help')return help(op)
  const p=project(process.cwd())
  if(op==='start'||op==='resume') {
    const [kind,session,arg,scope,domains,...inputs]=args
    requireValue(['build-feature','fix-bug'].includes(kind) && /^[a-zA-Z0-9_-]{8,128}$/.test(session),'Need workflow and session id')
    const runs=active(p)
    if(op==='resume') {
      requireValue(!pendingFollowup({session_id:session},p),'Use start for a new follow-up, never resume a prior run.')
      if(arg)hold(p,arg)
      const choices=active(p).filter(r=>r.kind===kind && (!arg||r.id===arg))
      if(choices.length!==1) return {resume:false,reason:choices.length?'Choose run id':'No matching incomplete run',
        choices:choices.map(({id,goal,updated})=>({id,goal,updated}))}
      const run=choices[0]
      requireValue(!runs.some(r=>r.session===session&&r.id!==run.id),'Another run is active in this session')
      const now=revision(p)
      requireValue(now.branch===run.baseline.branch,'Branch changed. Return to the original branch before resuming.')
      const preserved=inPublication(run) || preserveFinal(p,run)
      if(preserved && run.suiteCapture && run.verification?.final)
        retainPassed(p,run,usage(p,run.id))
      run.session=session
      // Developers launched before now may be gone. Their finished edits still count.
      if(run.repairs)run.repairEpoch=randomBytes(6).toString('hex')
      applyTicketTargets(run)
      if(run.workflowVersion>=5)run.workflowVersion=Math.max(7,run.workflowVersion)
      if(preserved){
        // A verified local final on identical files can be reclassified for
        // PR testing without destroying the verdict or duplicating executions.
        run.testPolicy??=detectTests(p.root)
      }else if(run.workflowVersion>=5 && run.verification?.hold){
        // Preserve the held snapshot and token, including scope decisions.
        stage(run,'review')
      }else{
        invalidate(run)
        delete run.previous
        if(!run.delegation && !(run.workflowVersion>=5 && run.repairs))delete run.work
        run.phase='resumed'
        stage(run,'discovery')
      }
      save(p,run)
      const agents=usage(p,run.id)
      return {resume:true,initialBase:initialBase(p,run),sessionTitle:sessionTitle(run.goal,run.ticketScope?.[0]),...handoff(p,run,agents),current:now,reviewRequired:!preserved,preserved}
    }
    requireValue(!runs.some(r=>r.session===session),'An unfinished run in this session exists. Resume it or use a new session.')
    const follow=pendingFollowup({session_id:session},p)
    const delegated=['--delegate','--design'].includes(inputs[0])?inputs.shift():undefined
    const tickets=[]
    while(inputs[0]?.startsWith('--ticket='))tickets.push(inputs.shift().slice(9))
    const untracked=inputs[0]==='--untracked'
    if(untracked)inputs.shift()
    requireValue(!inputs[0]?.startsWith('--ticket'),'Use --ticket=<canonical-URL> before the goal')
    const [goal,...criteria]=inputs
    requireValue(['local','pr','default'].includes(scope)&&criteria.length,'Need scope, goal and criteria')
    const run={id:randomBytes(5).toString('hex'),kind,session,root:p.root,scope,workflowVersion:7,publicationFlow:true,sourceReview:true,suiteCapture:true,testPolicy:detectTests(p.root),...plan(arg,domains),
      goal:text(goal),criteria:criteria.map(value=>text(value)),baseline:revision(p),phase:'started',notes:[],started:new Date().toISOString()}
    classify(run,[run.goal,...run.criteria],delegated==='--design')
    if(follow || delegated || implementing({session_id:session,cwd:process.cwd()}))delegate(run,delegated==='--design')
    if(run.delegation){run.coordinated=true;run.exactTester=true}
    declareTickets(run,tickets,untracked)
    const paths=detectProtected(p.root)
    if(paths.length)run.protectedPaths=paths
    applyTicketTargets(run)
    stage(run,'discovery',Date.parse(run.started))
    save(p,run)
    if(follow)clearFollowup(session)
    const routingAdvice=run.required.includes('security-reviewer') && run.required.includes('compatibility-reviewer')?
      'Use Risk: high for architecture, diagnosis or implementation that decides public API trust, identity or retry semantics. Route bounded support tasks separately using routes.json.':undefined
    return {...run,initialBase:initialBase(p,run),sessionTitle:sessionTitle(run.goal,run.ticketScope?.[0]),progress:progress(run),routingAdvice,
      complexityAdvice:run.tier==='simple'?complexityAdvice([run.goal,...run.criteria]):undefined,
      beforeImplement:'Finish any required, permitted baseline checks before implement. Registered gates belong to the independent tester after final.'}
  }
  const [id,arg,...rest]=args
  if(!['report','dispatch'].includes(op))hold(p,id)
  const run=load(p,id)
  const upcoming=takeNext(op,rest)
  if(op==='ticket-recovery'){
    requireValue(rest.length===1 && /^--session=[\w-]{8,128}$/.test(rest[0]),help(op).usage)
    return ticketRecovery(p,run,arg,rest[0].slice(10))
  }
  if(['acceptance','implement','verify','finish','prepublish'].includes(op))applyTicketTargets(run)
  if(op==='pr-text'||op==='pr-agent'){
    requireValue(!run.pr,'Use pr-sync with a fresh snapshot of the existing PR. Never dispatch another PR assistant for linked CI results.')
    const agents=usage(p,id)
    const summary=results(p,run,checks(p,run,agents))
    if(op==='pr-agent'){
      const plan=prPreparation(run,summary)
      requireValue(!arg && plan,'Need a publishable verified candidate.')
      const {order,...input}=plan
      return input
    }
    requireValue(arg && (!rest.length || rest.length===1 && /^--template=.+$/.test(rest[0])),help(op).usage)
    const output=renderPublication(p,run,summary,agents,arg,rest[0]?.slice(11))
    if(output.prepared)save(p,run)
    return output
  }
  if(op==='pr-sync'||op==='pr-options'){
    requireValue(run.pr && !run.mergedAt && ['build-feature','fix-bug'].includes(run.kind),'Need an open linked implementation PR.')
    const facts=readFacts(arg)
    requireValue(op==='pr-sync'?!rest.length:rest.length===2 && ['capture','restore','verify'].includes(rest[0]),help(op).usage)
    const result=op==='pr-sync'?syncDescription(p,run,facts):completion(run,facts,...rest)
    save(p,run)
    return result
  }
  if(op==='dispatch'){
    ready(run)
    return dispatch(p,run,arg,...rest)
  }
  if(op==='handoff')return handoff(p,run,usage(p,id))
  if(op==='report') {
    const {manifest,previous,...summary}=run
    const agents=usage(p,id)
    summary.evidence=currentEvidence(run)
    summary.pendingReceipts=pendingReceipts(run)
    if(run.publicationFlow && run.pr && !run.mergedAt)
      summary.prDescription=run.publicationText?.head===run.pr.head && run.publicationText.confirmed && !run.publicationText.needsSync?'verified':'pending pr-sync'
    const tester=checks(p,run,agents)
    return {run:summary,ticketHold:ticketHold(run),ciAdvice:ciAdvice(run),commandTiming:timing(run.session),deploymentPlan:livePlan(run,tester),workers:workers(run.session),results:results(p,run,tester),operationalPlan:operationalPlan(run,agents),operational:operational(run,agents),postMerge:followup(run),watch:monitorStatus(p,run),repair:repairProgress(run,p),progress:progress(run),agents,checks:tester}
  }
  if(['sync','postcheck','postresult','monitor'].includes(op)){
    let response
    if(op==='sync'){
      // A failed, stale or read-only recheck must not leave an earlier release active.
      const previousRelease=run.release
      try{response=reconcile(run,arg,rest,sync)}
      catch(error){
        if(previousRelease && arg===run.kind)save(p,run)
        throw error
      }
    }else{
      sessionOption(run,rest)
      if(op==='monitor'){
        requireValue(!rest.length && run.scope!=='local' && ['native','manual','auto'].includes(arg),'Choose auto, native or manual merge observation')
        run.monitor=arg
        response={monitor:arg}
      }else{
        const item=op==='postcheck'?planCheck(run,arg,rest):recordResult(run,arg,rest)
        if(['ci-verified','deployment-pending'].includes(run.phase)){
          if(op==='postresult')recheck(p,run,usage(p,id))
          stage(run,pending(run).length?'waiting-environment':'review')
        }
        response={item,postMerge:followup(run),next:pending(run).length?'resolve-follow-up':
          ['ci-verified','deployment-pending'].includes(run.phase)?'confirm-with-tester':'verify-merge-for-ticket-release'}
      }
    }
    save(p,run)
    return {id,phase:run.phase,...response,ticketHold:ticketHold(run),watch:monitorStatus(p,run),progress:progress(run)}
  }
  if(op==='receipt'){
    requireValue(rest.length===3 && run.scope!=='local' && !run.verification?.hold &&
      (['review','ci-verified','deployment-pending','ci-pending'].includes(run.phase) || (run.phase==='complete' && run.pr)),
      'Record a receipt for a frozen candidate or linked PR using R#, destination URL, reference and observation')
    ready(run)
    const receipt=recordReceipt(run,arg,...rest)
    delete run.release
    save(p,run)
    return {id,phase:run.phase,receipt,pendingReceipts:pendingReceipts(run)}
  }
  if(op==='link') {
    const {snapshot:combined,monitor}=linkOptions(rest.splice(2))
    requireValue(rest.length===2,'Expected PR URL, base and head. '+help('link').usage)
    if(monitor){
      requireValue(!run.pr && !run.mergedAt && (!run.monitor || run.monitor==='auto' || run.monitor===monitor),
        'Keep the existing monitoring choice. Use monitor separately to change it.')
      run.monitor=monitor
    }
    let facts
    if(combined){
      requireValue(!run.mergedAt && !run.pr && !run.ci?.previousPR,'Use separate pr-sync for an existing PR.')
      facts=readFacts(combined)
      requireValue(facts?.isDraft===false && typeof facts.status==='string' && /^(open|opened|active)$/i.test(facts.status),
        'Verify an open, non-draft PR with status and isDraft before linking.')
    }
    if(run.bootstrap?.status==='confirmed')requireValue(rest[0]===run.bootstrap.target,'Verify the PR target against the approved initial branch')
    if(p.git && !run.pr) requireValue(revision(p).head===rest[1],'PR head differs from local committed work')
    const pr=run.ci && run.phase!=='complete'?linkCI(p,run,arg,...rest):link(run,arg,...rest)
    if(p.git && !run.ci && !pr.remote)pr.remote=prRemote(p.root,pr.url)
    // Create payloads must never overwrite human notes on an existing PR.
    if(run.publicationText)delete run.publicationText.payload
    // Validate the exact PR and rendered candidate before saving either result.
    const prSync=combined?syncDescription(p,run,facts):undefined
    save(p,run)
    const publicationCheck={action:run.ci?.previousPR?'refresh-existing':'verify-created',head:pr.head,
      next:prSync?.status==='verified'?'Description verified on this head. Recheck if changed.':
        prSync?.next??'Read the current PR into a private JSON file and use pr-sync. Preserve edits. Verify the updated body before restoring autocomplete.',
      azure:pr.host==='azure'?'Capture completion options while enabled. Never reset them with a partial CLI update.':undefined}
    const agents=usage(p,id)
    const agentTiming=agents.map(({role,model,effort,seconds,estimatedUSD})=>({role,model,effort,seconds,estimatedUSD}))
    return {id,phase:run.phase,...pr,publicationCheck,prSync,monitor:run.monitor,agentTiming,commandTiming:timing(run.session),results:results(p,run,checks(p,run,agents)),
      ...(run.ci?.deploymentOnly?{deploymentOnly:true,postMerge:followup(run),next:'verify-required-builds-before-deployment'}:{}),
      ciReconcile:reconcileCommand(run),ciAdvice:ciAdvice(run),ticketHold:ticketHold(run),
      pendingReceipts:pendingReceipts(run),watch:monitorStatus(p,run),progress:progress(run)}
  }
  // A local-policy PR can still hit conflicts after finish. Require an
  // explicit fresh open-head observation before reactivating this session.
  if(op==='reopen' && run.phase==='complete' && !run.mergedAt && !run.release && run.pr &&
      (!run.ci || run.ci.localRepair) && run.testPolicy?.mode==='local' && run.scope!=='local'){
    requireValue(rest[0]==='--open-head='+run.pr.head && revision(p).head===run.pr.head &&
      !active(p).some(r=>r.session===run.session),
      'Verify the original open PR and its unchanged local head. Use reopen <id> <reason> --open-head=<source SHA> <repairs...>.')
    rest.shift()
    requireValue(rest.length,'Name the conflict to repair.')
    run.ci??={localRepair:true,suites:[],local:{evidence:run.evidence,approvals:run.approvals}}
    run.phase='ci-pending'
    delete run.completed
    delete run.evidence
    delete run.approvals
  }
  // One explicitly authorized opt-in can be attached to an existing
  // destination. Never re-register or recategorize a published ticket.
  if(op==='ticket' && run.pr && rest.length===2 && rest[1]==='--on-merge'){
    const ticket=run.tickets?.find(t=>t.url===arg)
    requireValue(run.scope!=='local' && ['build-feature','fix-bug'].includes(run.kind) &&
      ticket?.mergeState && ticket.category===rest[0] && ['both','close-only'].includes(ticket.access) &&
      (!run.ticketScope || run.ticketScope.includes(arg)),'Use the unchanged ticket category and authorized merge state.')
    ready(run)
    ticket.onMerge=true
    delete run.release
    save(p,run)
    return {...ticket,afterMerge:true,progress:progress(run)}
  }
  requireValue(run.phase!=='complete','Run already complete')
  requireValue(revision(p).branch===run.baseline.branch,'Branch changed')
  if(op==='bootstrap' || op==='bootstrap-confirm'){
    const result=op==='bootstrap'?preview(p,run,arg,rest):confirm(p,run)
    save(p,run)
    return {id,phase:run.phase,...result}
  }
  if(inPublication(run) && !['reopen','ci-result','finish','stage','push-hold','acceptance','source'].includes(op))
    throw Error('Publication already started. Use report, ci-result, finish or reopen for a new review.')
  if(op==='ticket') {
    requireValue(run.phase!=='review' && run.scope!=='local','Ticket updates require a non-local run before review')
    const decision=track(run,arg,...rest)
    save(p,run)
    return {...decision,progress:progress(run)}
  }
  const originalPaths=Object.keys(run.manifest?.paths??{})
  const before=progress(run).budget
  const currentCandidate=()=>{
    if(run.phase!=='review' || arg!==run.candidate?.token || arg!==snapshot(p).token)throw Error(staleCandidate(p,run,arg))
  }
  const v=run.verification
  const gate=value=>{
    const command=text(value,2000)
    if(run.testPolicy?.mode==='ci-only' && testInvocation(command))throw Error('CI-only project. Register local checks only.')
    return run.workflowVersion>=3?gateId(command,p.root):hash(command)
  }
  const strict=run.workflowVersion>=5
  if(strict && v?.hold && ['add','note'].includes(op))
    throw Error('Confirmed blocker on hold. Record its repair with revise before changing scope or notes.')
  let verification,next,approval
  if(op==='protect' || op==='generate'){
    requireValue(!v && run.phase!=='review','Record protected paths and export plans before freezing.')
    if(op==='protect')protect(run,[arg,...rest])
    else {
      keepCheckedCommit(run)
      const proposed={...run}
      try{planExport(p,proposed,arg,rest)}
      catch(error){
        if(error.code==='EXPORT_PENDING')throw error
        // A shell pipeline may hide a rejected declaration. Preserve the
        // last known plan, block verification and require a valid replacement.
        run.exportFailure={producer:hash(arg??'')}
        save(p,run)
        throw error
      }
      delete run.exportFailure
      run.protectedPaths=proposed.protectedPaths
      run.exportPlan={...proposed.exportPlan,format:2}
      delete run.exportReview
      run.exportHistory=proposed.exportHistory
    }
  }else if(op==='design'){
    requireValue(!run.work && !v && !run.previous && arg===undefined,'Use design before implementation for a new design decision.')
    classify(run,[],true)
    delegate(run,true)
    next='dispatch-architect'
  }else if(op==='baseline'){
    requireValue(rest.length===1,'Use baseline <id> <failure-id|manual> <sanitized suite, cause and evidence>')
    annotate(p,run,arg,text(rest[0]))
  }else if(op==='dependency'){
    const [type,reference,summary]=rest
    requireValue(!v && !run.previous && rest.length===3 && /^R[1-9]\d*$/.test(arg) && run.criteria[Number(arg.slice(1))-1] &&
      ['required','followup'].includes(type),'Use dependency <id> R# required|followup <reference> <downstream check> before review.')
    const item={key:arg,type,reference:text(reference,150),summary:text(summary)}
    run.dependencies??=[]
    const prior=run.dependencies.find(d=>d.key===arg && d.reference===item.reference && d.summary===item.summary)
    if(!prior)run.dependencies.push(item)
    else if(type==='required')prior.type='required'
  }else if(op==='agreement'){
    requireValue(!v && !run.previous && rest.length===1 && /^R[1-9]\d*$/.test(arg) && run.criteria[Number(arg.slice(1))-1],
      'Use an existing R number and one sanitized agreement before review.')
    const summary=text(rest[0])
    run.agreements??=[]
    if(!run.agreements.some(item=>item.id===arg && item.summary===summary))run.agreements.push({id:arg,summary})
  }else if(op==='disposition'){
    currentCandidate()
    requireValue(rest.length===3,'Provide the operational gap ID, disposition and evidence.')
    reconcileGap(p,run,usage(p,id),rest[0],rest[1],text(rest[2],700))
  }else if(op==='push-hold'){
    next=holdPush(run,[arg,...rest])
  }else if(op==='source'){
    requireValue(rest.length===1 && !v?.hold && (!inPublication(run) || ['ci-verified','deployment-pending'].includes(run.phase)),
      'Use source <id> <ticket URL> <absolute scratch path> before publication or during final reconciliation')
    const changed=recordSource(p,run,arg,rest[0])
    if(changed && v)recheck(p,run,usage(p,id))
    next=changed && v?'refresh-tester-source':'confirm-remaining-conditions'
  }else if(op==='acceptance'){
    ready(run)
    requireValue(!v?.hold,'Resolve the confirmed blocker before changing the verification plan')
    requireValue(!inPublication(run) || ['ci-verified','deployment-pending'].includes(run.phase),'Use reopen before changing acceptance on a published candidate')
    const changed=recordAcceptance(run,arg,rest.map(entry=>text(entry,700)))
    if(changed && v)recheck(p,run,usage(p,id))
    next=changed && v?'reconcile-scope-with-tester':'confirm-remaining-conditions'
  }else if(op==='policy'){
    requireValue(p.git && rest.length>=2,'Specify test mode, rule source and required PR builds in a Git checkout')
    if(v)requireValue(preserveFinal(p,run),'Configure policy at intake or on an unchanged final snapshot')
    configure(run,arg,text(rest[0]),rest.slice(1).map(s=>text(s,180)))
    if(v)recheck(p,run,usage(p,id))
    next=v?'reconcile-scope-with-tester':'verify-local-prerequisites'
  }else if(op==='ci-result'){
    requireValue(rest.length>=3,'Use the source head, PR URL, base and named build results')
    next=recordCI(p,run,arg,rest[0],rest[1],rest.slice(2).map(s=>text(s,700)),usage(p,id))
  }else if(op==='reopen'){
    requireValue(!run.mergedAt,'A verified merge cannot be reopened. Track a new correction separately.')
    reopen(run,text(arg,2000),rest.map(s=>text(s,700)))
    next=rest.length?repairStep(run,p):'reverify-after-change'
  }else if(op==='stage') {
    if(inPublication(run)){
      const current={'ready-to-publish':'publication','ci-pending':'waiting-ci','deployment-pending':pending(run).length?'waiting-environment':'review','ci-verified':pending(run).length?'waiting-environment':'review','ci-failed':'review'}[run.phase]
      requireValue(['waiting-user','waiting-environment','return',current].includes(arg),'Keep the current publication phase. Use waiting-user, waiting-environment or return.')
      stage(run,arg==='return'?current:arg)
    }else{
      requireValue(arg!=='complete' && (arg!=='review'||run.phase==='review'),'Use verify or finish for this stage')
      stage(run,arg)
    }
  } else if(op==='implement') {
    requireValue(!initialBase(p,run),'Use bootstrap and bootstrap-confirm on a verified empty origin before implementation. If origin has history, use its existing base.')
    requireValue(run.phase!=='review' && !run.previous,'Use revise on a reviewed candidate')
    ready(run)
    requireSources(run)
    if(run.scope!=='local' && run.testPolicy?.mode && run.testPolicy.mode!=='local' && !run.ci)
      throw Error('Confirm the project test policy and required PR builds with policy before implementation')
    const missing=missingWorker(p,run)
    if(missing)throw Error(missing)
    const assignment=text(arg,2000)
    if(run.work?.gates?.length){
      requireValue(rest.length===run.work.gates.length && rest.every((cmd,i)=>gate(cmd)===run.work.gates[i]),
        'Cannot replace registered gates with implement. Keep the original list. Use gates to add or rebind to correct.')
    }
    run.work={...run.work,handoff:assignment,gates:run.work?.gates??[]}
    for(const cmd of rest)registerGate(run,cmd,gate(cmd))
    run.phase='working'
    stage(run,'implementation')
  } else if(op==='requires') {
    requires(run,arg,rest)
    next='confirm-gate-inputs'
  } else if(op==='gates') {
    requireValue(run.work && arg && !v?.final && !v?.hold,'Add gates after implement and before final')
    for(const cmd of [arg,...rest])registerGate(run,cmd,gate(cmd))
    if(v?.checkId){
      v.gateCount=run.work.gates.length
      v.attempts=run.work.gates.map(()=>1)
    }
  } else if(op==='defer' || op==='withdraw'){
    requireValue(strict && rest.length===(op==='defer'?1:0),'Expected a requirement ID and a reason for defer')
    if(op==='defer'){
      approval=request(p,run,arg,text(rest[0]))
      next='await-explicit-user-approval'
    }else{
      withdraw(p,run,arg)
      next='verify-mandatory-requirement'
    }
  } else if(op==='stray'){
    const {scratch,files}=moveStray(p,run,arg,rest)
    run.notes.push('Moved '+files.length+' stray file'+(files.length===1?'':'s')+' out of the checkout: '+files.slice(0,8).join(', '))
    const test=v.final && !v.hold,rerun=restartGates(p,run)
    // Repeating the same step would only leave the same file again.
    // A report can get a new name each time, so a second round of repeated commands counts too.
    const again=rerun.length && v.restarted?files:files.filter(path=>v.strayed?.includes(path))
    v.strayed=[...new Set([...(v.strayed??[]),...files])]
    if(rerun.length)v.restarted=true
    save(p,run)
    return {id,phase:run.phase,candidate:run.candidate,moved:files,scratch,rerun:rerun.length?rerun:undefined,
      repeated:again.length?'New files keep appearing in the checkout: '+again.slice(0,8).join(', ')+'. Find what writes them. '+
        'If a registered command does, point its output outside the checkout with rebind, or revise so that the project ignores the files. '+
        'Do not repeat the same step unchanged.':undefined,
      next:again.length?'stop-writing-into-the-checkout':test?'dispatch-tester-again':'repeat-the-refused-command',
      tester:test?(rerun.length?rerun.join(', ')+' ran while the files were there and must run again. Let a launch that is still running end first. ':'')+
        'Use dispatch tester with --to and the pending --gate commands. The tester signs the new footer.':undefined}
  } else if(op==='coverage'){
    currentCandidate()
    mapCoverage(run,rest.map(value=>text(value,500)))
    next='confirm-coverage-before-final'
  } else if(['hold','final','retry','rebind'].includes(op)){
    currentCandidate()
    requireValue(v.checkId,'Use the current workflow to start this run')
    if(op==='hold'){
      requireValue(rest.length===1 || (strict && rest.length===2 && /^R[1-9]\d*$/.test(rest[1]) &&
        run.criteria[Number(rest[1].slice(1))-1]),'Summarize the blocker and optionally name a single scope gap')
      const reason=text(rest[0])
      if(strict && v.hold){
        if(v.hold!==reason || v.holdFor!==rest[1]){
          delete v.holdFor
          v.hold+=' | '+reason
        }
      }else{
        v.hold=reason
        if(rest[1])v.holdFor=rest[1]
      }
      next='collect-findings-then-revise'
    } else {
      requireValue(!v.hold,'Confirmed blocker. Collect feedback and revise.')
      if(strict && (op==='retry'||op==='rebind')){
        requireValue(rest.length===3 || (op==='retry' && rest.length===2),
          'Use rebind G# command reason, or retry G# reason [corrected command]')
        const [key,reason,cmd]=op==='retry'?rest:[rest[0],rest[2],rest[1]]
        if(cmd!==undefined)gate(cmd)
        rebind(p,run,key,cmd===undefined?undefined:text(cmd,2000),text(reason),usage(p,id),op==='retry')
      }else if(op==='retry'){
        requireValue(rest.length===2,'Specify one gate and the reason for retry')
        retry(p,run,rest[0],text(rest[1]))
      } else {
        requireOperations(run,usage(p,id))
        const reviewers=run.required.filter(role=>role!=='tester')
        requireValue(op==='final' && (strict?rest.length>=1:rest.length===1) && (v.reviewNow??reviewers).every(role=>rest[0].split(',').includes(role)),'Missing reviewer approval')
        if(v.reviewReuse==='docs')checkReview(run)
        if(strict && (!v.final || rest.length>1))validateFinal(run,rest.slice(1).map(s=>text(s,2000)))
        requireCoverage(run)
        const focusing=v.final?[]:testersAtWork(p,run)
        if(!v.final)Object.assign(v,newCheck(run),{final:true,reviewers,...(focusing.length?{focusing}:{}),checks:'One final pass. Run each pending gate once and return the tester verdict.'})
      }
      next=v.final?'verify-final':'confirm-final-commands'
    }
    verification=v
  } else if(op==='revise') {
    currentCandidate()
    // Keep pre-1.5 sessions that already have a frozen candidate resumable.
    if(rest.length===1 && !run.workflowVersion)rest.unshift('blocker')
    const [reason,summary,...items]=rest
    let approved
    if(items[0]?.startsWith('--approved=')){
      approved=items.shift().slice('--approved='.length)
      requireValue(reason==='required' && approved && items.length,'Use --approved=<reviewer CSV> with a required documentation repair')
    }
    if(strict && v?.hold)requireValue(reason==='blocker' && items.length,'Confirmed blocker requires one or more specific repairs')
    const acceptsItems=run.workflowVersion>=4 && reason!=='optional'
    requireValue(summary && (!items.length || acceptsItems) && ['blocker','required','optional'].includes(reason),
      'Classify the change as blocker, required or optional, then provide the review summary')
    const note=text(summary,2000)
    if(reason==='optional'){
      requireValue(!v?.hold,'Confirmed blocker requires revision')
      run.followUps??=[]
      if(!run.followUps.includes(note))run.followUps.push(note)
      next='continue-review'
    } else {
      if(run.workflowVersion>=4 && (reason==='blocker'||items.length))
        planRepairs(run,items.map(value=>text(value,700)),true)
      const outstanding=operational(run,usage(p,id)).filter(gap=>!run.repairs?.some(task=>task.path===gap.path))
      if(outstanding.length)throw Error('Consolidate operational findings into this revision or record their disposition first: '+outstanding.map(g=>g.id).join(', '))
      revise(run,note,approved,reason)
      if(currentRepair(run))next=repairStep(run,p)
    }
  } else if(op==='extend'){
    requireValue(rest.length<8,'Supply up to eight path|line or symbol|fix|focused check items')
    for(const value of [arg,...rest])extendRepair(run,text(value,700))
    next=repairStep(run,p)
  } else if(op==='resolved'||op==='retarget'){
    if(op==='retarget'){
      requireValue(rest.length===1,'Supply one repair ID and its corrected assignment')
      updateRepair(run,arg,text(rest[0],700),true,undefined,p)
    }else{
      requireValue(rest.length && (!rest.some(value=>value.startsWith('--from-pr=')) || rest.length===2 && /^--from-pr=[0-9a-f]{40}$/.test(rest[1])),
        'Supply each repair ID with one evidence summary: resolved <id> F# <observation> [F# <observation> ...]')
      resolveRepairs(run,p,[arg,...rest].map(value=>text(value,700)))
    }
    next=repairStep(run,p)
  } else if(op==='add') {
    requireValue(!rest.length || (rest.length===1 && rest[0]==='--design'),'Use add <id> <requirement> [--design]')
    run.criteria.push(text(arg))
    const design=classify(run,[run.criteria.at(-1)],!!rest.length)
    if(design)delegate(run,true)
    invalidate(run)
    delete run.previous
    // Scope changes invalidate approval, never the tester's registered plan.
    stage(run,currentRepair(run)?'revision':run.work && !design?'implementation':'discovery')
    next=design?'dispatch-architect':run.work?'delegate-added-scope':'confirm-scope'
  } else if(op==='note') {
    run.notes.push(text(arg,2000))
    const wasFrozen=run.phase==='review'
    invalidate(run)
    if(wasFrozen)stage(run,'discovery')
  } else if(op==='verify') {
    requireValue(!initialBase(p,run),'Confirm the empty origin bootstrap before verification.')
    ready(run)
    requireSources(run)
    const missing=missingWorker(p,run,true)
    if(missing)throw Error(missing)
    const pending=currentRepair(run)
    if(pending)throw Error('Resolve '+pending.id+' with focused evidence before refreezing')
    if(run.repairs){
      checkRepairEvidence(run)
      run.repairHistory??=[]
      run.repairHistory.push(...run.repairs)
      delete run.repairs
      delete run.repairPlan
      delete run.repairEpoch
    }
    // If files drifted while held, a new token may be needed to record repairs.
    // Keep the hold on that replacement candidate too.
    if(v?.hold && (!strict || snapshot(p).token===run.candidate.token))
      throw Error('Confirmed blocker. Use revise before verifying again.')
    const domains=[...new Set([run.domains,arg].flatMap(s=>s.split(',')).filter(x=>x!=='none'))].join(',')||'none'
    Object.assign(run,plan(run.tier,domains))
    const reuse=rest.filter(x=>x.startsWith('--reuse-tests='))
    requireValue(rest.every(x=>['--full','--full-mutations'].includes(x)||/^--reuse-tests=[a-z,-]+$/.test(x)) &&
      new Set(rest).size===rest.length && reuse.length<=1,'Expected optional --full, --full-mutations or --reuse-tests=<specialist CSV>')
    verification=freeze(p,run,rest.includes('--full'),rest.includes('--full-mutations'),reuse[0]?.split('=')[1]??'')
    if(v?.hold){
      verification.hold=v.hold
      if(v.holdFor)verification.holdFor=v.holdFor
      next='revise-held-candidate'
    }
  } else if(op==='finish' || op==='prepublish') {
    const publish=op==='prepublish'
    // A prior environment observation cannot satisfy a check scheduled for
    // this merge. Keep ordinary optional follow-up work independent.
    const scheduledLive=run.postChecks?.length && liveKeys(run).some(key=>
      run.deferrals?.[key]?.status!=='approved' && run.postChecks.some(item=>item.rows.includes(key)))
    if(!publish && (run.mergedAt || ['ci-verified','deployment-pending'].includes(run.phase) || scheduledLive))
      requireValue(!pending(run).length,'Resolve post-merge checks before final acceptance')
    if(run.ci && !publish)verifiedHead(p,run,arg)
    else currentCandidate()
    if(!publish && !run.ci && v?.reviewReuse==='docs')checkReview(run)
    requireValue(run.scope==='local' || !run.testPolicy?.mode || run.testPolicy.mode==='local' || run.ci,
      'Configure the required CI policy before publication')
    ready(run)
    requireSources(run)
    requireValue(!v?.hold,'Confirmed blocker. Collect feedback and revise.')
    requireValue(!Object.values(run.deferrals??{}).some(item=>item.status!=='approved'),'Pending deferral requires explicit user approval or withdrawal')
    const [approvals,...rows]=rest
    const remote=rows.at(-1)?.startsWith('--pr-remote=')?rows.pop().slice(12):undefined
    if(remote!==undefined)requireValue(p.git && (publish || !run.ci) && ['pr','default'].includes(run.scope),
      'Select a PR remote only for a publishable Git candidate.')
    const passed=new Set(approvals?.split(','))
    requireValue(run.required.every(role=>passed.has(role)),'Missing independent pass or review approval')
    requireValue(rows.length===run.criteria.length,'One evidence row per requirement is required')
    const agents=usage(p,id)
    requireOperations(run,agents)
    const tester=checks(p,run,agents)
    if(publish)prepareDeployment(run,tester)
    const evidence=rows.map((row,i)=>{
      const [status,implementation,check,...extra]=row.split('|')
      const pending=publish && run.ci && pendingStates.includes(tester?.rows[i]?.status)
      const expected=run.deferrals?.['R'+(i+1)]?.status==='approved'?'DEFERRED':pending?tester.rows[i].status:'PASS'
      requireValue(status===expected&&implementation?.trim()&&check?.trim()&&!extra.length,'Expected '+expected+'|implementation|verified check or agreed limitation')
      return {requirement:run.criteria[i],implementation:text(implementation),check:text(check),status}
    })
    if(run.workflowVersion>=3)requireTester(p,run,agents,publish)
    requireLive(run,tester,publish)
    if(!publish)requireReceipts(run)
    if(publish || (!run.ci && run.scope!=='local'))requirePushPass(run,agents,p)
    if(publish){
      prepublish(p,run,evidence,[...passed])
      next=run.ci.deploymentOnly?'publish-ready-pr-await-deployment':'publish-ready-pr-await-ci'
    }else{
      run.evidence=evidence
      if(run.postChecks?.length)run.evidence=currentEvidence(run)
      if(tester?.live)run.liveEvidence=tester.live
      run.approvals=[...passed]
      run.phase='complete'
      run.completed=new Date().toISOString()
      stage(run,'complete',Date.parse(run.completed))
      delete run.manifest
    }
    if(publish || !run.ci)requireLength(p,run,()=>results(p,run,tester),remote)
  } else throw Error('Expected start, resume, coverage, dispatch, design, baseline, protect, generate, dependency, bootstrap, bootstrap-confirm, agreement, disposition, stray, source, acceptance, receipt, handoff, push-hold, policy, prepublish, ci-result, reopen, ticket, ticket-recovery, add, note, stage, implement, gates, requires, verify, hold, revise, extend, resolved, retarget, defer, withdraw, final, rebind, retry, finish, report, link, monitor, postcheck, postresult or sync')
  let prRefresh
  if(['ci-result','finish'].includes(op))({next,prRefresh}=prHandoff(run,next))
  save(p,run)
  // Local releases still wait for finish. CI releases are already published.
  if(op==='finish')next=run.mergedAt?'verify-merge-for-ticket-release':prRefresh?'verify-pr-description':run.pr?'report-verified-pr':run.scope==='local'?'report-local':'publish-ready-pr'
  const current=progress(run)
  const previousBudget=before?.reassess && current.stage!==before.stage?before:undefined
  const update={id,phase:run.phase,candidate:run.candidate,progress:current,previousBudget}
  if(op==='stage')return update
  const launch=prepareNext(p,run,op,upcoming,next,op==='final'?rest.slice(1):[])
  const early=op==='final' && !launch?continuing(p,run):{}
  const earlyTester=early.id || early.problem?early:undefined
  // Avoid re-reading tester logs and repeating the full contract for small updates.
  if(run.coordinated && ['note','coverage','resolved','extend','retarget'].includes(op))
    return {...update,next,coverage:op==='coverage'?coverage(run):undefined,repair:repairProgress(run,p),launch}
  const agents=usage(p,id)
  const gateOwner=['implement','gates'].includes(op) && run.work?.gates.length
    ? 'Independent tester only after final. No coordinator or developer baseline launches of registered commands. Use the tester result for the final comparison.'
    : undefined
  const publicationAdvice=next?.startsWith('publish-ready-pr')?
    'Send prPreparation once alongside staging. Render pr-text --agent once after commit. It includes the goal. Pass --template=<absolute file> on that call only if required. Reuse bodyFile and checkout while unchanged. '+(run.ci?.previousPR?
      'Refresh the existing PR description with pr-sync. Keep the original URL and target. Do not create a second PR. ':
      'Create one ready PR with the returned bodyFile and require pr-sync verified. For a fresh open non-draft snapshot include --pr-facts on link and check prSync.status instead of repeating pr-sync. ')+
    help('link').usage+'. '+monitorAdvice(run)+' Use separate git -c core.fsmonitor=false add, commit and push calls with normal hooks in the foreground. After a hook denial inspect state and report the blocker. Never repeat an unchanged denial. Check for an existing PR first. '+(run.ci?.previousPR?'':'On Azure use az repos pr create --draft false with explicit organization, project, repository and branches. ')+'Verify the published head before retrying.':undefined
  const exclusions=gateOwner?developerExclusions(run,op==='implement'?rest:[arg,...rest]):undefined
  const tester=checks(p,run,agents)
  const summary=['finish','prepublish','ci-result','baseline'].includes(op)?results(p,run,tester):undefined
  const launches=op==='final'?rest.slice(1):[]
  if(op==='rebind' || op==='retry')launches[Number(rest[0].slice(1))-1]=rest[op==='rebind'?1:2]
  const overlap=['verify','finish','prepublish'].includes(op) && p.git?
    overlaps(p.root,run.baseline.head,run.candidate?.head,Object.keys(run.manifest?.paths??{}).concat(op==='verify'?[]:originalPaths)):undefined
  return {id,phase:run.phase,next,followupAdvice:op==='implement'?followupAdvice:undefined,deploymentPlan:livePlan(run,tester),developerExclusions:exclusions,coverage:coverage(run),overlaps:overlap,testerPlan:['final','rebind','retry'].includes(op)?testerPlan(run,tester,launches):undefined,tier:run.tier,domains:run.domains,results:summary,delegation:run.delegation,dependencies:run.dependencies,protectedPaths:run.protectedPaths,exportPlan:op==='generate'?run.exportPlan:undefined,exportReview:run.exportReview,reviewEvidence:op==='verify'?reviewEvidence(run):undefined,reviewBrief:op==='verify'?brief(run):undefined,operational:operational(run,agents),gateOwner,publicationAdvice,prPreparation:publicationAdvice?prPreparation(run,summary):undefined,missingInputs:missingInputs(run),pendingReceipts:pendingReceipts(run),
    missingSources:op==='acceptance'?missingSources(run):undefined,
    ticketHold:ticketHold(run),prRefresh,ciHandoff:op==='ci-result'?run.ci?.results?.testerPrompt:undefined,watch:op==='finish'?monitorStatus(p,run):undefined,approval,decision:approval?decisionQuestion(run,approval):undefined,testPolicy:run.testPolicy,suites:run.ci?.suites,deferrals:run.deferrals,launch,earlyTester,repair:repairProgress(run,p),progress:current,previousBudget,verification,checks:tester,
    pushConditions:run.pushConditions,followUps:run.followUps,gateCount:run.work?.gates.length,candidate:run.candidate,required:run.required,criteria:run.criteria,agents:run.workflowVersion>=6 && op!=='finish'?undefined:agents}
}
try {console.log(JSON.stringify(main(process.argv.slice(2))))}
catch(e) {console.error(e.message);process.exitCode=1}
