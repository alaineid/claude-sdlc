import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {fixture,plugin,session} from './delivery-fixture.mjs'

const tester={agent_type:'delivery:tester',agent_id:'t1'}
function helper(cwd,name,...args){
  const r=spawnSync(process.execPath,[plugin+'scripts/'+name+'.mjs',...args],{cwd,encoding:'utf8'})
  assert.equal(r.status,0,r.stderr)
  return JSON.parse(r.stdout)
}
for(const kind of ['build-feature','fix-bug']){
  test(kind+' guards slow Git reads per repository and lets through explicit monitor-off reads',t=>{
    const {git,cwd,pre}=fixture(t,kind)
    assert.equal(pre('git status -sb'),undefined)
    git('config','core.fsmonitor','true')
    for(const cmd of ['git status -sb','git diff HEAD','git -C "'+cwd+'" --no-pager diff --stat',
      'git -c core.fsmonitor=false fetch origin && git status -sb','git -c core.fsmonitor=false -c core.fsmonitor=true diff --stat'])
      assert.match(pre(cmd),/core.fsmonitor=false/,cmd)
    assert.match(pre('git status --short',{agent_type:'delivery:developer',agent_id:'d'}),/core.fsmonitor=false/)
    for(const cmd of ['git -c core.fsmonitor=false status --short','git -C "'+cwd+'" -c core.fsmonitor=false diff --stat',
      'git rev-parse HEAD','echo "git status"','git -c core.fsmonitor=false diff HEAD'])assert.equal(pre(cmd),undefined,cmd)
    assert.equal(pre('git status',{session_id:'unrelated'}),undefined)
  })

  test(kind+' leaves producer permissions to Claude while retaining generated file verification',t=>{
    const {cwd,run,call,pre,hook,write,post}=fixture(t,kind)
    const input={file_path:join(cwd,'outputs/core.xml')}
    assert.equal(hook('preflight','Read',input,{agent_type:'delivery:analyst',agent_id:'a'}).permissionDecision,undefined)
    assert.equal(hook('preflight','Edit',input).permissionDecision,'deny')
    run('implement','produce both copies')
    const cmd='pwsh ./generated/Export-Unpack-Example.ps1'
    const paths=['generated/first.xml','generated/second.xml']
    mkdirSync(join(cwd,'generated'))
    assert.match(call('generate',cmd,...paths).stderr,/protect.*generated/i)
    assert.equal(pre(cmd),undefined)
    assert.match(call('verify','none').stderr,/export/i)
    assert.match(pre('node "'+plugin+'scripts/run.mjs" generate abcd "'+cmd+'" file | cut -c1-100'),/pipe/i)
    const plan=run('generate',cmd,'--protect=generated',...paths)
    assert.deepEqual(plan.exportPlan.paths,paths)
    assert.ok(plan.protectedPaths.includes('generated'))
    assert.equal(pre(cmd),undefined)
    assert.equal(pre(cmd+' | head'),undefined)
    for(const file of paths)write(file,'new xml')
    assert.ok(call('verify','none').status)
    post(cmd,{exitCode:0})
    run('verify','none')
    write('generated/extra.xml','drift')
    assert.match(call('verify','none').stderr,/extra.xml/)
  })

  test(kind+' prepares safe discovery follow-ups with an exact same-session route and assignment',t=>{
    const {run,call,stop,hook}=fixture(t,kind,{slash:true,domains:'security'})
    for(const [role,model,effort] of [['diagnostician','sonnet','high'],['architect','opus','high'],['analyst','sonnet','medium']]){
      const input=run('dispatch',role,'standard','Trace the cause')
      assert.equal(input.effort,effort)
      assert.deepEqual(hook('route','Agent',input),{})
      stop(role,{model:'claude-'+model,effort})
      const target='--to='+role+'1'
      const next=run('dispatch',role,'standard','Use the corrected location',target)
      assert.equal(next.to,role+'1')
      assert.deepEqual(hook('route','SendMessage',next),{})
      if(role==='architect')assert.match(next.message,/Delivery assignment /)
      assert.ok(call('dispatch',role,'high','Change risk',target).status)
      assert.ok(call('dispatch',role,'standard','One? Two?',target).status)
    }
    run('implement','go')
    assert.ok(call('dispatch','diagnostician','standard','Go back','--to=diagnostician1').status)
  })

  test(kind+' returns exact pending gates to tester, keeps raw commands off disk and disallows extra final tests',t=>{
    const {run,cwd,start,pre}=fixture(t,kind)
    const commands=['node --test test/a.js','npm run lint']
    run('implement','small task',...commands)
    const {candidate}=run('verify','none')
    assert.match(run('dispatch','tester','standard','Test').prompt,/focused checks only/i)
    const done=run('final',candidate.token,'reviewer',...commands)
    assert.deepEqual(done.testerPlan.pending.map(g=>g.command),commands)
    assert.ok(!readFileSync(join(cwd,'.git/delivery-v1',start.id+'.json'),'utf8').includes(commands[0]))
    assert.equal(pre('git -c core.fsmonitor=false diff HEAD',tester),undefined)
    assert.ok(pre('git diff HEAD --output=tmp',tester))
    assert.match(pre('node --test test/new.js',{...tester,tool_input:{command:'node --test test/new.js',description:'Support: extra'}}),/final|registered/i)
    assert.equal(pre(commands[0],{...tester,tool_use_id:'first',tool_input:{command:commands[0],run_in_background:true}}),undefined)
    const prompt=run('dispatch','tester','standard','Test').prompt
    assert.match(prompt,/Pending gates: G2\b/)
    assert.doesNotMatch(prompt,/Pending gates: G1/)
    assert.deepEqual(run('final',candidate.token,'reviewer',...commands).testerPlan.pending.map(g=>g.id),['G2'])
  })
}

test('read-only review prepares bounded search, validates paths, checks overlapping local changes without editing either checkout',t=>{
  const {cwd,git,write,run,hook,start}=fixture(t,'fix-bug')
  const peer=join(cwd,'.git','sibling')
  git('worktree','add','-qb','peer',peer)
  writeFileSync(join(peer,'CLAUDE.md'),'overlap')
  writeFileSync(join(peer,'unrelated.txt'),'private')
  write('CLAUDE.md','local test needle')
  run('implement','work')
  const result=run('verify','none').overlaps
  assert.deepEqual(result.matches.map(m=>m.path),['CLAUDE.md'])
  assert.ok(!JSON.stringify(result).includes('unrelated'))
  git('add','CLAUDE.md')
  git('commit','-qm','change')
  const head=git('rev-parse','HEAD').toString().trim()
  git('-C',peer,'commit','-qam','peer change')
  const before=git('status','--porcelain').toString()
  const review=helper(cwd,'review-pr',start.baseline.head,head,'standard','none')
  assert.equal(review.overlaps.matches[0].path,'CLAUDE.md')
  assert.match(review.reviewers[0].prompt,/overlap/i)
  assert.match(review.reviewers[0].prompt,/read.only/i)
  assert.equal(git('status','--porcelain').toString(),before)
  assert.equal(readFileSync(join(peer,'CLAUDE.md'),'utf8'),'overlap')
  git('config','core.fsmonitor','true')
  const ctx={session_id:'review-session'}
  hook('approval','',{}, {...ctx,hook_event_name:'UserPromptSubmit',prompt:'/review-pr 7'})
  const glob=hook('preflight','Glob',{pattern:'{a,b}/*.{ts,tsx}'},ctx)
  assert.deepEqual(glob.updatedInput,{pattern:'{a/*.ts,a/*.tsx,b/*.ts,b/*.tsx}'})
  assert.equal(glob.permissionDecision,undefined)
  assert.match(hook('preflight','Bash',{command:'git diff HEAD'},ctx).permissionDecisionReason,/core.fsmonitor=false/)
  assert.equal(hook('preflight','Bash',{command:'git -c core.fsmonitor=false diff HEAD'},ctx).permissionDecision,undefined)
})

test('search preparation distinguishes native filters, fallback search and missing inputs',t=>{
  const {cwd,write}=fixture(t,'fix-bug')
  mkdirSync(join(cwd,'app'))
  write('app/x.ts','function read(){return 1}')
  write('app/y.js','function read(){return 2}')
  const result=helper(cwd,'inspect','search','app','function read','*.ts','*.tsx')
  assert.equal(result.matches.length,1)
  assert.match(result.matches[0],/x\.ts/)
  assert.equal(helper(cwd,'inspect','search','.','function read').matches.length,2)
  assert.deepEqual(helper(cwd,'inspect','paths','absent','app/x.ts').missing,['absent'])
  assert.equal(helper(cwd,'inspect','glob','{src,test}/*.{ts,tsx}').pattern,'{src/*.ts,src/*.tsx,test/*.ts,test/*.tsx}')
  for(const path of ['../','/tmp','absent','./.git','--help']){
    assert.ok(spawnSync(process.execPath,[plugin+'scripts/inspect.mjs','search',path,'read'],{cwd}).status)
  }
})

for(const kind of ['build-feature','fix-bug']){
  test(kind+' registers both trees of an 82-file export with literal braced IDs after a rejected declaration',t=>{
    const {cwd,start,run,call,pre,write,post}=fixture(t,kind)
    const state=join(cwd,'.git/delivery-v1',start.id+'.json')
    const initial=JSON.parse(readFileSync(state,'utf8'))
    delete initial.protectedPaths
    writeFileSync(state,JSON.stringify(initial))
    run('implement','change a paired solution')
    mkdirSync(join(cwd,'tools'))
    write('tools/Export-Unpack-Data.ps1','# test fixture')
    const cmd='pwsh -File ./tools/Export-Unpack-Data.ps1'
    const roots=['generated/managed','generated/unmanaged']
    const options=roots.map(dir=>'--protect='+dir)
    for(const root of roots)mkdirSync(join(cwd,root),{recursive:true})
    const files=roots.flatMap(root=>Array.from({length:41},(_,i)=>root+'/{6BBD6958-87FF-4839-8AA6-'+String(i).padStart(12,'0')+'}.xml'))
    assert.equal(pre(cmd),undefined)
    assert.equal(pre('pac solution unpack --zipfile foo.zip'),undefined)
    assert.equal(pre('pac solution export --help'),undefined)
    assert.equal(pre('cat ./tools/Export-Unpack-Data.ps1'),undefined)
    assert.match(call('generate',cmd,...files).stderr,/Uncovered/)
    assert.match(call('generate',cmd,...options,'generated/managed/{bad,glob}.xml').stderr,/literal/)
    assert.match(call('verify','none').stderr,/declaration failed/)
    const plan=run('generate',cmd,...options,...files)
    assert.deepEqual(plan.exportPlan.paths,files)
    assert.equal(pre(cmd),undefined)
    for(const file of files)write(file,'generated')
    post(cmd,{exitCode:0})
    assert.ok(run('verify','none').candidate.token)
    write(files[81],'unrecorded')
    assert.match(call('verify','none').stderr,/stale|drift/)
  })
}
