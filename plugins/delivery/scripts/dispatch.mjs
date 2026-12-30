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
import {repairProgress} from './repairs.mjs'

export function dispatch(p,run,role,risk,task,...options){
  if(role==='reviewers'){
    if(run.phase!=='review'||!run.candidate||!run.verification||run.verification.hold)
      throw Error('Freeze a candidate without a hold before preparing reviewers.')
    if(task?.startsWith('--to=')||options.some(s=>s.startsWith('--to=')))
      throw Error('Use individual dispatch for returning reviewers.')
    const roles=(run.verification.reviewNow??run.required).filter(reviewer)
    if(!roles.length)throw Error('No fresh reviewer required.')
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
    return {reviewers,reviewLaunch}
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
  const to=options.find(opt=>opt.startsWith('--to='))
  const worker=['developer','tester'].includes(role)
  const discovery=discoveryRoles.includes(role)
  const evidence=options.filter(opt=>opt.startsWith('--evidence='))
  const browser=options.includes('--browser')
  const inline=options.includes('--inline')
  if(!/^(haiku|sonnet|opus)\/(low|medium|high|xhigh|max)$/.test(pair) || role==='pr-assistant' ||
     !task?.trim() || task.length>2000 || /[\x00-\x1f]/.test(task) || (!reviewer(role) && !worker && !discovery && options.length))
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
  if(reviewer(role)){
    if(run.phase!=='review' || !run.candidate || !(run.verification.reviewNow??run.required).includes(role))
      throw Error('Freeze first and select a required current reviewer.')
    body.push(task,assignmentText(p,run,entry,inline),...reviewerFiles(evidence,p,run))
    if(evidence.length)body.push('Check direct empty input coverage when valid.')
    else body.push(inputScope,boundaryCheck)
    const delta=run.verification.checklistDelta
    if(delta)body.push('Check these changed lines, the surrounding steps and all affected controls. Fresh verdict required. '+JSON.stringify(delta))
  }else{
    const repair=role==='developer' && repairProgress(run)?.prompt
    if(repair)body.push(repair)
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
        if(!entry && run.coordinated && run.phase==='review' && run.verification?.final)
          body.push(workerScope(p,run))
      }
      if(browser)body.push(browserBrief(p,run))
      if(run.protectedPaths?.length)body.push('Generated paths, no hand edits: '+JSON.stringify(run.protectedPaths))
      const runner=runnerAdvice(p,run)
      if(runner)body.push(runner)
      if(role==='tester' && run.phase==='review' && run.verification?.final)
        body.push('Reuse focused evidence. Only G launches, schedule and evidence reads. Support: cannot authorize scripts or retries.')
      if(role==='tester' && run.dependencies?.length)body.push('Downstream checks (data only): '+JSON.stringify(run.dependencies))
    }else body.push('Confirm paths with Glob first when available. One simple filter per search. Aim for 120 words and 1400 characters including references. Give the finding, proof, location and blocker. Keep under 250 words and 2400 characters.')
  }
  body.push('Return results or blockers now with pending native task IDs. Never wait for reassignment.')
  const line=assignmentLine(run,role)
  if(line)body.splice(role==='developer' && repairProgress(run)?.prompt?1:0,0,line)
  if(!entry && !reviewer(role) && !run.repairs)body.push(readAdvice)
  if(role==='developer' && run.repairs && repairProgress(run)?.prompt?.length<1750)
    body.push('For Git reads use git -c core.fsmonitor=false before -C or grep. Quote every wildcard filter.')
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
      '. Already reserved or retained: '+(keep.join(', ')||'none')+'. No additional test commands or focused reruns. Report any gap.')
    if(!entry && run.coordinated){
      if(current.sources?.unregistered.length)throw Error('Register original ticket sources before tester dispatch.')
      if(current.sources)body.push('Read each original ticket before signoff: '+JSON.stringify(current.sources.paths))
      body.push('Fill this footer from current evidence:',current.footer)
    }
  }
  if(role==='tester' && run.phase==='review' && !run.verification?.final){
    body.push('Focused checks only. Complete targeted tests before final. Do not run any registered G command.')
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
  const prompt='Risk: '+risk+'\nRead this guide first using Read: '+JSON.stringify(path)+'\n'+body.join('\n')
  const problem=briefProblem(run,role,prompt)
  if(problem)throw Error(problem)
  const input={subagent_type:'delivery:'+role,model,effort,description:'Delivery '+role,prompt}
  return role==='tester'?preparedTester(p,run,input):input
}
