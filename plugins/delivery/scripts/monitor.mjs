// A watcher owns a short-lived local lease, never the delivery checkpoint.
// Attempts have distinct filenames. Exclusive creation makes duplicate hooks,
// concurrent retries and the manual fallback compete for the same lease.
import {randomBytes} from 'node:crypto'
import {join} from 'node:path'
import {linkSync,lstatSync,readdirSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs'
import {hash,load} from './store.mjs'

function ticketEligible(run){
  return run.tickets?.some(t=>(t.access==='both'||t.access==='close-only') &&
    (!run.ticketScope || run.ticketScope.includes(t.url)) && !['terminal','blocked','transition'].includes(t.action))
}

export function monitorAdvice(run){
  if(!ticketEligible(run))return 'No eligible tickets. Skip monitor commands and polling. No watcher will start.'
  if(run.monitor==='manual'||run.monitor==='native')return 'Retain '+run.monitor+' monitoring. No additional monitor command.'
  return 'If monitoring is disabled or unavailable append --monitor=manual to link. For verified native coverage append --monitor=native. Otherwise keep the existing policy. No separate monitor setup or polling.'
}

// Link can suppress automatic observation. It cannot enable it or rearm a lease.
export function linkOptions(options){
  let snapshot,monitor
  for(const option of options){
    if(!snapshot && /^--pr-facts=\/[^\x00-\x1f]+$/.test(option))snapshot=option.slice(11)
    else if(!monitor && /^--monitor=(manual|native)$/.test(option))monitor=option.slice(10)
    else throw Error('Use one --pr-facts=<absolute path> and at most one --monitor=manual or --monitor=native on link.')
  }
  return {snapshot,monitor}
}

function eligible(run){
  if(run.mergedAt || run.merge)return 'synced'
  const post=['ci-verified','deployment-pending'].includes(run.phase) && run.postChecks?.length && run.ci?.results?.head===run.pr?.head
  if(!run.pr || run.scope==='local' || (!post && run.phase!=='complete') ||
     !['build-feature','fix-bug'].includes(run.kind) ||
     !ticketEligible(run))return 'inactive'
  if(!['github','azure'].includes(run.pr.host))return 'unsupported'
  if(run.monitor==='native')return 'native'
  if((run.monitor??'auto')!=='auto' || post && run.monitor!=='auto')return 'manual'
}

function name(run){
  const {url,base,head}=run.pr
  return 'merge-'+hash(JSON.stringify([run.id,run.kind,url,base,head]))+'-'
}

function latest(p,run){
  const prefix=name(run)
  let attempt=0
  for(const entry of readdirSync(p.dir)){
    const n=entry.slice(prefix.length)
    if(entry.startsWith(prefix) && /^[1-9]\d{0,8}$/.test(n))attempt=Math.max(attempt,Number(n))
  }
  if(!attempt)return {attempt,status:'awaiting-hook'}
  const path=join(p.dir,prefix+attempt)
  const stat=lstatSync(path)
  if(!stat.isFile() || stat.size>1024)throw Error('Invalid watcher state')
  const record=JSON.parse(readFileSync(path,'utf8'))
  let {status,startedAt,updatedAt}=record
  if(!['watching','merged','ended','timeout','cancelled','error'].includes(status) ||
     !Number.isFinite(Date.parse(startedAt)) || !Number.isFinite(Date.parse(updatedAt)))throw Error('Invalid watcher state')
  // A hard-killed async hook leaves a stale lease. Only an explicit retry
  // may reclaim it, after the normal interval plus the host lookup timeout.
  if(status==='watching' && Date.now()-Date.parse(updatedAt)>180000)status='expired'
  return {attempt,status,startedAt,updatedAt}
}

export function monitorStatus(p,run){
  const status=eligible(run)
  if(status)return {status}
  try{return latest(p,run)}catch{return {status:'error'}}
}

export async function monitor(p,run,retry,observe){
  if(eligible(run))return
  const previous=latest(p,run)
  if(previous.status!=='awaiting-hook' && !(retry && ['timeout','cancelled','expired','error'].includes(previous.status)))return
  const attempt=previous.attempt+1
  const path=join(p.dir,name(run)+attempt)
  const startedAt=new Date().toISOString()
  function record(status,first=false){
    const target=path+'.'+randomBytes(8).toString('hex')
    writeFileSync(target,JSON.stringify({startedAt,updatedAt:new Date().toISOString(),status}),{flag:'wx',mode:0o600})
    if(first){
      try{linkSync(target,path)}finally{unlinkSync(target)}
    }else renameSync(target,path)
  }
  try{record('watching',true)}catch(error){
    if(error.code==='EEXIST')return
    throw error
  }
  const current=()=>{
    const live=load(p,run.id)
    const state=latest(p,run)
    if(!eligible(live) && name(live)===name(run) && live.session===run.session &&
       (live.syncSession??live.session)===(run.syncSession??run.session) && state.attempt===attempt && state.status==='watching')return live
  }
  let status
  try{
    const result=await observe(()=>{
      const live=current()
      if(live)record('watching')
      return live
    })
    status=!current()?'cancelled':result.merged?'merged':result.pending?'timeout':'ended'
  }catch{
    try{status=current()?'error':'cancelled'}catch{status='error'}
  }
  record(status)
  return status
}
