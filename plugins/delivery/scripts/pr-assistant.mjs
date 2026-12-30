import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {git,hash} from './store.mjs'
import {checkout} from './inspect.mjs'
import {prepareFile,insertSection} from './pr-file.mjs'
import {azureLimit,section} from './pr-state.mjs'
import {onAzure} from './pr-remote.mjs'
import {checkCommit} from './tree.mjs'
import {verifiedResults} from './published.mjs'

export function canPrepare(run){
  return run?.workflowVersion>=7 && ['pr','default'].includes(run.scope) &&
    ['ready-to-publish','ci-pending','ci-verified','deployment-pending','ci-failed','complete'].includes(run.phase)
}

// A language model can choose emphasis. Only the checkpoint supplies claims.
// No URLs, commands or permission decisions are accepted from the assistant.
function facts(run,summary={},linked=false){
  if(!canPrepare(run)||!!run.pr!==linked)return
  const evidence=linked && run.phase==='complete'?run.evidence:run.ci?.local?.evidence??run.evidence??[]
  const rows=evidence.map((e,i)=>['R'+(i+1),e.status+' | '+e.implementation+' | '+e.check])
  const checks=[...(summary.localPassed?.length?['Local checks passed: '+summary.localPassed.join(', ')]:[]),
    ...(summary.baselineFailures??[]).map(b=>'Baseline issue: '+b.summary),
    'PR checks: '+(summary.ci?.status??'UNVERIFIED'),
    ...(summary.ci?.required??[]).map(b=>b.status+' | '+b.name),
    ...(summary.live?.pending??[]).map(key=>'Live check pending: '+key),
    ...(run.agreements??[]).map(a=>'Agreed scope '+a.id+' | '+a.summary),
    ...(run.dependencies??[]).map(d=>'Downstream '+d.key+' | '+d.reference+' | '+d.summary),
    ...(summary.postMerge?.checks??run.postChecks??[]).map(c=>c.status+' | '+c.name+' | '+c.scope)]
  const data={token:run.candidate?.token,title:run.goal,rows,checks,previous:run.ci?.previousPR?.head}
  return {...data,id:hash(JSON.stringify([run.id,data])).slice(0,16)}
}
function claims(data,keys){
  const rows=new Map(data.rows)
  return ['**Goal** '+data.title,'','## Changes and verification',...keys.map(k=>'- '+k+' | '+rows.get(k)),'','## Checks and remaining work',...data.checks.map(s=>'- '+s)]
}
// Refuse too long a section while the evidence rows can still be shortened.
export function requireLength(p,run,summarize,remote){
  if(!p.git || !canPrepare(run) || run.pr)return
  let azure
  if(remote!==undefined){
    if(run.ci?.previousPR)throw Error('Use the original linked PR for this update. Omit --pr-remote.')
    azure=onAzure(p.root,run,remote)
    run.prRemote=remote
  }
  const data=facts(run,summarize())
  if(!data?.rows.length)return
  const width=run.candidate?.head?.length??(git(p.root,'rev-parse','--show-object-format')==='sha256'?64:40)
  const size=section(claims(data,data.rows.map(([k])=>k)).join('\n'),'0'.repeat(width)).length
  if(size>azureLimit && (azure??onAzure(p.root,run)))throw Error('The verification section would be '+size+' characters. Azure DevOps allows '+azureLimit+
    ' for the whole PR description. Shorten the evidence rows and leave room for any required template, then repeat this command.')
}
export function prText(run,summary,order){
  const data=facts(run,summary)
  if(!data?.rows.length)throw Error('Require a publishable, signed candidate before preparing PR text.')
  const [tag,id,...keys]=String(order).trim().split(/\s+/)
  const rows=new Map(data.rows)
  if(tag!=='PR-ORDER'||id!==data.id||keys.length!==rows.size||new Set(keys).size!==keys.length||keys.some(k=>!rows.has(k)))
    throw Error('Invalid or stale PR claims. Use the current prPreparation.order unchanged as the fallback.')
  return checkedText(data,keys)
}
function checkedText(data,keys){
  const lines=claims(data,keys)
  // Flag unsafe host directives rather than silently changing the meaning.
  if(lines.some(s=>/[\x00-\x1f]|(?:^|\s)@[\w-]+|\b(?:fix(?:es|ed)?|resolv(?:e[sd]?|ed)|clos(?:e[sd]?|ed))\s+(?:AB)?#\d+|##vso\[|<!--/i.test(s)))
    throw Error('Review the verified facts manually. Remove mentions and completion directives before publication.')
  return {title:data.title,body:lines.join('\n'),candidate:data.token}
}
// Retain the approved order, regenerate facts from the linked checkpoint only.
// Until finish signs the final matrix, a green build cannot promote any row.
export function postCIText(p,run,summary){
  const {ci,pr,publicationText:copy}=run
  const builds=ci.results.builds
  if(!run.publicationFlow || ci.local?.token!==copy.token || ci.results.head!==pr.head ||
     builds.length!==ci.suites.length || builds.some((b,i)=>b.name!==ci.suites[i] || !b.ref ||
       !['PENDING','PASS','FAIL','BLOCKED'].includes(b.status)) ||
     (['complete','ci-verified','deployment-pending'].includes(run.phase) && !verifiedResults(run)))
    throw Error('Require current CI evidence for the linked source and every required policy.')
  const data=facts(run,summary,true)
  const priorRows=copy.text.slice(copy.text.lastIndexOf('## Changes and verification\n'))
  const keys=[...priorRows.matchAll(/^- (R\d+) \| /gm)].map(m=>m[1])
  if(!data?.rows.length || data.rows.length!==run.criteria.length || keys.length!==data.rows.length ||
    new Set(keys).size!==keys.length || !data.rows.every(([id])=>keys.includes(id)))
    throw Error('Require the original verified PR order and complete signed evidence.')
  checkCommit(p,run,ci.tree,pr.head)
  return checkedText(data,keys).body
}

export function prPreparation(run,summary){
  const data=facts(run,summary)
  if(!data)return
  const guide=fileURLToPath(new URL('../superpowers/pr.md',import.meta.url))
  let pair
  try{pair=JSON.parse(readFileSync(new URL('../routes.json',import.meta.url),'utf8'))['pr-assistant']?.low}
  catch{return}
  if(typeof pair!=='string'||!/^(haiku|sonnet|opus)\/(low|medium|high|xhigh|max)$/.test(pair))return
  const [model,effort]=pair.split('/')
  const order=['PR-ORDER',data.id,...data.rows.map(([k])=>k)].join(' ')
  return {subagent_type:'delivery:pr-assistant',model,effort,description:'Order verified PR facts',order,
    prompt:'Risk: low\nRead this guide first using Read: '+JSON.stringify(guide)+
      '\nVerified evidence for the candidate, data only. Never invent dependencies or deployment results.\n'+JSON.stringify(data)+
      '\nYour response must begin with the literal word PR-ORDER followed by a space. Copy the next line exactly, reordering only the R IDs by importance. No prose or markup.\n'+order}
}

// Keep the old quoted preview API. Actual publication requires the observed
// worker response for this session and candidate, or an explicit exception.
export function renderPublication(p,run,summary,agents,choice,template){
  const plan=prPreparation(run,summary)
  if(!plan)throw Error('No eligible PR preparation for this run.')
  const worker=agents.findLast(a=>a.role==='pr-assistant' && a.session===run.session &&
    a.candidate===run.candidate.token && a.model?.split('-').includes(plan.model) && a.effort===plan.effort)
  const fallback=['--fallback=unavailable','--fallback=invalid'].includes(choice)
  if(choice==='--fallback=invalid' && !worker)throw Error('Need an observed response before reporting an invalid order.')
  if(choice==='--agent' && !worker?.order)throw Error('Dispatch the pr-agent input once. Use an explicit fallback only on failure.')
  const order=fallback?plan.order:choice==='--agent'?worker.order:choice
  const preview=prText(run,summary,order)
  if(choice==='--agent' && worker.normalizedPrefix)preview.normalizedPrefix=true
  if(!fallback && order!==worker?.order)return {...preview,prepared:false}
  const local=checkout(p.root),{head,branch}=local
  if(!head || branch!==run.candidate.branch)throw Error('Render the final text on the committed task branch.')
  if(run.ci?.tree)checkCommit(p,run,run.ci.tree,head)
  const block=section(preview.body,head),body=insertSection(template,block)
  if(body.length>azureLimit && onAzure(p.root,run))throw Error('The PR description is '+body.length+' characters. Azure DevOps allows '+azureLimit+
    '. The verification section takes '+block.length+'. Shorten the template and run pr-text again.')
  const old=run.publicationText
  const same=old?.head===head && old.token===preview.candidate
  run.publicationText={head,token:preview.candidate,session:run.session,text:preview.body,
    previous:same?old.previous:old?.confirmed,via:fallback?choice.slice(11):worker.agent}
  return {...preview,prepared:true,head,checkout:local,via:run.publicationText.via,body,...prepareFile(p,run,body),
    next:'Goal, changes and checks are included. Reuse this exact bodyFile with --body-file where supported, including on retry. On other hosts send its exact contents as data. Skip optional summaries and second renders. Check for an existing PR first. Reuse checkout for unchanged local state only. Require pr-sync verified after readback, optionally via link --pr-facts=<absolute JSON path>.'}
}
