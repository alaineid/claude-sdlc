import test from 'node:test'
import assert from 'node:assert/strict'
import {fixture,session} from './delivery-fixture.mjs'
import {load,project,save} from '../plugins/delivery/scripts/store.mjs'
import {handoffReminder} from '../plugins/delivery/hooks/handoff-reminder.mjs'

const url='https://dev.azure.com/example/app/_git/repo/pullrequest/7'
const git='git -c core.fsmonitor=false '
const branch='topic/independent'
const push=git+'push -u origin '+branch

function pending(t,kind,phase='ci-verified'){
  const f=fixture(t,kind),p=project(f.cwd),read=()=>load(p,f.start.id)
  const head=f.git('rev-parse','HEAD').trim()
  save(p,{...read(),phase,scope:'pr',publicationFlow:true,pr:{url,head,base:'main',host:'azure'},
    ci:{results:{head}},tickets:[{url:'https://dev.azure.com/example/app/_workitems/edit/3',category:'InProgress',access:'both'}],
    postChecks:[{attempt:'1',name:'live-1',rows:['R1'],status:'PENDING'}]})
  const sync=()=>f.run('sync',kind,url,'main',head,'completed','f'.repeat(40),new Date().toISOString())
  return {...f,p,read,sync}
}

for(const kind of ['build-feature','fix-bug']){
  test(kind+' frees only unrelated branch operations after sync while retaining the ticket hold',t=>{
    const f=pending(t,kind,kind==='fix-bug'?'deployment-pending':'ci-verified')
    f.git('switch','-qc',branch)
    assert.match(f.pre(push),/prepublish/)
    const observed=f.sync()
    assert.match(observed.blocked,/Pending post-merge/)
    assert.deepEqual(observed.tickets,[])
    const before=f.read()
    for(const command of [push,push+' 2>&1 | tail -4','git -C "'+f.cwd+'" push -u origin '+branch,
      git+'push origin HEAD:refs/heads/'+branch,git+'push origin '+branch,git+'push origin HEAD',
      git+'add -- file.txt',git+'stage -- file.txt',git+'commit -m "Record separate change"']){
      const result=f.hook('preflight','Bash',{command})
      assert.equal(result.permissionDecision,undefined,command+' '+result.permissionDecisionReason)
      assert.equal(result.updatedInput,undefined)
    }
    assert.deepEqual(f.read(),before)
    assert.equal(f.read().release,undefined)
    f.git('config','remote.backup.mirror','true')
    assert.ok(f.pre(git+'push backup '+branch))
    assert.match(f.pre(push,{agent_type:'delivery:developer',agent_id:'developer1'}),/pending checks/)
    for(const command of ['push','push origin task','push origin HEAD:task','push origin HEAD:refs/heads/main',
      'push origin HEAD:'+branch+' task','push --mirror origin','push -f origin '+branch,
      'push origin :task','push origin task:'+branch,'push origin --all','push origin $BRANCH',
      'switch task && git push origin '+branch,'--git-dir=.git push origin '+branch,
      'reset --hard','restore --staged .','commit --no-verify -m skip'])
      assert.ok(f.pre(git+command),command)
    f.git('switch','-q','task')
    assert.ok(f.pre(git+'push origin task'))
    assert.ok(f.pre(git+'add -- file.txt'))
    f.git('switch','-qc','main')
    assert.ok(f.pre(git+'push origin main'))
    f.git('switch','--detach','-q')
    assert.ok(f.pre(push))
    assert.deepEqual(f.read(),before)
  })
}

test('unverified branch state and a new active run keep their Git guards',t=>{
  const f=pending(t,'fix-bug')
  f.sync()
  f.git('switch','-qc',branch)
  const original=f.read()
  for(const patch of [{mergedAt:undefined},{merge:undefined},{merge:'missing'},{phase:'ci-pending'},
    {baseline:{}},{ci:{results:{head:'e'.repeat(40)}}}]){
    save(f.p,{...original,...patch})
    assert.ok(f.pre(push))
  }
  save(f.p,original)
  save(f.p,{...original,id:'abcdef1234',phase:'working',mergedAt:undefined,merge:undefined,pr:undefined})
  assert.match(f.pre(push),/prepublish/)
})

test('review-pr stays read-only with and without a pending merged run',t=>{
  const f=pending(t,'build-feature')
  f.sync()
  f.git('switch','-qc',branch)
  for(const session_id of [session,'separate-review']){
    f.hook('approval','',{}, {session_id,hook_event_name:'UserPromptSubmit',prompt:'/review-pr '+url})
    for(const command of [push,git+'commit -m "example"',git+'add -- file.txt',git+'merge main'])
      assert.match(f.pre(command,{session_id}),/read-only/)
    assert.equal(f.pre(git+'diff --stat',{session_id}),undefined)
  }
})

test('a blocked unrelated push is not a live verdict or a reason to request manual execution',t=>{
  const f=pending(t,'build-feature')
  f.sync()
  const reply=text=>handoffReminder({cwd:f.cwd,session_id:session,last_assistant_message:text})
  assert.match(reply('The quickest way through is to push it yourself.'),/Do not ask for manual/)
  assert.match(reply('The next step is yours: push the branch with the command above.'),/Do not ask for manual/)
  assert.equal(reply('The hook blocked a push to the other branch.'),undefined)
  assert.match(reply('The push succeeded, but the live check failed.'),/postresult/)
})
