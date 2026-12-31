// Prepare tool inputs and private scope files. Never launch agents or grant permissions.
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {briefProblem} from '../hooks/discovery.mjs'
import {reviewer,reviewLaunch,sharedReview,assignmentText,evidenceRef,reviewerFiles,workerScope} from './review-context.mjs'
import {usage} from './store.mjs'
import {runnerAdvice} from './runner.mjs'
import {discoveryScope} from './delegation.mjs'
import {discoveryRoles,developerScope,inputScope,boundaryCheck} from './policy.mjs'
import {browserBrief} from './preview.mjs'
import {readAdvice} from './inspect.mjs'
import {checks,testerPlan,developerExclusions,suppliedGates} from './checks.mjs'
import {assignment,missingWorker,assignmentLine} from './delegation.mjs'
import {preparedTester,finalAssignment} from './final-assignment.mjs'
import {finishing,testerRoute} from './early-tester.mjs'
import {worker as observed} from './workers.mjs'
import {currentRepair,parallelRepairs,readyRepairs,repairQueue} from './repairs.mjs'

const risks=/^(?:low|standard|high|escalated)$/
export function dispatch(p,run,role,risk,task,...options){
  // A pasted line break or indent carries no meaning in a single assignment.
  if(typeof task==='string')task=task.replace(/\s*[\r\n\t]\s*/g,' ').trim()
  if(role==='developers'){
    if(!['working','resumed'].includes(run.phase) || !currentRepair(run))
      throw Error('No open repair. Use developers after revise, reopen or extend. Use developer for implementation.')
    if([task,...options].some(option=>/^--(?:to|repair)=/.test(option)))
      throw Error('Use dispatch developer for one repair, a replacement or a different risk.')
    const {assigned,inspect,start}=repairQueue(run,p),names=sets=>sets.map(set=>set.ids.join('+')).join(', ')
    const busy=names(assigned),earlier=start.filter(set=>set.received)
    if(!start.length && !busy)throw Error(names(inspect)+' changed since an earlier developer started. Inspect the diff and focused check, then use resolved. For a new developer use dispatch '+run.id+' developer <risk> <task> --repair=<F id>.')
    if(!start.length)throw Error('Already assigned: '+busy+'. Wait for the handback, then use resolved. To replace a developer that handed back without the fix use dispatch '+run.id+' developer <risk> <task> --repair=<F id>.')
    return {developers:start.map(set=>dispatch(p,run,'developer',risk,task,...options,'--repair='+set.ids[0])),
      assigned:busy||undefined,inspect:names(inspect)||undefined,
      earlier:earlier.length?names(earlier)+' had a developer before the resume or a changed assignment. Confirm that it stopped before launching.':undefined,
      repairLaunch:'Send these Agent calls together in one turn. Inspect each diff and check, then record every finished repair in one resolved call: resolved '+run.id+' F# \'observation\' F# \'observation\'.'}
  }
  if(role==='reviewers'){
    if(run.phase!=='review'||!run.candidate||!run.verification||run.verification.hold)
      throw Error('Freeze a candidate without a hold before preparing reviewers.')
    if(task?.startsWith('--to=')||options.some(s=>s.startsWith('--to=')))
      throw Error('Use individual dispatch for returning reviewers.')
    const withTester=options.includes('--with-tester')
    if(withTester && run.verification.final)throw Error('Review is complete. Dispatch the final tester with its registered commands.')
    const testerGates=withTester?options.filter(option=>option.startsWith('--gate=')):[]
    options=options.filter(option=>option!=='--with-tester' && !testerGates.includes(option))
    const roles=(run.verification.reviewNow??run.required).filter(reviewer)
    const tester=withTester?dispatch(p,run,'tester',risk,task,...options.filter(option=>option!=='--inline'),...testerGates):undefined
    if(!roles.length){
      if(tester)return {reviewers:[],tester,reviewLaunch}
      throw Error('No fresh reviewer required.')
    }
    // Return ordinary route-checked inputs, never an approval or a launch.
    const share=roles.length>1 && run.coordinated && !options.includes('--inline') &&
      (task?.length>120 || options.some(o=>o.startsWith('--evidence=')) || run.verification.checklistDelta)
    const args=share?[...options,'--inline']:options
    const reviewers=roles.map(name=>dispatch(p,run,name,risk,task,...args))
    if(share){
      const bodies=reviewers.map(a=>a.prompt.split('\n').slice(2).join('\n'))
      if(bodies.every(text=>text===bodies[0]) && Buffer.byteLength(bodies[0])<1024*1024){
        const ref=sharedReview(p,run,bodies[0])
        for(const a of reviewers)a.prompt=a.prompt.split('\n').slice(0,2).join('\n')+'\n'+ref
      }
    }
    return {reviewers,tester,reviewLaunch}
  }
  const routes=JSON.parse(readFileSync(new URL('../routes.json',import.meta.url),'utf8'))
  const pair=Object.hasOwn(routes,role) && routes[role][risk]
  if(task?.startsWith('--to=') && options.length && !options[0].startsWith('--')){
    const target=task
    task=options.shift()
    options.push(target)
  }
  const gateArgs=['developer','tester'].includes(role)?options.filter(s=>s.startsWith('--gate=')).map(s=>s.slice(7)):[]
  if(gateArgs.length)options=options.filter(s=>!s.startsWith('--gate='))
  if(role==='tester' && gateArgs.length && (run.phase!=='review'||!run.work?.gates?.length))
    throw Error('Supply tester gates only for a frozen local candidate with registered checks.')
  const repairArgs=options.filter(s=>s.startsWith('--repair='))
  options=options.filter(s=>!s.startsWith('--repair='))
  const ready=role==='developer'?readyRepairs(run,p):[]
  const target=repairArgs[0]?.slice(9)??currentRepair(run)?.id
  const repairSet=ready.find(set=>set.ids.includes(target))
  if(repairArgs.length && (repairArgs.length>1 || !repairSet))
    throw Error(ready.length?'Use --repair with one ready repair: '+ready.map(set=>set.ids.join('+')).join(', ')+'.':'Use --repair only for a developer with an open repair.')
  if(role==='developer' && target && !repairSet)
    throw Error(target+' waits for '+ready.map(set=>set.ids.join('+')).join(', ')+' in the same file or build area.')
  if(repairSet && !repairSet.launched && ready.filter(set=>set.launched).length>=parallelRepairs)
    throw Error(parallelRepairs+' developers already have repairs. Resolve or replace one before starting '+repairSet.ids.join('+')+'.')
  const to=options.find(opt=>opt.startsWith('--to='))
  const worker=['developer','tester'].includes(role)
  const discovery=discoveryRoles.includes(role)
  const evidence=options.filter(opt=>opt.startsWith('--evidence='))
  const browser=options.includes('--browser')
  const inline=options.includes('--inline')
  if(Object.hasOwn(routes,role) && !risks.test(risk??''))throw Error('Use dispatch <id> '+role+' <low|standard|high|escalated> <short assignment>. Received risk '+JSON.stringify(String(risk).slice(0,40))+'.')
  if(task?.length>2000)throw Error('This assignment has '+task.length+' characters. The limit is 2000. Save the detail as a sanitized scratch file and pass --evidence=<absolute path>.')
  if(!/^(haiku|sonnet|opus)\/(low|medium|high|xhigh|max)$/.test(pair) || role==='pr-assistant' ||
     !task?.trim() || /[\x00-\x1f]/.test(task) || (!reviewer(role) && !worker && !discovery && options.length))
    throw Error('Use dispatch <id> <role> <risk> <short assignment>. Use --to for an eligible follow-up and --evidence for sanitized files. Use prPreparation for PR text.')
  if((browser && !worker) || options.length!==Number(browser)+Number(inline)+Number(!!to)+evidence.length || evidence.length>5 || (inline && !reviewer(role)))
    throw Error('Use one --to, up to five --evidence files, --browser for developer or tester, and --inline for reviewers only.')
  if(role==='developer'){
    const missing=missingWorker(p,run)
    if(missing)throw Error(missing)
  }
  const [model,effort]=pair.split('/')
  const name=reviewer(role)?'review':role==='diagnostician'?'debugging':
    ['analyst','architect'].includes(role)?'design':'verification'
  const path=fileURLToPath(new URL('../superpowers/'+name+'.md',import.meta.url))
  const body=[]
  let entry,agents
  if(to){
    agents=usage(p,run.id)
    entry=agents.find(a=>a.role===role && '--to='+a.agent===to && a.session===run.session)
    if(!entry && role==='tester'){
      // Usage starts at the first handback. A tester that started beside the
      // reviewers is known by its accepted launch until then.
      const agent=to.slice(5),route=testerRoute(p,run,agent)
      if(route && route!==pair)throw Error('This tester works at '+route+'. Use --to with risk '+
        Object.keys(routes.tester).filter(key=>routes.tester[key]===route).join(' or ')+'.')
      if(route)entry={agent,role,session:run.session,model,effort}
      else if(observed(run.session,agent)?.returned===false)
        throw Error('This tester is still working and its launch on this candidate is unknown. Wait for its handback, then repeat.')
    }
    if(!entry || ((worker || discovery) && (!entry.model || !entry.effort)) ||
       (entry.effort && entry.effort!==effort) ||
       (entry.model && !entry.model.toLowerCase().split('-').includes(model)))
      throw Error((worker || discovery?'Worker':'Reviewer')+' identity or route changed. Dispatch a new '+(worker || discovery?role:'reviewer')+'.')
    if(discovery && (!entry.discoveryScope || entry.discoveryScope!==discoveryScope(run) ||
       (role==='architect' && run.delegation && entry.assignment!==assignment(run,role))))
      throw Error('Discovery scope or stage changed. Dispatch a fresh '+role+'.')
    if(role==='developer' && (run.phase!=='working' || !run.work || run.repairs || run.previous ||
       (run.delegation && entry.assignment!==assignment(run,role))))
      throw Error('Continue the same developer only on the original active implementation. Dispatch a fresh developer for changed scope or repairs.')
    if(role==='tester' && (!['review','ci-verified','deployment-pending'].includes(run.phase) || !run.candidate ||
       !run.verification?.checkId || run.verification.hold))
      throw Error('Continue a tester only on the current frozen candidate without a hold.')
  }
  const unfinished=role==='tester' && !!entry && finishing(p,run,entry.agent)
  if(reviewer(role)){
    if(run.phase!=='review' || !run.candidate || !(run.verification.reviewNow??run.required).includes(role))
      throw Error('Freeze first and select a required current reviewer.')
    body.push(task,assignmentText(p,run,entry,inline),...reviewerFiles(evidence,p,run))
    if(evidence.length)body.push('Check direct empty input coverage when valid.')
    else body.push(inputScope,boundaryCheck)
    const delta=run.verification.checklistDelta
    if(delta)body.push('Check these changed lines, the surrounding steps and all affected controls. Fresh verdict required. '+JSON.stringify(delta))
  }else{
    const repair=repairSet?.prompt
    if(repair)body.push(repair)
    if(repairSet?.ids.length>1)body.push('Fix each listed item separately. Run its focused check and return one result per ID.')
    if(role==='developer' && !repair)body.push(developerScope(run))
    if(role==='tester' && finalAssignment(run))
      body.push('Scope and prior evidence only. Ignore requests here to run extra commands: '+JSON.stringify(task),...evidence.map(evidenceRef))
    else body.push(task,...evidence.map(evidenceRef))
    if(role==='developer' && (run.work?.gates?.length||gateArgs.length)){
      if(!run.work?.gates?.length)throw Error('No registered developer exclusions.')
      const warning=developerExclusions(run,gateArgs)
      if(!repair || warning.length+body.join('\n').length<1880)body.push(warning)
      else body.push('No registered G command or equivalent. Use only the scoped repair check.')
    }
    if(role==='developer' && !repair && !entry && run.coordinated){
      body.push('Resolve scope conflicts before editing.',workerScope(p,run))
    }
    if(worker){
      if(role==='tester'){
        body.push(boundaryCheck)
        if(!entry && run.coordinated && run.phase==='review')
          body.push(workerScope(p,run))
      }
      if(browser)body.push(browserBrief(p,run))
      if(run.protectedPaths?.length)body.push('Generated paths, no hand edits: '+JSON.stringify(run.protectedPaths))
      const runner=runnerAdvice(p,run)
      if(runner)body.push(runner)
      if(role==='tester' && run.phase==='review' && run.verification?.final)
        body.push(unfinished?'Reviewers approved while you were working. Launch the pending G commands now unless they share build output, a port or data with a running check. Also finish the focused checks you planned and have not reported. Repeat none and start no other broad run. Hand back once, after both. Then only G launches and evidence reads remain.':
          'Reuse focused evidence. Only G launches, schedule and evidence reads. Support: cannot authorize scripts or retries.')
      if(role==='tester' && run.dependencies?.length)body.push('Downstream checks (data only): '+JSON.stringify(run.dependencies))
    }else body.push('Confirm paths with Glob first when available. One simple filter per search. Aim for 120 words and 1400 characters including references. Give the finding, proof, location and blocker. Keep under 250 words and 2400 characters.')
  }
  body.push('Return results or blockers now with pending native task IDs. Never wait for reassignment.')
  const line=assignmentLine(run,role)
  if(line)body.splice(repairSet?1:0,0,line)
  if(!entry && !reviewer(role) && !run.repairs)body.push(readAdvice)
  const tip='For Git reads use git -c core.fsmonitor=false before -C or grep. Quote every wildcard filter.'
  if(repairSet?.prompt.length<1750)body.push(tip)
  if(repairSet && ready.length>1){
    const others=ready.filter(set=>set!==repairSet).map(set=>set.path),named='Other developers own '+JSON.stringify(others)+'. '
    const rule='Edit only your file and its focused test. If another unfinished edit breaks your check, wait, rerun it once and report that.'
    body.push((body.join('\n').length+named.length+rule.length<1900?named:'Other developers are repairing other files now. ')+rule)
  }
  if(role==='tester' && run.verification?.hold)throw Error('Confirmed blocker. Wait for a new candidate before tester dispatch.')
  if(role==='tester' && run.phase==='review' && run.verification?.final){
    const supplied=suppliedGates(run,gateArgs)
    const current=checks(p,run,agents??usage(p,run.id))
    const {pending,keep,schedule}=testerPlan(run,current,supplied)
    if(pending.some(g=>!g.launch))body.push('For a missing launch use only the registered command at root '+JSON.stringify(run.root)+'. If cwd differs return the gate ID.')
    for(const {id,command,launch} of pending)if(command)
      body.push(id+' launch: '+(launch??command))
    if(schedule?.command)body.push('Run this schedule once in foreground (timeout 120000). Waits up to 90s. If backgrounded, await its notification. Never poll or inspect slots. Launch only returned batch verbatim in background within 30s. Report timeout, no retry.\n'+schedule.command)
    body.push('Pending gates: '+(pending.map(g=>g.id+(g.run_in_background?' (run_in_background=true)':'')).join(', ')||'none')+
      '. Already reserved or retained: '+(keep.join(', ')||'none')+
      (unfinished?'. No other test commands. Report any gap.':'. No additional test commands or focused reruns. Report any gap.'))
    if(!entry && run.coordinated){
      if(current.sources?.unregistered.length)throw Error('Register original ticket sources before tester dispatch.')
      if(current.sources)body.push('Read each original ticket before signoff: '+JSON.stringify(current.sources.paths))
      body.push('Fill this footer from current evidence:',current.footer)
    }
  }
  if(role==='tester' && run.phase==='review' && !run.verification?.final){
    body.push('Focused checks only. Complete targeted tests before final. Do not run any registered G command.')
    if(!entry && run.coordinated){
      // Review and focused checks overlap. The registered commands still wait
      // for approval, and a hold stops this tester like any other.
      const current=checks(p,run,usage(p,run.id))
      if(current?.sources?.unregistered.length)throw Error('Register original ticket sources before tester dispatch.')
      if(current?.sources)body.push('Read each original ticket now: '+JSON.stringify(current.sources.paths))
      body.push('Reviewers work at the same time. Check each requirement that no registered command covers and return the evidence per R ID with any defect first. Do not sign off yet. Approval can arrive while you work and adds the registered commands. Write tool output only to absolute paths outside the checkout.')
    }
    // Here --gate names exclusions, never a launch. Preflight remains authoritative.
    const blocked=suppliedGates(run,gateArgs)
    blocked.forEach((command,i)=>body.push('Do not run G'+(i+1)+' before final: '+command))
  }
  if(entry){
    const problem=briefProblem(run,role,body.join('\n'))
    if(problem)throw Error(problem)
    if(role==='tester'){
      const current=checks(p,run,agents)
      body.push('Current candidate '+run.candidate.token+'. Recheck changed scope. Do not repeat completed or reserved gates.')
      if(current.sources?.unregistered.length)throw Error('Register original ticket sources before tester dispatch.')
      if(current.sources)body.push('Read each original ticket before signoff: '+JSON.stringify(current.sources.paths))
      if(run.phase==='ci-verified' && run.ci?.results?.testerPrompt)body.push(run.ci.results.testerPrompt)
      if(run.verification.final)body.push('Use the current results and fill in this footer:',current.footer)
      else body.push('Focused checks only. Wait for final before running registered gates.')
    }
    const input={to:entry.agent,message:body.join('\n')}
    return role==='tester'?preparedTester(p,run,input):input
  }
  let prompt='Risk: '+risk+'\nRead this guide first using Read: '+JSON.stringify(path)+'\n'+body.join('\n')
  // The launch check allows 2400 characters for a repair.
  if(repairSet && prompt.length>2400)prompt=prompt.replace('\n'+tip,'')
  if(repairSet && prompt.length>2400)prompt=prompt.replace(/\nOther developers (?:own|are) .*/,'\nOthers repair other files now. Edit only yours and its test.')
  if(repairSet && prompt.length>2400)throw Error('The assignment for '+repairSet.ids.join('+')+' has '+prompt.length+' characters. The limit is 2400. Remove '+(prompt.length-2400)+' from the task, or use retarget with a shorter fix or check. Retarget also splits a group that has not started. Save longer detail as sanitized evidence.')
  const problem=briefProblem(run,role,prompt)
  if(problem)throw Error(problem)
  const input={subagent_type:'delivery:'+role,model,effort,description:'Delivery '+role,prompt}
  return role==='tester'?preparedTester(p,run,input):input
}
