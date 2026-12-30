import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {existsSync,readdirSync,readFileSync,statSync,writeFileSync} from 'node:fs'
import {fixture,plugin,session} from './delivery-fixture.mjs'
import {reviewPlan} from '../plugins/delivery/scripts/review-pr.mjs'

const gate='node --test'
const first='Group all supplied records. Empty input is valid.'
const second='Keep caller order and preserve input objects.'
function boundaries(text){
  assert.match(text,/direct empty input assertion if valid/)
  assert.match(text,/smallest valid size/)
}
for(const kind of ['build-feature','fix-bug']){
  test(kind+' carries direct empty and minimum input checks through dispatch, freeze and independent verification',t=>{
    const f=fixture(t,kind,{slash:true,tier:'simple',criterion:first})
    f.run('implement','Group records',gate)
    const dispatch=(role,...args)=>f.run('dispatch',role,'low','Check groups',...args)
    const developer=dispatch('developer','--gate='+gate)
    boundaries(developer.prompt)
    assert.match(developer.prompt,/exact expected result/)
    assert.ok(developer.prompt.includes(first))
    assert.deepEqual(f.hook('route','Agent',developer),{})
    f.stop('developer',{model:'claude-sonnet',effort:'low'})
    boundaries(dispatch('developer','--to=developer1').message)
    const {candidate,coverage}=f.run('verify','none')
    boundaries(coverage.action)
    boundaries(dispatch('reviewer').prompt)
    boundaries(dispatch('tester').prompt)
    f.run('coverage',candidate.token,'R1|test|group.test.js empty and populated groups')
    f.run('final',candidate.token,'reviewer',gate)
    const tester=dispatch('tester','--gate='+gate)
    boundaries(tester.prompt)
    assert.ok(tester.prompt.includes(first))
    assert.deepEqual(f.hook('route','Agent',tester),{})
    assert.match(tester.prompt,/No additional test commands/)
  })

  test(kind+' sends a private, complete large contract and never forwards a modified one',t=>{
    const f=fixture(t,kind,{slash:true,tier:'simple',criterion:first})
    for(let i=0;i<3;i++)f.run('add',second.repeat(8)+i)
    f.run('implement','Group records',gate)
    const ask=role=>f.run('dispatch',role,'low','Check groups','--gate='+gate)
    const check=role=>{
      const a=ask(role)
      const ref=JSON.parse(a.prompt.match(/Read contract: (".*")/)[1])
      assert.ok(!a.prompt.includes(second))
      assert.deepEqual(f.hook('route','Agent',a),{})
      assert.equal(statSync(ref).mode&0o077,0)
      const data=readFileSync(ref,'utf8')
      assert.ok(data.includes(first) && data.includes(second.repeat(8)+'2'))
      assert.ok(!data.includes(gate))
      assert.ok(ask(role).prompt.includes(ref))
      writeFileSync(ref,'incorrect contract')
      const fallback=ask(role).prompt
      assert.ok(fallback.includes(second) && !fallback.includes(ref) && !fallback.includes('incorrect contract'))
      return data
    }
    check('developer')
    f.stop('developer',{model:'claude-sonnet',effort:'low'})
    const {candidate}=f.run('verify','none')
    f.run('coverage',candidate.token,...[1,2,3,4].map(i=>'R'+i+'|test|group.test.js case '+i))
    f.run('final',candidate.token,'reviewer',gate)
    assert.ok(check('tester').includes(candidate.token))
  })
}

test('review-pr checks direct empty input and nonempty contracts without scheduling or writing evidence',t=>{
  const f=fixture(t,'fix-bug')
  const extra={session_id:session+'-readonly'}
  f.hook('approval','',{}, {...extra,prompt:'/review-pr 17',hook_event_name:'UserPromptSubmit'})
  // The fixture uses the checkout as HOME, including the session timer.
  const status=f.git('status','--porcelain','-uall')
  const before=readdirSync(join(f.cwd,'.git/delivery-v1')).sort()
  const result=reviewPlan('1'.repeat(40),'2'.repeat(40),'standard','api','--criterion=Accept nonempty input only')
  for(const r of result.reviewers){
    boundaries(r.prompt)
    assert.match(r.prompt,/Accept nonempty input only/)
    assert.match(r.prompt,/No edits, tests, servers/)
    assert.doesNotMatch(r.prompt,/schedule\.mjs|Read contract:/)
    assert.deepEqual(f.hook('route','Agent',r,extra),{})
  }
  assert.deepEqual(readdirSync(join(f.cwd,'.git/delivery-v1')).sort(),before)
  assert.match(f.pre('node "'+plugin+'scripts/schedule.mjs" '+f.start.id+' '+session+' G1 --wait',extra),/read-only/)
  assert.equal(f.git('status','--porcelain','-uall'),status)
  assert.equal(existsSync(join(f.cwd,'.claude/delivery-v1/test-slots')),false)
})
