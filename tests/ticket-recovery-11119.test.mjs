import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {readFileSync,writeFileSync} from 'node:fs'
import {fixture,session} from './delivery-fixture.mjs'
import {hash,load,project,save} from '../plugins/delivery/scripts/store.mjs'

const org='https://dev.azure.com/example',projectURL=org+'/Test%20Project'
const ticket=projectURL+'/_workitems/edit/42',url=projectURL+'/_git/app/pullrequest/73'
const head='a'.repeat(40),merge='b'.repeat(40),base='main',status='completed'
const iso=offset=>new Date(Date.now()+offset).toISOString()
const command='az boards work-item update --id 42 --org '+org+' --state Active --output none'

function setup(t,kind){
  const f=fixture(t,kind),p=project(f.cwd),id=f.start.id
  const read=()=>load(p,id)
  const row={url:ticket,action:'preserve',category:'InProgress',access:'both'}
  const mergedAt=iso(-60000)
  save(p,{...read(),scope:'default',ticketScope:[ticket],tickets:[row],phase:'ci-verified',
    pr:{url,base,head,host:'azure'},ci:{suites:['unit'],results:{head,builds:[{name:'unit',status:'PASS'}]}}})
  f.run('postcheck',kind,'smoke','R1','Verify deployed behavior')
  const args=['sync',kind,url,base,head,status,merge,mergedAt]
  assert.deepEqual(f.run(...args).tickets,[])
  const prompt=(prompt='Move it to Active',extra)=>f.hook('approval','',{}, {hook_event_name:'UserPromptSubmit',prompt,...extra}).additionalContext
  const deny=(cmd=command,extra)=>f.hook('ticket-guard','Bash',{command:cmd},extra).permissionDecisionReason
  const request=(patch={},sessionArg='--session='+session)=>{
    f.write('facts.json',JSON.stringify({url,base,head,status,merge,mergedAt,ticket,linked:true,state:'Done',category:'Completed',
      target:'Active',targetCategory:'InProgress',observedAt:iso(0),...patch}))
    return f.call('ticket-recovery',join(f.cwd,'facts.json'),sessionArg)
  }
  const arm=patch=>{
    const response=request(patch)
    assert.equal(response.status,0,response.stderr)
    return JSON.parse(response.stdout).command
  }
  const original=read()
  return {...f,read,prompt,deny,request,arm,patch:changes=>save(p,{...original,...changes}),row,args}
}

for(const kind of ['build-feature','fix-bug']){
  test(kind+' recovers a prematurely closed preserved ticket exactly once without releasing pending checks',t=>{
    const f=setup(t,kind),before=f.read()
    assert.match(f.deny(),/follow-up checks/)
    assert.notEqual(f.request().status,0)
    assert.match(f.prompt(),/ticket-recovery/)
    assert.match(f.deny(),/recovery|follow-up checks/)
    assert.equal(f.arm(),command)
    for(const cmd of [command.replace('Active','Done'),command.replace(org,org+'-other'),command.replace('42','43'),
        command+' --fields System.Title=changed',command+' && '+command])
      assert.ok(f.deny(cmd),cmd)
    assert.ok(f.deny(command,{agent_id:'worker'}))
    assert.ok(f.hook('ticket-guard','mcp__azure__wit_update_work_item',{id:42,org,state:'Active'}).permissionDecisionReason)
    assert.equal(f.pre(command),undefined)
    assert.equal(f.deny(),undefined)
    assert.ok(f.deny())
    assert.notEqual(f.request().status,0)
    assert.deepEqual(f.read(),before)
    assert.deepEqual(f.run(...f.args,'--release').tickets,[])
    assert.ok(f.deny(command.replace('Active','Done')))
  })
}

test('recovery requires fresh exact host facts, a direct matching prompt and the same session',t=>{
  const f=setup(t,'fix-bug')
  for(const [text,extra] of [['Move it to Done'],['Move AB#43 to Active'],['"Move it to Active"'],
    ['Move it to Active',{agent_type:'delivery:developer'}],['Move it to Active',{isMeta:true}],
    ['Move it to Active',{session_id:'other-session'}],['Move it to Active and close the PR']]){
    f.prompt(text,extra)
    assert.notEqual(f.request().status,0)
  }
  assert.match(f.prompt('Move AB#42 to In Progress.'),/ticket-recovery/)
  const target='In Progress'
  for(const patch of [{target:'Active'},{category:'InProgress'},{state:''},{targetCategory:'Completed'},
      {url:url.replace('73','74')},{ticket:ticket.replace('42','43')},{head:merge},{merge:head},{base:'test'},
      {linked:false},{mergedAt:iso(0)},{observedAt:iso(-5000)},{observedAt:iso(5000)},{status:'active'}])
    assert.notEqual(f.request({target,...patch}).status,0,JSON.stringify(patch))
  assert.notEqual(f.request({target},'--session=other-session').status,0)
  const cmd=f.arm({target})
  assert.match(cmd,/--state "In Progress"/)
  assert.equal(f.deny(cmd),undefined)
})

test('recovery cannot override ticket policy, ambiguous scope, changed checks, host or merge',t=>{
  const f=setup(t,'build-feature'),original=f.read()
  for(const changes of [{access:'read-only'},{access:'close-only'},{access:'start-only'},{action:'terminal'},
      {action:'blocked'},{category:'Resolved'},{onMerge:true,mergeState:'Delivered'}]){
    f.patch({tickets:[{...f.row,...changes}]})
    f.prompt()
    assert.notEqual(f.request().status,0)
  }
  for(const changes of [{postChecks:[]},{pr:{...original.pr,url:url.replace('example','other')}},
      {ticketScope:[ticket,ticket+'1']},{merge:undefined},{release:{session}},{scope:'local'}]){
    f.patch({...original,...changes})
    f.prompt()
    assert.notEqual(f.request().status,0)
  }
  f.patch(original)
  f.prompt()
  f.arm()
  f.patch({postChecks:[{...original.postChecks[0],status:'PASS',merge,head}]})
  assert.ok(f.deny())
})

test('standalone review cancels pending recovery and cannot inherit or mint an exception',t=>{
  const f=setup(t,'fix-bug')
  f.prompt()
  f.arm()
  f.prompt('/delivery:review-pr '+url)
  assert.match(f.deny(),/read-only/)
  assert.notEqual(f.request().status,0)
  f.prompt()
  assert.notEqual(f.request().status,0)
  assert.ok(f.deny())
})

test('old or superseded intent cannot authorize a recovery',t=>{
  const f=setup(t,'build-feature')
  f.prompt()
  f.arm()
  assert.notEqual(f.request({linked:false}).status,0)
  assert.ok(f.deny())
  f.arm()
  f.prompt('Stop here')
  assert.ok(f.deny())
  f.prompt()
  const marker=join(f.cwd,'.claude','delivery-v1','intake','recover-'+hash(session))
  const intent=JSON.parse(readFileSync(marker,'utf8'))
  writeFileSync(marker,JSON.stringify({...intent,at:Date.now()-301000}))
  assert.notEqual(f.request().status,0)
  assert.ok(f.deny())
})
