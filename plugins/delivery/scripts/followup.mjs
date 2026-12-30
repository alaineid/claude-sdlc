// Keep the acceptance decision immutable. Later checks have their own identity,
// revision, observations and history, including failures and explicit retries.
import {randomBytes} from 'node:crypto'
import {pendingReceipts} from './acceptance.mjs'
import {verifiedResults} from './published.mjs'

function check(ok,message){if(!ok)throw Error(message)}
function short(s,max=500){
  check(typeof s==='string' && s.trim() && s.length<=max && !/[\x00-\x1f]/.test(s),'Supply a short single-line observation')
  return s.trim()
}
export function sessionOption(run,args){
  let session=run.session
  if(args.at(-1)?.startsWith('--session='))session=args.pop().slice(10)
  check(/^[\w-]{8,128}$/.test(session),'Expected --session=<Claude session ID>')
  if(run.syncSession && session!==run.syncSession)delete run.release
  run.syncSession=session
  return session
}

function current(run){
  const map=new Map()
  for(const item of run.postChecks??[])map.set(item.name,item)
  return [...map.values()]
}

export function pending(run,head=run.pr?.head,merge=run.merge){
  return [...(run.postRequest?['unmapped request']:[]),...current(run).filter(item=>
    item.status!=='PASS' || !head || !merge || item.merge!==merge || item.head!==head).map(item=>item.name)]
}

export function followup(run){
  if(!run.postRequest && !run.postChecks?.length)return
  const checks=current(run)
  const missing=pending(run)
  const status=checks.some(c=>c.status==='FAIL')?'FAIL':missing.length?'PENDING':'PASS'
  const record=run.mergedAt && run.merge && run.pr?.head && checks.some(c=>c.status==='PENDING')?
    'Record each observed outcome immediately, including FAIL before asking to repair. Leave unrun checks PENDING. '+
    'Use postresult '+run.id+' '+run.kind+' <attempt> '+run.pr.head+' '+run.merge+
    ' <PASS|FAIL|BLOCKED|SKIP> <reference> <observation> --session='+(run.syncSession??run.session)+
    ' with the matching attempt from checks. Retry only with a fresh postcheck --retry.':undefined
  return {status,missing,checks,record,head:run.pr?.head,merge:run.merge,mergedAt:run.mergedAt}
}

// A coordinator's post-merge observations never sign a tester verdict, waive a
// gate or undo an approved deferral. Show both provenance and latest results.
export function currentEvidence(run){
  if(!run.postChecks?.length)return run.evidence
  const checks=current(run)
  return run.evidence?.map((row,i)=>{
    const relevant=checks.filter(c=>c.rows.includes('R'+(i+1)))
    if(!relevant.length)return row
    const status=relevant.some(c=>c.status==='FAIL')?'FAIL':relevant.every(c=>c.status==='PASS')?'PASS':'PENDING'
    const check=relevant.map(c=>[c.name,c.status,c.reference,c.observed??c.scope].filter(Boolean).join(' ')).join(' / ')
    const atCompletion=row.atCompletion??{status:row.status,check:row.check}
    return {...row,status:atCompletion.status==='PASS'?status:atCompletion.status,check,atCompletion}
  })
}

export function planCheck(run,kind,[name,keys,scope,...options]){
  const negative=options[0]==='--expect-rejection'
  if(negative)options.shift()
  const [retry,...more]=options
  check(run.kind===kind && run.scope!=='local' && run.workflowVersion>=3,'Expected a matching publishable delivery run')
  check(/^[a-zA-Z][\w.-]{0,63}$/.test(name??'') && !more.length && (!retry||retry==='--retry'),
    'Use postcheck <id> <kind> <name> R1,R2 <scope> [--expect-rejection] [--retry]')
  const rows=(keys??'').split(',')
  check(new Set(rows).size===rows.length && rows.every(k=>/^R[1-9]\d*$/.test(k) && run.criteria[Number(k.slice(1))-1]),
    'Map the check to existing R numbers')
  scope=short(scope)
  const prior=current(run).find(c=>c.name===name)
  if(prior){
    check(prior.rows.join(',')===keys && prior.scope===scope && !!prior.expectRejection===negative,'Changed follow-up scope. Use a separate check name.')
    if(prior.status==='PENDING'){delete run.release;delete run.postRequest;return prior}
    check(retry==='--retry','Use --retry to open another attempt without losing the previous result')
  }else check(!retry,'No earlier check to retry')
  delete run.release
  delete run.postRequest
  const item={name,rows,scope,expectRejection:negative||undefined,attempt:randomBytes(6).toString('hex'),status:'PENDING',requestedAt:new Date().toISOString()}
  run.postChecks??=[]
  run.postChecks.push(item)
  if(run.evidence)run.evidence=currentEvidence(run)
  return item
}

export function recordResult(run,kind,[attempt,head,merge,status,ref,result,...extra]){
  check(run.kind===kind && ['ci-verified','deployment-pending','complete'].includes(run.phase) && run.pr && run.mergedAt &&
    run.pr.head===head && run.merge===merge && merge,'Verify the exact PR source and merge with a timestamped sync first')
  const item=current(run).find(c=>c.attempt===attempt)
  check(item && item.status==='PENDING','Unknown, superseded or finished attempt. Use postcheck --retry for a new run.')
  check(!extra.length && ['PASS','FAIL','BLOCKED','SKIP'].includes(status),'Expected PASS, FAIL, BLOCKED or SKIP with a reference and observation')
  const reference=short(ref,200),observed=short(result)
  // Preserve the exact observation. Only a predeclared negative control
  // may describe an expected refusal. Never strip other failure signals.
  const rejection=item.expectRejection && !/\b(?:not|never|no)\s+(?:rejected|rejection|refused|denied)\b/i.test(observed) &&
    /\b(?:rejected|rejection|refused|denied)\b/i.test(observed) &&
    /\b(?:never (?:ran|started)|unchanged|remained empty|did not run|no (?:writes|changes|deployment|resources))\b/i.test(observed)
  check(status!=='PASS'||!item.expectRejection||rejection,'An expected refusal needs rejection and no-action evidence.')
  const evaluated=rejection?observed.replace(/\b(?:stage|step|operation|request|deployment|approval|access|connection) failed as expected\b/i,'expected rejection'):observed
  check(status!=='PASS' || !/^(?:ok|pass(?:ed)?|unknown|none|n\/a|tbd|\?+)$|\b(?:not (?:yet )?(?:run|tested|verified|executed)|skipped|blocked|pending|untested|failed|failures?)\b/i.test(evaluated.replace(/\b(?:0|zero|no) (?:failed|skipped|failures?)\b/gi,'')),
    'PASS needs a concrete observation from the executed check')
  delete run.release
  Object.assign(item,{status,head,merge,reference,observed,recordedAt:new Date().toISOString()})
  if(run.evidence)run.evidence=currentEvidence(run)
  return item
}

export function earlyChecks(run){
  const latest=current(run)
  // Pending is eligible only for a first attempt. A retry may not hide a
  // previous failure, and a PASS must belong to the verified merge.
  return !run.postRequest && latest.some(c=>c.status==='PENDING') &&
    (run.phase==='complete' && (!run.ci || run.ci.localRepair) || verifiedResults(run)) &&
    latest.every(c=>c.status==='PENDING'?run.postChecks.find(item=>item.name===c.name)===c:
      c.status==='PASS' && !!run.merge && c.head===run.pr.head && c.merge===run.merge)
}

// Normal sync observes only. A separate explicit release requires fresh facts
// on the exact same PR, a timestamp, completed acceptance and no open checks.
// A ticket registered with --on-merge may move first, while its planned checks
// are still waiting. A failed, blocked or skipped check always holds it.
export function reconcile(run,kind,args,sync){
  delete run.release
  const session=sessionOption(run,args)
  const release=args.at(-1)==='--release'
  if(release)args.pop()
  check([0,4,5,6].includes(args.length),'Expected PR URL, target, source SHA, status, merge SHA and timestamp')
  const result=sync(run,kind,...args.slice(0,5))
  const {tickets,projectTargets,...facts}=result
  const timed=result.merged && args.length===6
  if(timed){
    const when=Date.parse(args[5])
    check(/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(args[5]) && Number.isFinite(when) &&
      when<=Date.now()+60000,'Expected the verified ISO merge timestamp')
    check(!run.mergedAt || (Date.parse(run.mergedAt)===when && run.merge===result.merge),'Merge evidence changed')
    run.mergedAt=new Date(when).toISOString()
    run.merge=result.merge
    if(run.publicationText)delete run.publicationText.payload
  }
  const open=pending(run)
  const receipts=pendingReceipts(run)
  const early=!!tickets?.length && earlyChecks(run)
  const blocked=!timed?'Verify fresh merge facts and timestamp':!early && open.length?'Pending post-merge checks: '+open.join(', '):
    receipts.length?'Missing receipts for '+receipts.map(item=>item.key+' '+item.destination).join(', '):
    !early && run.phase!=='complete'?'Complete independent verification first':!release?'Recheck the host and use --release before any transition':undefined
  if(blocked)return {...facts,tickets:[],blocked,postMerge:followup(run)}
  run.release={session,head:run.pr.head,merge:run.merge,tickets,at:new Date().toISOString(),...(early?{early:true}:{})}
  return {...facts,tickets,projectTargets,...(early?{early:true}:{}),postMerge:followup(run),releasedAt:run.release.at}
}
