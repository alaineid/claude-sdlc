import './github-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {link,ready,sync,track} from '../plugins/delivery/scripts/lifecycle.mjs'
import {lookup,watch} from '../plugins/delivery/scripts/watch.mjs'

const ticket='https://dev.azure.com/acme/Example%20Board/_workitems/edit/41'
const jira='https://example.atlassian.net/browse/'
const gh='https://github.com/sample-user/example/pull/45'
const az='https://dev.azure.com/acme/Example%20Board/_git/example/pullrequest/78'
const gl='https://gitlab.com/acme/example/-/merge_requests/1'
const head='a'.repeat(40),merge='b'.repeat(40),base='main'
const githubRemote='git@github.com:sample-user/example.git'
const azureRemote='git@ssh.dev.azure.com:v3/acme/Example%20Board/example'
const when='2026-12-26T00:01:00Z'

function handoff(url) {
  const run={kind:'build-feature',scope:'pr',phase:'complete',root:'/tmp/example'}
  track(run,ticket,'InProgress')
  track(run,jira+'DEMO-21','InProgress')
  track(run,jira+'OPS-22','Proposed','--access=read-only')
  link(run,url,base,head)
  return run
}

test('start selects a valid work state, verifies readback and preserves advanced stages',()=>{
  for(const target of ['Active','In Progress','Doing','Committed','Engineering']) {
    const run={}
    assert.equal(track(run,ticket,'Proposed',target).target,target)
    assert.throws(()=>ready(run),/Verify/)
    assert.equal(track(run,ticket,'InProgress').action,'preserve')
    assert.equal(track(run,ticket,'Resolved').action,'preserve')
    assert.equal(run.tickets.length,1)
    ready(run)
  }
  assert.equal(track({},ticket,'Proposed','Review','Active').target,'Active')
  for(const choices of [[],['Active','Doing'],['QA','Review']])
    assert.equal(track({},ticket,'Proposed',...choices).action,'blocked')
  for(const category of ['Completed','Removed','Unknown']){
    const run={}
    assert.equal(track(run,ticket,category).afterMerge,false)
    assert.throws(()=>ready(run),/Verify/)
  }
})

test('Jira applies the same lifecycle across projects, including custom start states',()=>{
  for(const key of ['DEMO-1','DEMOX-2','OPS-3','APP42-42']){
    const run={}
    const result=track(run,jira+key,'Proposed','En desarrollo')
    assert.equal(result.action,'transition')
    assert.equal(result.target,'En desarrollo')
    assert.throws(()=>ready(run),/Verify/)
    assert.equal(track(run,jira+key,'InProgress').action,'preserve')
    ready(run)
    assert.equal(track(run,jira+key,'Completed').afterMerge,false)
  }
})

test('ticket-specific restrictions survive readback and merge without depending on project keys',()=>{
  const run=handoff(gh)
  const first=jira+'DEMO-23'
  const second=jira+'DEMO-24'
  assert.equal(track(run,first,'Proposed','--access=close-only').action,'read-only')
  assert.equal(track(run,second,'Proposed','--access=start-only','In Progress').action,'transition')
  assert.equal(track(run,second,'InProgress').afterMerge,false)
  assert.equal(track(run,jira+'OPS-22','Proposed','In Progress').action,'read-only')
  assert.throws(()=>track(run,first,'Proposed','--access=typo'),/access/)
  run.tickets.push({url:jira+'LEGACY-22',category:'Proposed',action:'read-only'})
  assert.deepEqual(sync(run,'build-feature',gh,base,head,'MERGED',merge).tickets,[ticket,jira+'DEMO-21',first])
})

test('invalid tracker URLs are rejected',()=>{
  for(const url of [ticket+'?token=abc',ticket+'#bad',ticket.replace('acme','bad/org'),
    ticket.replace('https://','https://bad@'),jira+'DEMO-1/../OPS-2','DEMO-3'])
    assert.throws(()=>track({},url,'Proposed','Active'))
})

for(const [url,status] of [[gh,'MERGED'],[az,'completed'],[gl,'merged']]) {
  test('only a verified '+status+' result releases eligible tickets for '+new URL(url).hostname,()=>{
    const run=handoff(url)
    assert.equal(sync(run,'build-feature').tickets,undefined)
    for(const state of ['active','abandoned','OPEN','CLOSED','approved','queued','closed']) {
      assert.deepEqual(sync(run,'build-feature',url,base,head,state,merge).tickets,[])
    }
    for(const facts of [[url,base,head,status],[url+'1',base,head,status,merge],
      [url,'dev',head,status,merge],[url,base,merge,status,merge]]) {
      assert.throws(()=>sync(run,'build-feature',...facts))
    }
    assert.throws(()=>sync(run,'fix-bug'))
    assert.throws(()=>link(run,url,base,merge))
    assert.throws(()=>link({...run,scope:'local'},url,base,head))
    assert.throws(()=>link({...run,phase:'review'},url,base,head))
    assert.deepEqual(sync(run,'build-feature',url,base,head,status,merge).tickets,[ticket,jira+'DEMO-21'])
  })
}

test('GitHub checks use account wrappers, stop on changed identity and require a merge timestamp',()=>{
  const run=handoff(gh)
  const item={url:gh,state:'MERGED',mergedAt:when,mergeCommit:{oid:merge},baseRefName:base,headRefOid:head}
  for(const [remote,wrapper] of [[githubRemote,'ghp'],[githubRemote.replace('github.com','github-work'),'ghw']]){
    assert.equal(lookup(run,'build-feature',gh,remote,(cmd,args)=>{
      assert.equal(cmd,wrapper)
      assert.deepEqual(args.slice(0,5),['pr','view','45','--repo','github.com/sample-user/example'])
      return item
    }).merged,true)
  }
  for(const patch of [{url:gh+'9'},{mergedAt:null},{headRefOid:merge},{mergeCommit:null}])
    assert.throws(()=>lookup(run,'build-feature',gh,githubRemote,()=>({...item,...patch})))
  assert.throws(()=>lookup(run,'build-feature',gh,azureRemote,()=>item))
})

test('Azure read-only monitor observes open then completed, ignores abandoned and wrong projects',async()=>{
  const run=handoff(az)
  const item={pullRequestId:78,repository:{project:{name:'Example Board'},name:'example'},targetRefName:'refs/heads/main',
    lastMergeSourceCommit:{commitId:head},lastMergeCommit:{commitId:merge},closedDate:when}
  let count=0
  const result=await watch(()=>lookup(run,'build-feature',az,azureRemote,(cmd,args)=>{
    assert.equal(cmd,'az')
    assert.deepEqual(args.slice(0,7),['repos','pr','show','--id','78','--organization','https://dev.azure.com/acme'])
    return {...item,status:++count===1?'active':'completed'}
  }),ms=>assert.equal(ms,120000))
  assert.equal(result.merged,true)
  assert.equal(count,2)
  assert.equal(lookup(run,'build-feature',az,azureRemote,()=>({...item,status:'abandoned'})).merged,false)
  assert.throws(()=>lookup(run,'build-feature',az,azureRemote,()=>({...item,repository:{name:'wrong'}})))
  assert.throws(()=>lookup(run,'build-feature',az,azureRemote.replace('acme','other'),()=>item))
  let attempts=0
  assert.equal((await watch(()=>{attempts++;return {open:true}},()=>{})).pending,true)
  assert.equal(attempts,31)
})

test('project-defined merge stages are separate from registration, permission and terminal closure',()=>{
  const run={...handoff(az)}
  const other=jira+'OPS-22'
  track(run,ticket,'InProgress','--access=both','--merge-state=Ready for validation')
  track(run,ticket,'InProgress')
  track(run,other,'InProgress','--access=start-only','--merge-state=Custom')
  assert.equal(sync(run,'build-feature',az,base,head,'active').projectTargets,undefined)
  assert.deepEqual(sync(run,'build-feature',az,base,head,'completed',merge).projectTargets,
    [{url:ticket,state:'Ready for validation'}])
  track(run,ticket,'InProgress','--access=read-only')
  assert.deepEqual(sync(run,'build-feature',az,base,head,'completed',merge).projectTargets,[])
})
