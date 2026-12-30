// Explicit loopback test. No external connections or installed browser needed.
import assert from 'node:assert/strict'
import {createServer} from 'node:net'
import {spawnSync} from 'node:child_process'
import {existsSync,statSync} from 'node:fs'
import {fixture,plugin,session} from './delivery-fixture.mjs'

const cleanup=[],t={after:f=>cleanup.push(f)}
const port=server=>new Promise((resolve,reject)=>{
  server.once('error',reject)
  server.listen(0,'127.0.0.1',()=>resolve(server.address().port))
})
const busy=createServer()
try{
  const occupied=await port(busy)
  for(const kind of ['build-feature','fix-bug']){
    const {cwd,start,call,run}=fixture(t,kind)
    const probe=(...args)=>spawnSync(process.execPath,[plugin+'scripts/preview.mjs',start.id,...args],
      {cwd,encoding:'utf8',env:{HOME:cwd,PATH:process.env.PATH,TMPDIR:cwd+'/.git'}})
    const preview=(...args)=>{
      const res=probe(session,...args)
      assert.equal(res.status,0,res.stderr)
      return JSON.parse(res.stdout)
    }
    assert.match(probe(session,'plan',String(occupied)).stderr,/busy/i)
    assert.ok(probe('foreign','plan').status)
    const plan=preview('plan','auto','127.0.0.1','mock')
    assert.notEqual(plan.port,occupied)
    const peer=fixture(t,kind)
    const attempt=spawnSync(process.execPath,[plugin+'scripts/preview.mjs',peer.start.id,session,'plan',String(plan.port)],
      {cwd:peer.cwd,encoding:'utf8',env:{HOME:cwd,PATH:process.env.PATH,TMPDIR:peer.cwd+'/.git'}})
    assert.match(attempt.stderr,/busy/i)
    assert.ok(existsSync(plan.profile))
    assert.equal(statSync(plan.profile).mode&0o777,0o700)
    assert.ok(probe(session,'smoke',plan.origin,'rendered','visible heading').status)
    assert.ok(probe(session,'smoke','http://localhost:'+plan.port,'mock-ready','visible heading').status)
    const args=['dispatch','developer','standard','Inspect dashboard','--browser']
    run('implement','dashboard')
    assert.match(call(...args).stderr,/smoke/i)
    preview('smoke',plan.origin,'mock-ready','visible heading and mocked response')
    assert.ok(run(...args).prompt.includes(plan.origin))
    assert.ok(probe(session,'plan').status)
    preview('release',plan.origin)
    assert.ok(call(...args).status)
    const other=preview('plan')
    assert.notEqual(other.profile,plan.profile)
    preview('smoke',other.origin,'rendered','visible heading')
    run('verify','none')
    assert.match(call('dispatch','tester','standard','Check dashboard','--browser').stderr,/smoke/i)
    preview('smoke',other.origin,'rendered','heading on the frozen build')
    assert.ok(run('dispatch','tester','standard','Check dashboard','--browser').prompt.includes(other.origin))
    preview('release',other.origin)
    assert.ok(busy.listening)
    console.log(kind+' isolated port, profile, fixed-origin failure, smoke requirement and release passed')
  }
}finally{
  busy.close()
  for(const dispose of cleanup)dispose()
}
