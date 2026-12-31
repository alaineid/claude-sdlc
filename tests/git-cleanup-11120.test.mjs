import test from 'node:test'
import assert from 'node:assert/strict'
import {fixture} from './delivery-fixture.mjs'

// These commands are hook inputs only. Claude still decides whether to run them.
for(const kind of ['build-feature','fix-bug']){
  test(kind+' leaves Git worktree cleanup on protected paths to normal Claude permissions',t=>{
    const {cwd,start,run,hook}=fixture(t,kind,{slash:true,tier:'simple'})
    assert.ok(start.delegation?.developer)
    assert.deepEqual(start.protectedPaths,['outputs'])
    run('implement','Change the source')
    const files='outputs/Sample outputs/Sample_managed'
    const developer={agent_type:'delivery:developer',agent_id:'worker1'}
    for(const role of [{},developer]){
      for(const git of ['git','git -c core.fsmonitor=false']){
        for(const command of [
          git+' clean -nd -- '+files,
          git+' clean -fd -- '+files,
          git+' restore -- '+files,
          'cd "'+cwd+'" && '+git+' restore -- '+files+' && '+git+' clean -fd -- '+files
        ]){
          const result=hook('preflight','Bash',{command},role)
          assert.equal(result.permissionDecision,undefined,command)
          assert.equal(result.updatedInput,undefined,command)
        }
      }
    }
  })

  test(kind+' keeps staging, redirected writes and adjacent edits guarded during Git cleanup',t=>{
    const {run,pre}=fixture(t,kind,{slash:true,tier:'simple'})
    run('implement','Change the source')
    const developer={agent_type:'delivery:developer',agent_id:'worker1'}
    for(const command of ['git restore --staged -- outputs/core.xml',
      'git clean -nd -- outputs && git -c core.fsmonitor=false restore -SW -- outputs/core.xml'])
      assert.match(pre(command),/finish|index/i,command)
    for(const command of ['git clean -nd -- outputs > outputs/core.xml',
      'git restore -- outputs && rm outputs/core.xml','git clean -fd -- outputs && git checkout -- outputs',
      'cp x outputs/core.xml && git restore -- outputs'])
      assert.match(pre(command,developer),/generated/i,command)
    assert.match(pre('git clean -nd -- outputs && echo x > source.txt'),/delegate/i)
  })
}
