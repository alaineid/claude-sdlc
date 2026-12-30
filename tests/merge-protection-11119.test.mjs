import test from 'node:test'
import assert from 'node:assert/strict'
import {fixture} from './delivery-fixture.mjs'
import {completion,section} from '../plugins/delivery/scripts/pr-state.mjs'
import {ticketHold} from '../plugins/delivery/scripts/ticket-hold.mjs'
import {project,save,load,hash} from '../plugins/delivery/scripts/store.mjs'

const actor='abcd1234-abcd-1234-abcd-123456789abc', head='b'.repeat(40)
const pr={head,base:'main',host:'azure',url:'https://dev.azure.com/example/project/_git/repo/pullrequest/47'}
const ticket={url:'https://dev.azure.com/example/project/_workitems/edit/321',category:'InProgress',access:'both',action:'preserve'}
const body=section('Verify on DEV after merge',head)
const facts={...pr,status:'active',mergeStatus:'succeeded',isDraft:false,body,autoCompleteSetBy:{id:actor}}
const off={...facts,autoCompleteSetBy:null,completionOptions:null}
const message=/Complete associated work items/i

function pending(kind){
  return {kind,scope:'pr',phase:'ci-verified',publicationFlow:true,pr,tickets:[ticket],ticketScope:[ticket.url],
    ci:{suites:['checks'],results:{head,builds:[{name:'checks',status:'PASS',ref:'build 1'}]}},
    postChecks:[{name:'live',status:'PENDING',rows:['R1']}],candidate:{token:'test'},
    publicationText:{head,token:'test',confirmed:hash(body)}}
}

for(const kind of ['build-feature','fix-bug']){
  test(kind+' holds unsafe Azure autocomplete restoration without rewriting saved user choices',()=>{
    const run=pending(kind)
    for(const value of [true,undefined,false]){
      const options={mergeStrategy:'squash',deleteSourceBranch:true,mergeCommitMessage:'Custom'}
      if(value!==undefined)options.transitionWorkItems=value
      const live={...facts,completionOptions:options}
      const captured=completion(run,live,'capture',actor)
      assert.equal(captured.status,'saved')
      if(value!==false){
        assert.throws(()=>completion(run,off,'restore',actor),message)
        assert.match(captured.ticketHold,message)
        assert.match(completion(run,live,'verify',actor).ticketHold,message)
      }else{
        assert.deepEqual(completion(run,off,'restore',actor).patch.completionOptions,options)
        assert.equal(completion(run,live,'verify',actor).status,'verified')
      }
      assert.deepEqual(run.azureCompletion.options,options)
    }
  })

  test(kind+' requires explicit opt-out for Azure completion and leaves unrelated operations alone',t=>{
    const f=fixture(t,kind),p=project(f.cwd),run={...load(p,f.start.id),...pending(kind)}
    save(p,{...run,pr:undefined,phase:'ready-to-publish'})
    assert.match(f.pre('az repos pr create --description "body" --auto-complete true'),message)
    save(p,run)
    assert.match(f.run('report').ticketHold,message)
    const update='az repos pr update --id 47 '
    for(const args of ['--status completed','--status=completed --transition-work-items true',
      '--transition-work-items=true --status completed','--auto-complete true','--transition-work-items true',
      '--status completed --description "text --transition-work-items false"'])
      assert.match(f.pre(update+args),message)
    for(const command of ['az repos pr show --id 47',update+'--status abandoned',update+'--title "Set --status completed"',
      update+'--status completed --transition-work-items=false',update+'--auto-complete false',
      'az repos pr update --id 48 --status completed','ghp pr merge 47'])
      assert.equal(f.pre(command),undefined,command)
    assert.match(f.pre(update+'--auto-complete true --transition-work-items false'),/completion choices/)
    run.phase='complete'
    run.postChecks=[]
    save(p,run)
    assert.equal(f.pre(update+'--status completed'),undefined)
    assert.equal(f.run('report').ticketHold,undefined)
  })
}

test('review-pr stays read-only even with ticket transitions disabled',t=>{
  const f=fixture(t,'fix-bug'),extra={session_id:'read-only-session'}
  f.hook('approval','',{}, {...extra,hook_event_name:'UserPromptSubmit',prompt:'/review-pr '+pr.url})
  for(const args of ['--status completed --transition-work-items false','--auto-complete true'])
    assert.match(f.pre('az repos pr update --id 47 '+args,extra),/read-only/)
  const complete='az repos pr update --id 47 --status completed'
  for(const prefix of ['command ','env MODE=read ','az repos pr show --id 47 && '])
    assert.match(f.pre(prefix+complete,extra),/read-only/)
  assert.equal(f.pre('az repos pr show --id 47',extra),undefined)
  assert.equal(f.pre('echo "'+complete+'"',extra),undefined)
})

test('the exception requires each Azure ticket to qualify on the current CI head and initial attempt',()=>{
  const early={...ticket,onMerge:true,mergeState:'Developed'}
  const run={...pending('build-feature'),tickets:[early]}
  assert.equal(ticketHold(run),undefined)
  const [check]=run.postChecks
  for(const fields of [
    {tickets:[early,{...ticket,url:ticket.url+'4'}],ticketScope:[ticket.url,ticket.url+'4']},
    {tickets:[{...early,access:'start-only'}]},{tickets:[{...early,mergeState:undefined}]},
    {ci:{...run.ci,results:{...run.ci.results,head:'a'.repeat(40)}}},{phase:'ci-pending'},
    {postChecks:[{...check,status:'FAIL'},check]},{postChecks:[{...check,status:'BLOCKED'}]},
    {postRequest:true},{acceptance:{[ticket.url]:[{ids:['R1'],targets:['ticket'],condition:'Post proof'}]}}
  ])assert.match(ticketHold({...run,...fields}),message)
  assert.match(ticketHold({...run,phase:'complete',ci:undefined,tickets:[ticket]}),message)
  assert.equal(ticketHold({...run,phase:'complete',ci:undefined}),undefined)
})

test('the warning is limited to open Azure PRs involving Azure tickets',()=>{
  const run=pending('fix-bug')
  for(const fields of [{scope:'local'},{pr:{...pr,host:'github'}},{mergedAt:new Date().toISOString()},
    {tickets:[]},{tickets:[{url:'https://example.atlassian.net/browse/ABC-12'}]}])
    assert.equal(ticketHold({...run,...fields}),undefined)
})
