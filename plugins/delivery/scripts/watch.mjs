// Read-only PR observation for a live Claude session. No external writes,
// persistent services, dynamic executable names or shell evaluation.
import {githubCLI} from './github.mjs'
import {execFileSync} from 'node:child_process'
import {setTimeout as wait} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'
import {git,load,project} from './store.mjs'
import {sync} from './lifecycle.mjs'
import {monitor} from './monitor.mjs'

function requireMatch(ok) {
  if(!ok) throw Error('Check the account, trusted remote and PR identity before retrying')
}
function read(cmd,args) {
  try {
    return JSON.parse(execFileSync(cmd,args,{timeout:25000,encoding:'utf8',stdio:['ignore','pipe','pipe']}))
  } catch {
    throw Error('PR lookup unavailable. Check the authorized integration and reconcile on merge.')
  }
}
export function lookup(run,kind,expected,remote,fetch=read) {
  const {pr}=sync(run,kind)
  requireMatch(pr.url===expected && (!run.pr.host || pr.host===run.pr.host))
  const parts=new URL(pr.url).pathname.slice(1).split('/').map(decodeURIComponent)
  const number=parts.at(-1)
  let state,base,head,merge,when,open
  if(pr.host==='github') {
    const [owner,repo]=parts
    const cli=githubCLI(remote,run.root,owner,repo)
    requireMatch(cli)
    const item=fetch(cli,['pr','view',number,'--repo','github.com/'+owner+'/'+repo,
      '--json','url,state,baseRefName,headRefOid,mergedAt,mergeCommit'])
    requireMatch(item.url===pr.url)
    state=item.state
    base=item.baseRefName
    head=item.headRefOid
    when=item.mergedAt
    merge=item.mergeCommit?.oid
    open=state==='OPEN'
  } else if(pr.host==='azure') {
    const [org,projectName,,repo]=parts
    requireMatch(/^[a-zA-Z0-9][\w-]*$/.test(org) &&
      [projectName,repo].every(part=>part && !/[/\\\x00-\x1f]/.test(part)))
    const path=org+'/'+projectName+'/'+repo
    const configured=decodeURIComponent(remote.replace(/\.git$/,''))
    const source=/^(?:git@ssh\.dev\.azure\.com(?:-[\w.-]+)?:v3\/|ssh:\/\/git@ssh\.dev\.azure\.com(?:-[\w.-]+)?\/v3\/|https:\/\/(?:[\w.-]+@)?dev\.azure\.com\/)(.+)$/.exec(configured)
    requireMatch(source && source[1].replace('/_git/','/')===path)
    const item=fetch('az',['repos','pr','show','--id',number,'--organization','https://dev.azure.com/'+org,
      '--output','json','--only-show-errors'])
    requireMatch(String(item.pullRequestId)===number && item.repository?.name===repo &&
      item.repository.project?.name===projectName)
    state=item.status
    base=item.targetRefName?.replace(/^refs\/heads\//,'')
    head=item.lastMergeSourceCommit?.commitId
    when=item.closedDate
    merge=item.lastMergeCommit?.commitId
    open=state==='active'
  } else throw Error('Use the host integration for this PR')
  const result=sync(run,kind,pr.url,base,head,state,merge)
  if(!result.merged) return {merged:false,open}
  if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(when) ||
     !Number.isFinite(Date.parse(when)) || Date.parse(when)>Date.now()+60000)throw Error('Missing merge timestamp')
  // This is an observation only. A fresh sync must release any tickets.
  return {merged:true,open:false,merge,mergedAt:new Date(when).toISOString()}
}

export async function watch(check,pause=wait) {
  const deadline=Date.now()+3600000
  for(let i=0;i<=30;i++) {
    if(i){
      if(Date.now()>=deadline)break
      await pause(Math.min(120000,deadline-Date.now()))
    }
    const result=check()
    if(!result.open)return result
  }
  return {merged:false,pending:true}
}

export function watchRun(p,run,retry=false,fetch=read,pause=wait){
  return monitor(p,run,retry,current=>watch(()=>{
    const live=current()
    if(!live)return {open:false}
    return lookup(live,run.kind,run.pr.url,git(p.root,'remote','get-url','origin'),fetch)
  },pause))
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const [kind,id,url]=process.argv.slice(2)
    const p=project(process.cwd())
    const run=load(p,id)
    requireMatch(kind===run.kind && run.pr?.url===url)
    const status=await watchRun(p,run,true)
    console.log(JSON.stringify({status:status??'not-started',merged:status==='merged',next:'Verify the PR again with sync.'}))
    if(status==='error')process.exitCode=1
  } catch { console.error('Merge observation unavailable. Verify the PR with sync.');process.exitCode=1 }
}
