import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {project,load,save} from '../plugins/delivery/scripts/store.mjs'
import {monitorStatus} from '../plugins/delivery/scripts/monitor.mjs'
import {lookup,watchRun} from '../plugins/delivery/scripts/watch.mjs'
import {mergeWatch} from '../plugins/delivery/hooks/merge-watch.mjs'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const head='a'.repeat(40),merge='b'.repeat(40),base='main',id='abcd012345'
const when='2026-12-28T05:04:54.223120+00:00'
const remote='git@ssh.dev.azure.com-work:v3/example/Board%20One/project'
const url='https://dev.azure.com/example/Board%20One/_git/project/pullrequest/1963'
const ticket='https://dev.azure.com/example/Board%20One/_workitems/edit/2072'
const pr={url,base,head,host:'azure'}
const merged={pullRequestId:1963,status:'completed',closedDate:when,repository:{project:{name:'Board One'},name:'project'},
  targetRefName:'refs/heads/main',lastMergeSourceCommit:{commitId:head},lastMergeCommit:{commitId:merge}}
const open={...merged,status:'active'}
const session='current-session'
const fixture=(t,kind='build-feature')=>{
  const cwd=mkdtempSync(join(tmpdir(),'delivery-watch '))
  t.after(()=>rmSync(cwd,{force:true,recursive:true}))
  const git=(...args)=>execFileSync('git',args,{cwd})
  git('init','-q','-b','topic')
  git('remote','add','origin',remote)
  const p=project(cwd)
  const run={id,root:p.root,kind,session,phase:'complete',pr,scope:'default',workflowVersion:7,
    tickets:[{url:ticket,access:'both',action:'preserve'}],ticketScope:[ticket]}
  const persist=(extra={})=>save(p,Object.assign(run,extra))
  persist()
  const status=()=>monitorStatus(p,load(p,id)).status
  const event=(op='link',sid=session)=>{
    const params={link:url+' main '+head,finish:head+" reviewer,tester 'PASS|file|checked'",monitor:'auto --session='+sid}
    const extra=op==='link'?pr:op==='monitor'?{monitor:'auto'}:{}
    return {hook_event_name:'PostToolUse',session_id:sid,tool_name:'Bash',cwd,
      tool_input:{command:'node "'+root+'scripts/run.mjs" '+op+' '+id+' '+params[op]},
      tool_response:{stdout:JSON.stringify({id,phase:run.phase,...extra}),stderr:'',interrupted:false}}
  }
  return {cwd,p,run,persist,status,event}
}

for(const kind of ['build-feature','fix-bug'])test(kind+' automatically watches local links and accepted CI heads once, waking for fresh sync only',async t=>{
  for(const op of ['link','finish']){
    const {run,persist,event,status,p}=fixture(t,kind)
    if(op==='finish')persist({ci:{results:{head}}})
    const commands=[]
    const fetch=(cmd,args)=>{
      commands.push([cmd,...args])
      return commands.length===1?open:merged
    }
    const before=readFileSync(join(p.dir,id+'.json'),'utf8')
    const message=await mergeWatch(event(op),fetch,async ms=>{
      assert.equal(ms,120000)
      assert.equal(status(),'watching')
      assert.equal(await mergeWatch(event(op),fetch),undefined)
      assert.equal(await watchRun(p,run,true,fetch),undefined)
    })
    assert.match(message,new RegExp('/'+kind+' --sync '+id))
    assert.match(message,/pending checks/)
    assert.doesNotMatch(message,/2072|1963/)
    assert.equal(await mergeWatch(event(op),fetch),undefined)
    assert.equal(status(),'merged')
    assert.equal(commands.length,2)
    for(const args of commands)assert.deepEqual(args.slice(0,8),['az','repos','pr','show','--id','1963','--organization','https://dev.azure.com/example'])
    assert.equal(readFileSync(join(p.dir,id+'.json'),'utf8'),before)
  }
})

test('ignore unrelated or forged commands, stale replies and unsuccessful calls',async t=>{
  const {event,status}=fixture(t)
  const e=event()
  const fetch=()=>merged
  const bad=[{tool_name:'Read'},{agent_id:'child'},{session_id:'wrong'},{agent_type:'delivery:developer'},
    {hook_event_name:'PostToolUseFailure'},{tool_response:{...e.tool_response,exitCode:1}},
    {tool_response:{...e.tool_response,interrupted:true}},{tool_response:{stdout:'not json'}},
    {tool_response:{stdout:JSON.stringify({...pr,id,phase:'ci-pending'})}}]
  for(const patch of bad)assert.equal(await mergeWatch({...e,...patch},fetch),undefined)
  const cmd=e.tool_input.command
  for(const command of ['echo '+cmd,cmd+'; true',cmd+' && ls',cmd.replace(root,'/elsewhere/'),
    cmd.replace('1963','22'),cmd.replace(head,merge),cmd.replace('link','report')])
    assert.equal(await mergeWatch({...e,tool_input:{command}},fetch),undefined)
  assert.equal(status(),'awaiting-hook')
})

test('opt-outs, pending CI, synced, ineligible and untracked runs never access the host',async t=>{
  const {run,persist,event}=fixture(t)
  const initial={...run}
  let n=0
  for(const patch of [{monitor:'native'},{monitor:'manual'},{phase:'ci-pending'},{phase:'ci-verified'},
    {mergedAt:when},{scope:'local'},{ticketScope:[]},{tickets:[]},
    ...['start-only','read-only'].map(access=>({tickets:[{...run.tickets[0],access}]}))]){
    persist({...initial,monitor:undefined,mergedAt:undefined,...patch})
    await mergeWatch(event(),()=>{n++;return merged})
  }
  assert.equal(n,0)
})

test('a synced or stale run cancels its monitor before another lookup and without waking',async t=>{
  for(const change of [{mergedAt:when},{monitor:'manual'},{pr:{...pr,head:merge}},{syncSession:'other-session'}]){
    const {event,persist}=fixture(t)
    let n=0
    const response=await mergeWatch(event(),()=>++n===1?open:merged,()=>persist(change))
    assert.equal(response,undefined)
    assert.equal(n,1)
  }
})

test('bounded timeout, explicit retry and recovery from a killed watcher',async t=>{
  const {event,persist,status,p}=fixture(t)
  let count=0
  const message=await mergeWatch(event(),()=>{count++;return open},()=>{})
  assert.match(message,/timed out/)
  assert.equal(count,31)
  assert.equal(status(),'timeout')
  assert.equal(await mergeWatch(event(),()=>merged),undefined)
  const path=join(p.dir,readdirSync(p.dir).find(n=>n.startsWith('merge-')))
  writeFileSync(path,JSON.stringify({startedAt:when,updatedAt:'2000-01-01T00:00:00Z',status:'watching'}))
  assert.equal(status(),'expired')
  persist({monitor:'auto',syncSession:'new-session'})
  assert.match(await mergeWatch(event('monitor','new-session'),()=>merged),/fresh sync/)
  assert.equal(status(),'merged')
})

test('an Azure alias must still match the exact organization, project, repository and head',t=>{
  const {run}=fixture(t)
  const ok=lookup(run,run.kind,url,remote,()=>merged)
  assert.equal(ok.mergedAt,'2026-12-28T05:04:54.223Z')
  assert.equal(ok.tickets,undefined)
  for(const patch of [{closedDate:'yesterday'},{closedDate:null},{closedDate:'2999-01-01T12:34:56Z'},
    {lastMergeSourceCommit:{commitId:merge}},{targetRefName:'refs/heads/dev'},{lastMergeCommit:null}])
    assert.throws(()=>lookup(run,run.kind,url,remote,()=>({...merged,...patch})))
  let n=0
  for(const wrong of [remote.replace('example','other'),remote+'2',remote.replace('One','Other'),remote.replace('-work','.evil')])
    assert.throws(()=>lookup(run,run.kind,url,wrong,()=>{n++;return merged}))
  assert.equal(n,0)
})

test('the live PostToolUse entry point returns exit 2 with a sanitized wakeup, without a network call',t=>{
  const {cwd,event}=fixture(t,'fix-bug')
  const fake=join(cwd,'az')
  writeFileSync(fake,'#!'+process.execPath+'\nconsole.log('+JSON.stringify(JSON.stringify({...merged,description:'HOST TEXT'}))+')\n',{mode:0o700})
  const result=spawnSync(process.execPath,[root+'hooks/merge-watch.mjs'],{cwd,input:JSON.stringify(event()),encoding:'utf8',
    env:{HOME:cwd,PATH:cwd+':/usr/bin:/bin'}})
  assert.equal(result.status,2,result.stderr)
  assert.match(result.stderr,/fix-bug --sync abcd012345/)
  assert.doesNotMatch(result.stderr,/HOST TEXT/)
})

test('merge-dependent checks can explicitly observe a verified build in a resumed session without releasing tickets',async t=>{
  const {persist,status,event}=fixture(t)
  const resumed='continuation-session'
  const active={phase:'ci-verified',ci:{results:{head}},postChecks:[{name:'checks',status:'PENDING'}],monitor:'auto',syncSession:resumed}
  for(const patch of [{postChecks:[]},{phase:'ci-pending'},{ci:{results:{head:merge}}}]){
    persist({...active,...patch})
    assert.equal(await mergeWatch(event('monitor',resumed),()=>merged),undefined)
    assert.equal(status(),'inactive')
  }
  persist(active)
  assert.equal(await mergeWatch(event('monitor','other-session'),()=>merged),undefined)
  assert.equal(await mergeWatch(event('finish'),()=>merged),undefined)
  assert.equal(status(),'awaiting-hook')
  const msg=await mergeWatch(event('monitor',resumed),()=>merged)
  assert.match(msg,/fresh sync evidence/)
  assert.equal(status(),'merged')
})

test('changing identity, host errors and unmerged closure return safe fallback instructions',async t=>{
  for(const read of [()=>({...merged,lastMergeSourceCommit:{commitId:merge}}),
      ()=>{throw Error('sensitive details')},()=>({...merged,status:'abandoned'})]){
    const {event,status}=fixture(t)
    const result=await mergeWatch(event(),read)
    assert.match(result,/Leave tickets unchanged/)
    assert.doesNotMatch(result,/sensitive details/)
    assert.ok(['error','ended'].includes(status()))
  }
})

for(const kind of ['build-feature','fix-bug'])test(kind+' recognizes verified combined links once and respects watch opt-outs',async t=>{
  const {persist,event,status}=fixture(t,kind)
  persist({publicationText:{head,confirmed:'verified'}})
  const e=event()
  const linked=JSON.parse(e.tool_response.stdout)
  const combined=(mode='',patch={})=>({...e,
    tool_input:{command:e.tool_input.command+' "--pr-facts=/tmp/PR facts.json"'+mode},
    tool_response:{stdout:JSON.stringify({...linked,prSync:{url,head,base,status:'verified',...patch}})}})
  let lookups=0
  const fetch=()=>{lookups++;return merged}
  for(const bad of [combined(' --monitor=native'),combined(' --monitor=manual'),combined(' --monitor=auto'),
      combined('',{status:'manual'}),combined('',{head:merge}),combined(' --invalid')])
    assert.equal(await mergeWatch(bad,fetch),undefined)
  assert.equal(lookups,0)
  assert.match(await mergeWatch(combined(),fetch),/--sync/)
  assert.equal(await mergeWatch(combined(),fetch),undefined)
  assert.equal(status(),'merged')
  assert.equal(lookups,1)
})
