import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,writeFileSync,unlinkSync,mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {fixture,plugin,session} from './delivery-fixture.mjs'
import {repository,prRemote} from '../plugins/delivery/scripts/pr-remote.mjs'
import {registerGate,gateId,validateFinal} from '../plugins/delivery/scripts/checks.mjs'
import {missingInputs} from '../plugins/delivery/scripts/gate-inputs.mjs'
import {project,save,load} from '../plugins/delivery/scripts/store.mjs'
import {reviewPlan} from '../plugins/delivery/scripts/review-pr.mjs'

const url='https://dev.azure.com/org/Project%20X/_git/repo/pullrequest/47'
const base='1'.repeat(40),head='2'.repeat(40)
test('PR repository identity uses explicit SSH aliases and the full namespace',()=>{
  assert.equal(repository('git@ssh.dev.azure.com-work:v3/org/Project%20X/repo','Host ssh.dev.azure.com-work\n HostName ssh.dev.azure.com'),
    repository('https://dev.azure.com/org/Project%20X/_git/repo'))
  assert.equal(repository('git@github-work:owner/repo.git','Host github-work\n HostName github.com'),'github.com/owner/repo')
  assert.equal(repository('ssh://git@company.test/group/project/repo.git'),'company.test/group/project/repo')
  assert.notEqual(repository('git@github-fork:owner/repo.git',''),'github.com/owner/repo')
  const remotes={origin:'https://dev.azure.com/org/other/_git/repo',upstream:'git@ssh.dev.azure.com:v3/org/Project%20X/repo'}
  const read=(op,action,all,name)=>name?remotes[name]:Object.keys(remotes).join('\n')
  assert.equal(prRemote('',url,undefined,read),'upstream')
  assert.equal(prRemote('',url,'origin',read),undefined)
  remotes.origin=remotes.upstream
  assert.equal(prRemote('',url,undefined,read),undefined)
})

for(const kind of ['build-feature','fix-bug'])test(kind+' catches deleted discovery targets before final, preserves independent gates',t=>{
  const f=fixture(t,kind),run={root:project(f.cwd).root,work:{gates:[]}}
  const commands=['node --version','python3 -m unittest discover -s checks -p test_link.py']
  mkdirSync(join(f.cwd,'checks'))
  f.write('checks/test_link.py','pass')
  for(const cmd of commands)registerGate(run,cmd,gateId(cmd,run.root))
  validateFinal(run,commands)
  unlinkSync(join(f.cwd,'checks/test_link.py'))
  assert.deepEqual(missingInputs(run),{G2:[['checks/test_link.py']]})
  assert.throws(()=>validateFinal(run,commands),/G2.*test_link.py.*rebind/)
  f.write('checks/test_export.py','pass')
  commands[1]=commands[1].replace('test_link','test_export')
  registerGate(run,commands[1],gateId(commands[1],run.root),1)
  assert.equal(missingInputs(run),undefined)
  validateFinal(run,commands)
})


import {section,inspectBody,completion,refresh} from '../plugins/delivery/scripts/pr-state.mjs'
import {hash} from '../plugins/delivery/scripts/store.mjs'
const actor='abcd1234-abcd-1234-abcd-123456789abc'
const pr={url,head,base:'main',host:'azure'}
const options={mergeStrategy:'noFastForward',mergeCommitMessage:'Keep my custom\nmessage [skip ci]',deleteSourceBranch:true,transitionWorkItems:false}
const facts={url,head,base:'main',target:base,status:'active',isDraft:false,mergeStatus:'succeeded',
  autoCompleteSetBy:{id:actor},completionOptions:options}
const old=section('Prior tests',base)
for(const kind of ['build-feature','fix-bug']){
  test(kind+' updates only its own verified section and detects drift, human edits and duplicates',()=>{
    const run={kind,pr,ci:{previousPR:{head:base}},candidate:{token:'new'},
      publicationText:{token:'new',head,text:'Updated tests',previous:hash(old)}}
    const saved='My intro\n'+old+'\nMy checklist'
    assert.equal(inspectBody(saved,head).status,'stale')
    const result=refresh(run,{...facts,body:saved})
    assert.equal(result.status,'update')
    assert.equal(result.body,'My intro\n'+section('Updated tests',head)+'\nMy checklist')
    assert.equal(refresh(run,{...facts,body:result.body}).status,'verified')
    assert.ok(run.publicationText.confirmed)
    for(const body of ['unmarked',old+old,old.replace('Prior','Changed'),section('Other',base),section('Human edit',head)]){
      assert.equal(refresh(run,{...facts,body}).status,'manual')
      assert.equal(run.publicationText.confirmed,undefined)
    }
    for(const patch of [{head:base},{base:'other'},{url:url+'9'}])
      assert.throws(()=>refresh(run,{...facts,...patch,body:saved}),/head changed/)
  })
  test(kind+' preserves the Azure message and explicit booleans and cannot grant a policy exception',()=>{
    const run={kind,pr:{...pr,head:base}}
    assert.equal(completion(run,{...facts,head:base},'capture',actor).status,'saved')
    run.ci={previousPR:run.pr}
    run.pr=pr
    const off={...facts,autoCompleteSetBy:null,completionOptions:null}
    assert.equal(completion(run,off,'capture',actor).status,'off')
    assert.throws(()=>completion(run,off,'verify',actor))
    const {patch}=completion(run,off,'restore',actor)
    assert.deepEqual(patch,{autoCompleteSetBy:{id:actor},completionOptions:options})
    for(const change of [{head:base},{mergeStatus:'conflicts'},{status:'completed'},{isDraft:true},
      {autoCompleteSetBy:{id:'someone else'}},{completionOptions:{bypassPolicy:true}},
      {completionOptions:{deleteSourceBranch:false}},{completionOptions:{autoCompleteIgnoreConfigIds:[1]}}])
      assert.throws(()=>completion(run,{...off,...change},'restore',actor))
    assert.throws(()=>completion(run,{...facts,completionOptions:{...options,mergeCommitMessage:null}},'verify',actor))
    assert.equal(completion(run,facts,'verify',actor).status,'verified')
    assert.equal(run.azureCompletion.head,head)
  })
  test(kind+' requires a real matching Haiku handback or an explicit exception for PR creation',t=>{
    const f=fixture(t,kind),p=project(f.cwd),run=load(p,f.start.id)
    const sha=f.git('rev-parse','HEAD').trim()
    Object.assign(run,{phase:'complete',scope:'pr',candidate:{token:'abcd1234',branch:'task',head:sha},
      evidence:[{status:'PASS',implementation:'guard',check:'Tests passed'}]})
    save(p,run)
    const plan=f.run('pr-agent')
    assert.equal(plan.model,'haiku')
    assert.equal(plan.effort,'low')
    assert.ok(!('order' in plan))
    const order=plan.prompt.match(/^PR-ORDER .+$/m)[0]
    const create='az repos pr create --draft false --description "facts"'
    assert.match(f.pre(create),/pr-agent/)
    assert.equal(f.run('pr-text',order).prepared,false)
    assert.ok(f.call('pr-text','--agent').status)
    f.stop('pr-assistant',{model:'haiku',effort:'low',last_assistant_message:order})
    const formatted=f.run('pr-text','--agent')
    assert.equal(formatted.prepared,true)
    assert.equal(inspectBody(formatted.body,sha).status,'current')
    assert.match(f.pre(create),/bodyFile/)
    assert.equal(f.pre('az repos pr create --draft false --description \''+formatted.body+'\''),undefined)
    f.run('link',url,'main',sha)
    const path=join(p.dir,'pr.json')
    writeFileSync(path,JSON.stringify({...facts,head:sha,body:formatted.body}))
    assert.equal(f.run('pr-sync',path).status,'verified')
    assert.equal(f.run('pr-options',path,'capture',actor).status,'saved')
    assert.match(f.pre('az repos pr update --id 47 --auto-complete true'),/completion choices/)
    assert.match(f.pre(create),/existing PR/)
    assert.equal(f.pre('az repos pr show --id 47'),undefined)
  })
  test(kind+' fills only missing effort and safely corrects quoted regular expression filters',t=>{
    const f=fixture(t,kind)
    const assignment=f.run('dispatch',kind==='fix-bug'?'diagnostician':'analyst','standard','Trace the guard')
    const {effort,...input}=assignment
    assert.deepEqual(f.hook('route','Agent',input).updatedInput,assignment)
    assert.equal(f.hook('route','Agent',{...input,effort:'max'}).permissionDecision,'deny')
    const command='grep -rnE "HolderOf\\(|Source" . --include=*.cs --include=*.md'
    const reply=f.hook('preflight','Bash',{command},{permission_mode:'default'})
    assert.equal(reply.updatedInput?.command,command.replace('*.cs','"*.cs"').replace('*.md','"*.md"'))
    assert.equal(reply.permissionDecision,undefined)
  })
}
test('review-pr reports a stale section and unresolved target read-only, with correct reviewer effort',t=>{
  const f=fixture(t,'fix-bug'),p=project(f.cwd),path=join(p.dir,'review.json')
  const data={...facts,body:old}
  writeFileSync(path,JSON.stringify(data))
  const plan=reviewPlan(base,head,'standard','none','--pr-facts='+path)
  assert.match(plan.flags.join(' '),/stale.*unverified/)
  assert.match(plan.reviewers[0].prompt,/stale/)
  assert.throws(()=>reviewPlan(head,base,'standard','none','--pr-facts='+path))
  const extra={session_id:'review-standalone'}
  f.hook('approval','',{}, {...extra,hook_event_name:'UserPromptSubmit',prompt:'/review-pr '+url})
  const {effort,...input}=plan.reviewers[0]
  assert.equal(f.hook('route','Agent',input,extra).updatedInput?.effort,effort)
  for(const cmd of ['git merge origin/main','ghp pr edit 47 --body update','az repos pr update --id 47 --auto-complete true'])
    assert.match(f.pre(cmd,extra),/read-only/)
  assert.equal(f.pre('az repos pr show --id 47',extra),undefined)
  const change='az boards work-item update --id 2072 --org https://dev.azure.com/example --state Developed'
  assert.equal(f.hook('ticket-guard','Bash',{command:change},extra).permissionDecision,'deny')
  assert.deepEqual(JSON.parse(readFileSync(path)),data)
})
