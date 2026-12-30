import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {readFileSync,writeFileSync,readdirSync} from 'node:fs'
import {fixture,session} from './delivery-fixture.mjs'
import {project,load,save,hash} from '../plugins/delivery/scripts/store.mjs'
import {reviewPlan} from '../plugins/delivery/scripts/review-pr.mjs'
import {section} from '../plugins/delivery/scripts/pr-state.mjs'

const url='https://github.com/example/repo/pull/3'
for(const kind of ['build-feature','fix-bug']){
  test(kind+' first PR file contains the approved goal, evidence and checks with one observed handback',t=>{
    const f=fixture(t,kind),p=project(f.cwd),run=load(p,f.start.id)
    const head=f.git('rev-parse','HEAD').trim()
    Object.assign(run,{phase:'complete',scope:'pr',candidate:{token:'12345678',branch:'task',head},
      evidence:[{status:'PASS',implementation:'guard.mjs',check:'Rejects a late change'}]})
    save(p,run)
    const agent=f.run('pr-agent')
    const order=agent.prompt.match(/^PR-ORDER .+$/m)[0]
    f.stop('pr-assistant',{model:'haiku',effort:'low',last_assistant_message:order})
    const file=join(p.dir,'template.md')
    writeFileSync(file,'Required intro\n{{delivery}}\nChecklist')
    const args=['pr-text','--agent',...(kind==='fix-bug'?['--template='+file]:[])]
    const first=f.run(...args)
    const body=readFileSync(first.bodyFile,'utf8')
    assert.equal(first.body,body)
    assert.equal(first.bodySha256,hash(body))
    assert.equal(body.split('**Goal** Add guard\n').length,2)
    assert.match(body,/R1 \| PASS \| guard.mjs \| Rejects a late change/)
    assert.match(body,/PR checks: UNVERIFIED/)
    if(kind==='fix-bug')assert.ok(body.startsWith('Required intro\n') && body.endsWith('\nChecklist'))
    assert.equal(first.reused,false)
    const retry=f.run(...args)
    assert.equal(retry.reused,true)
    assert.equal(retry.bodyFile,first.bodyFile)
    assert.equal(readdirSync(p.dir).filter(file=>file.startsWith(run.id+'.pr-')).length,1)
    assert.equal(f.pre('ghp pr create --body-file "'+first.bodyFile+'"'),undefined)
    const facts=join(p.dir,'facts.json')
    writeFileSync(facts,JSON.stringify({url,head,base:'main',body,status:'open',isDraft:false}))
    assert.equal(f.run('link',url,'main',head,'--pr-facts='+facts).prSync.status,'verified')
    assert.ok(f.call(...args).status)
  })
}

test('review-pr flags pending claims even on the current revision without authorizing any publication or scheduling',t=>{
  const f=fixture(t,'build-feature'),p=project(f.cwd)
  const extra={session_id:session+'-review'}
  f.hook('approval','',{}, {...extra,prompt:'/review-pr 3',hook_event_name:'UserPromptSubmit'})
  const head=f.git('rev-parse','HEAD').trim(),target='e'.repeat(40)
  const file=join(p.dir,'pr.json')
  const plan=(checks,source=head)=>{
    const text='## Goal\nAdd guard\n\n## Checks and remaining work\n- PR checks: '+checks
    const data=JSON.stringify({url,head,target,base:'main',body:'Human notes\n'+section(text,source)})
    writeFileSync(file,data)
    const files=readdirSync(p.dir)
    const out=reviewPlan(target,head,'standard','none','--compact','--pr-facts='+file)
    assert.equal(readFileSync(file,'utf8'),data)
    assert.deepEqual(readdirSync(p.dir),files)
    assert.ok(out.reviewers.every(r=>!r.prompt.includes('pr-sync')&&!r.prompt.includes('schedule.mjs')))
    return out
  }
  const pending=plan('PENDING')
  assert.match(pending.flags.join(' '),/still reports PENDING/)
  assert.match(pending.reviewers[0].prompt,/exact head/)
  assert.doesNotMatch(plan('PASS').flags.join(' '),/still reports PENDING/)
  assert.match(plan('PENDING',target).flags.join(' '),/stale/)
  for(const cmd of ['ghp pr edit 3 --body fake','az repos pr update --id 3 --description fake','glab mr update 3 --description fake'])
    assert.match(f.pre(cmd,extra),/read.only/i)
})
