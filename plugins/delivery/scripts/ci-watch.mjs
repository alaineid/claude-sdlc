// Observe existing PR checks only. Only the explicit reconcile mode records
// verified observations in the matching local checkpoint. Never start builds,
// log provider output or turn a timeout, ambiguous name or skipped job into PASS.
import {githubCLI} from './github.mjs'
import {execFileSync} from 'node:child_process'
import {setTimeout as wait} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'
import {git,load,project,save,usage,hold} from './store.mjs'
import {prHandoff,recordCI} from './ci.mjs'
import {followup} from './followup.mjs'

function match(ok){
  if(!ok)throw Error('Cannot verify the ready PR, trusted remote, target, head or build identity. Keep CI pending.')
}
function read(cmd,args){
  try {
    return JSON.parse(execFileSync(cmd,args,{timeout:25000,encoding:'utf8',stdio:['ignore','pipe','pipe']}))
  } catch {
    throw Error('CI lookup unavailable. Keep CI pending and check host access.')
  }
}

function github(pr,root,remote,fetch){
  const path=/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)$/.exec(pr.url)
  match(path)
  const [,owner,repo,number]=path
  const cli=githubCLI(remote,root,owner,repo)
  match(cli)
  const target='github.com/'+owner+'/'+repo
  const item=fetch(cli,['pr','view',number,'--repo',target,
    '--json','url,state,isDraft,baseRefName,headRefOid,statusCheckRollup'])
  match(item.url===pr.url && item.state==='OPEN' && item.isDraft===false && item.baseRefName===pr.base && item.headRefOid===pr.head)
  // This rollup belongs to the PR head in the same response. Do not accept a
  // repository-wide workflow run selected only by its name or branch.
  return (item.statusCheckRollup??[]).map(c=>{
    if(c.headSha)match(c.headSha===pr.head)
    const status=c.context ? c.state : c.status==='COMPLETED'?c.conclusion:undefined
    const pass=status==='SUCCESS'
    const fail=['FAILURE','ERROR','TIMED_OUT','CANCELLED','ACTION_REQUIRED','STALE','STARTUP_FAILURE'].includes(status)
    return {name:c.context??c.name,status:pass?'PASS':fail?'FAIL':'PENDING',
      reference:'https://'+target+'/commit/'+pr.head+'/checks'}
  })
}

function azure(pr,remote,fetch){
  const path=/^https:\/\/dev\.azure\.com\/([\w-]+)\/([^/]+)\/_git\/([^/]+)\/pullrequest\/([1-9]\d*)$/i.exec(pr.url)
  match(path)
  const [,org,projectName,repo,number]=path.map(decodeURIComponent)
  match([projectName,repo].every(s=>!/^[-.]|[/\\\x00-\x1f]/.test(s)))
  const src=/^(?:git@ssh\.dev\.azure\.com(?:-[\w.-]+)?:v3\/|ssh:\/\/git@ssh\.dev\.azure\.com(?:-[\w.-]+)?\/v3\/|https:\/\/(?:[\w.-]+@)?dev\.azure\.com\/)(.+)$/.exec(decodeURIComponent(remote.replace(/\.git$/,'')))
  match(src && src[1].replace('/_git/','/')===org+'/'+projectName+'/'+repo)
  const base='https://dev.azure.com/'+org
  const az=(...args)=>fetch('az',[...args,'--organization',base,'--output','json','--only-show-errors'])
  const live=()=>{
    const item=az('repos','pr','show','--id',number)
    match(String(item.pullRequestId)===number && item.repository?.name===repo && item.repository.project?.name===projectName &&
      item.status==='active' && item.isDraft===false && item.targetRefName==='refs/heads/'+pr.base &&
      item.lastMergeSourceCommit?.commitId===pr.head)
    return item
  }
  const item=live()
  const merge=item.lastMergeCommit?.commitId
  if(item.mergeStatus!=='succeeded' || !/^[a-f0-9]{40}$/.test(merge??''))return []
  // Read the PR's active policy evaluations to avoid accepting an older green
  // build while a newer run is pending on the same branch.
  const policies=az('repos','pr','policy','list','--id',number)
  const checks=[]
  for(const policy of policies){
    const definition=policy.configuration?.settings?.buildDefinitionId
    const id=String(policy.context?.buildId??'')
    if(!definition || policy.configuration.isEnabled===false || policy.status==='notApplicable')continue
    const required=policy.configuration.isBlocking===true
    // A required policy without a matching build cannot disappear from the verdict.
    const pending={required:true,status:'PENDING'}
    if(!id){
      if(required)checks.push(pending)
      continue
    }
    match(/^[1-9]\d*$/.test(id))
    const build=az('pipelines','build','show','--id',id,'--project',projectName)
    match(String(build.id)===id && String(build.definition?.id)===String(definition) &&
      build.repository?.name===repo && build.project?.name===projectName &&
      build.reason==='pullRequest' && build.sourceBranch==='refs/pull/'+number+'/merge')
    // Azure validates a synthetic merge. The exact merge must still be current
    // for this PR's exact source head when results are returned.
    if(build.sourceVersion!==merge || (build.triggerInfo?.['pr.sourceSha'] && build.triggerInfo['pr.sourceSha']!==pr.head)){
      if(required)checks.push(pending)
      continue
    }
    match(typeof build.definition.name==='string' && build.definition.name.trim() && build.definition.name.trim()===build.definition.name)
    const done=build.status==='completed'
    const pass=done && build.result==='succeeded' && policy.status==='approved'
    const fail=done && ['failed','canceled','partiallySucceeded'].includes(build.result)
    checks.push({name:build.definition.name,required,status:pass?'PASS':fail?'FAIL':'PENDING',buildId:id,sourceVersion:merge,
      reference:base+'/'+path[2]+'/_build/results?buildId='+id})
  }
  if(checks.some(c=>c.status!=='PENDING')){
    const again=live()
    match(again.mergeStatus==='succeeded' && again.lastMergeCommit?.commitId===merge)
  }
  return checks
}

export function observeCI(run,kind,expected,remote,fetch=read){
  const {pr}=run
  const names=run.ci?.suites
  match(run.phase==='ci-pending' && run.kind===kind && ['build-feature','fix-bug'].includes(kind) &&
    ['default','pr'].includes(run.scope) && pr && pr.url===expected && pr.base && /^[a-f0-9]{40}$/.test(pr.head) &&
    Array.isArray(names) && (names.length || run.ci?.deploymentOnly===true) && names.every(n=>typeof n==='string' && n.trim()===n && n) && names.length===new Set(names).size)
  const lookup=pr.host==='github'?github(pr,run.root,remote,fetch):
    pr.host==='azure'?azure(pr,remote,fetch):null
  if(!lookup)throw Error('Use the authorized host integration and keep CI pending until verified.')
  // GitHub's rollup does not distinguish optional checks. Until the host
  // confirms required names, never infer that a partial rollup is sufficient.
  if(!names.length && pr.host==='github')return {url:pr.url,base:pr.base,head:pr.head,status:'PENDING',suites:[],
    policyLookup:'Verify required checks on the target branch. Register each with ci-result --required= or record a verified no-build policy.'}
  const required=lookup.filter(result=>result.required)
  if(!names.length && !required.length)return {url:pr.url,base:pr.base,head:pr.head,status:'PENDING',suites:[],
    policyLookup:'No required build identified. Confirm the target policy and PR merge status with the host before recording any result.'}
  const additionalRequired=[...new Set(required.map(r=>r.name).filter(name=>name && !names.includes(name)))]
  const suites=[...names,...additionalRequired].map(name=>{
    const records=lookup.filter(result=>result.name===name)
    return records.length===1?records[0]:{name,status:'PENDING',reference:pr.url}
  })
  const missing=!suites.length || required.some(r=>!r.name)
  const status=suites.some(s=>s.status==='FAIL')?'FAIL':!missing && suites.every(s=>s.status==='PASS')?'PASS':'PENDING'
  return {url:pr.url,base:pr.base,head:pr.head,status,suites,
    ...(additionalRequired.length?{additionalRequired}:{}),...(missing?{unresolvedPolicy:true}:{})}
}

// A project watcher can finish without returning build IDs. Resolve the
// existing PR policies once, then read published runs by exact Azure build URI.
// This lookup neither runs a second watcher nor turns a summary into test proof.
export function azureEvidence(run,observed,fetch=read){
  const {pr}=run
  const path=/^https:\/\/dev\.azure\.com\/([\w-]+)\/([^/]+)\/_git\/[^/]+\/pullrequest\/[1-9]\d*$/.exec(pr.url)
  match(pr.host==='azure' && path && run.phase==='ci-pending' && observed.status==='PASS' &&
    observed.url===pr.url && observed.head===pr.head && observed.base===pr.base &&
    observed.suites.length && observed.suites.every(s=>s.status==='PASS' && /^[1-9]\d*$/.test(s.buildId)))
  const project=decodeURIComponent(path[2])
  match(project && !/^[-.]|[/\\\x00-\x1f]/.test(project))
  const endpoint='https://dev.azure.com/'+path[1]+'/'+encodeURIComponent(project)+'/_apis/test/runs'
  const suites=observed.suites.map(suite=>{
    const query=new URLSearchParams({buildUri:'vstfs:///Build/Build/'+suite.buildId,includeRunDetails:'true','api-version':'7.1'})
    const data=fetch('az',['rest','--method','get','--resource','499b84ac-1321-427f-aa17-267ca6975798',
      '--url',endpoint+'?'+query,'--output','json','--only-show-errors'])
    match(Array.isArray(data?.value) && data.count===data.value.length)
    const testRuns=data.value.map(item=>{
      match(String(item.build?.id)===String(suite.buildId) && Number.isSafeInteger(item.id) && item.id>0)
      const {id,name,state,totalTests,passedTests,notApplicableTests,unanalyzedTests}=item
      return {id,name,state,totalTests,passedTests,notApplicableTests,unanalyzedTests}
    })
    return {...suite,testRuns}
  })
  return {...observed,suites}
}

// Refuse concurrent changes to a checkpoint, including a different session,
// a changed PR or a later repair. A pending result never signs the tester.
export function reconcileObservation(p,initial,observed){
  const release=hold(p,initial.id)
  try{return reconcile(p,initial,observed)}finally{release()}
}
function reconcile(p,initial,observed){
  const run=load(p,initial.id)
  match(run.session===initial.session && run.phase==='ci-pending' && run.updated===initial.updated &&
    run.pr?.head===observed.head && run.pr.url===observed.url && run.pr.base===observed.base)
  if(observed.status==='PENDING'||observed.unresolvedPolicy||!observed.suites.length)
    return {phase:run.phase,observed,postMerge:followup(run)}
  const rows=observed.suites.map(({name,status,reference},i)=>{
    match(typeof name==='string' && !name.startsWith('--') && name.length<=180 && typeof reference==='string' && reference.length<=480 &&
      !/[|\x00-\x1f]/.test(name+reference) && ['PASS','FAIL','PENDING'].includes(status))
    return (i<run.ci.suites.length?'':'--required=')+[name,status,reference].join('|')
  })
  const next=recordCI(p,run,observed.head,observed.url,observed.base,rows,usage(p,run.id))
  const handoff=prHandoff(run,next)
  match(load(p,initial.id).updated===initial.updated)
  save(p,run)
  return {phase:run.phase,...handoff,observed,postMerge:followup(run)}
}

// Look every 30 seconds for up to an hour. The reconcile mode after a finished
// build passes its own shorter pause and keeps its original 30 looks.
export async function watchCI(check,pause=wait,looks=120){
  for(let i=0;i<=looks;i++){
    if(i)await pause(30000)
    const result=check()
    if(result.status!=='PENDING'||result.policyLookup||i===looks)return result
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  try {
    const [kind,id,url,mode,...extra]=process.argv.slice(2)
    const reconcile=mode==='--reconcile'
    match(reconcile?extra.length===2:!extra.length && (!mode || mode==='--evidence'))
    const p=project(process.cwd())
    const initial=load(p,id)
    const head=initial.pr?.head
    if(reconcile)match(initial.session===extra[0] && head===extra[1])
    const check=()=>{
      const run=load(p,id)
      match(run.pr?.head===head && (!reconcile || run.session===initial.session && run.updated===initial.updated))
      return observeCI(run,kind,url,git(p.root,'remote','get-url','origin'))
    }
    const result=reconcile?await watchCI(check,()=>wait(15000),30):mode?check():await watchCI(check)
    const details=mode==='--evidence' && result.status==='PASS' && initial.pr.host==='azure'
    console.log(JSON.stringify(reconcile?reconcileObservation(p,initial,result):details?azureEvidence(initial,result):result))
  } catch {console.error('CI could not be verified. Keep CI pending and check the saved run, account and current PR.');process.exitCode=1}
}
