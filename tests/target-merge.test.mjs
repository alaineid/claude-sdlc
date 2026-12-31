import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const url='https://dev.azure.com/example/Project/_git/project/pullrequest/47'
const gate='node --version'
const session='merge-session'

// A linked PR whose target then changes the guide, code and a generated file.
function fixture(t,{ours,theirs,exported,core='base',kind='fix-bug',local=false}={}){
  const cwd=mkdtempSync(join(tmpdir(),'delivery merge '))
  t.after(()=>rmSync(cwd,{force:true,recursive:true}))
  const opts={cwd,encoding:'utf8',env:{...process.env,HOME:cwd},stdio:['pipe','pipe','pipe']}
  const exec=(...args)=>spawnSync('git',['-c','user.email=test@example.invalid','-c','user.name=Test',
    '-c','core.hooksPath=/dev/null',...args],opts)
  const git=(...args)=>{
    const r=exec(...args)
    assert.equal(r.status,0,args.join(' ')+' '+r.stderr)
    return r.stdout.trim()
  }
  const write=(file,data)=>writeFileSync(join(cwd,file),data)
  git('init','-q','-b','main')
  mkdirSync(join(cwd,'outputs'))
  write('CLAUDE.md','**\x60outputs/\x60** is generated. Never edit it by hand.\n')
  write('outputs/core.xml',core)
  write('outputs/other.xml','base')
  write('api','before')
  write('guide','start\n')
  git('add','.')
  git('commit','-qm','base')
  git('remote','add','origin','git@ssh.dev.azure.com:v3/example/Project/project')
  git('switch','-qc','topic')
  if(ours){ours({write,git});git('add','.');git('commit','-qm','earlier work')}
  const call=(...args)=>spawnSync(process.execPath,[root+'scripts/run.mjs',...args],opts)
  const run=(...args)=>{
    const r=call(...args)
    assert.equal(r.status,0,args[0]+' '+r.stderr)
    return JSON.parse(r.stdout)
  }
  const hook=(name,event)=>{
    const out=execFileSync(process.execPath,[root+'hooks/'+name+'.mjs'],{...opts,input:JSON.stringify({cwd,session_id:session,...event})})
    return out && JSON.parse(out).hookSpecificOutput.permissionDecisionReason
  }
  const bash=(command,role)=>hook('preflight',{tool_name:'Bash',agent_type:role,agent_id:role?'worker':undefined,tool_input:{command}})
  const {id}=run('start',kind,session,'standard','pr','none','outcome','records')
  if(!local)run('policy',id,'hybrid','trusted project instructions','project-build')
  run('implement',id,'one outcome',gate)
  // Review and test the current files, up to the publication checkpoint.
  const review=(initial=false)=>{
    const {candidate:{token}}=run('verify',id,'none')
    const {checks:{checkId}}=run('final',id,token,'reviewer',gate)
    assert.equal(bash(gate,'delivery:tester'),'')
    hook('usage',{agent_id:'worker',agent_type:'delivery:tester',hook_event_name:'SubagentStop',
      last_assistant_message:'DELIVERY '+checkId+' R1='+(local?'PASS':'CI')+' G1=PASS SCOPE=PASS'})
    return [initial && local?'finish':'prepublish',id,token,'reviewer,tester',local?'PASS|api|verified guard':'CI|api|run build']
  }
  if(exported){
    const command='npm run export:solution'
    run('generate',id,command,'outputs/core.xml')
    write('outputs/core.xml',exported)
    hook('observe',{hook_event_name:'PostToolUse',tool_name:'Bash',tool_input:{command},tool_response:{exitCode:0}})
  }
  write('api','changed')
  write('guide','start\nours\n')
  run(...review(true))
  git('add','api','guide',...(exported?['outputs/core.xml']:[]))
  git('commit','-qm','change')
  const head=git('rev-parse','HEAD')
  const actor='abcd1234-abcd-1234-abcd-123456789abc'
  const options={mergeStrategy:'squash',mergeCommitMessage:'My custom summary',deleteSourceBranch:false,transitionWorkItems:true}
  const path=join(cwd,'.git','pr.json')
  const original=local?'Human intro\n'+run('pr-text',id,'--fallback=unavailable').body+'\nHuman checklist':''
  const snapshot=(source,body,enabled)=>writeFileSync(path,JSON.stringify({url,base:'main',head:source,body,
    status:'active',isDraft:false,mergeStatus:'succeeded',autoCompleteSetBy:enabled?{id:actor}:null,completionOptions:enabled?options:null}))
  run('link',id,url,'main',head)
  if(local){
    snapshot(head,original,true)
    assert.equal(run('pr-sync',id,path).status,'verified')
    assert.equal(run('pr-options',id,path,'capture',actor).status,'saved')
  }
  git('switch','-q','main')
  write('guide','start\ntheirs\n')
  write('outputs/core.xml','exported on main')
  write('helper','new')
  theirs?.({write,git})
  git('add','.')
  git('commit','-qm','other work')
  const target=git('rev-parse','HEAD')
  git('switch','-q','topic')
  git('update-ref','refs/remotes/origin/main',target)
  const reopen=()=>run('reopen',id,'Target conflict',...(local?['--open-head='+head]:[]),'guide|end|keep both sections|read the guide').repair.current.id
  const merge=(ref='origin/main')=>exec('merge','--no-commit','--no-ff',ref)
  const resolve=()=>{
    const repair=reopen()
    assert.equal(merge().status,1)
    write('guide','start\nours\ntheirs\n')
    run('resolved',id,repair,'both sections kept')
  }
  return {cwd,id,git,write,call,run,bash,review,reopen,merge,resolve,head,target,actor,path,options,original,snapshot}
}

test('a reviewed target merge is published on the same PR with both parents',t=>{
  const {id,git,run,bash,review,resolve,head,target}=fixture(t)
  resolve()
  assert.match(bash('git add guide'),/prepublish/)
  const publish=review()
  assert.match(bash('git add guide'),/prepublish/)
  assert.equal(run(...publish).phase,'ready-to-publish')
  assert.match(bash('git commit -m merge'),/resolved|Stage/)
  assert.equal(bash('git add guide'),'')
  git('add','guide')
  assert.match(bash('git push origin topic'),/paused/)
  assert.equal(bash('git commit -m merge'),'')
  git('commit','-qm','merge')
  assert.equal(git('log','-1','--format=%P'),head+' '+target)
  assert.equal(bash('git push origin topic'),'')
  const next=git('rev-parse','HEAD')
  assert.equal(run('link',id,url,'main',next).phase,'ci-pending')
})

test('a merge without conflicts and with a generated deletion needs no export here',t=>{
  const {git,run,review,write,call,id,reopen,merge}=fixture(t,{theirs:({git,write})=>{
    write('guide','start\n')
    git('rm','-q','outputs/other.xml')
  }})
  const repair=reopen()
  assert.equal(merge().status,0)
  assert.match(call('verify',id,'none').stderr,/F\d/)
  write('guide','start\nours\nnote\n')
  run('resolved',id,repair,'guide checked')
  assert.equal(run(...review()).phase,'ready-to-publish')
})

test('generated files that differ from the target or that conflict still need an export',t=>{
  const edited=fixture(t)
  edited.resolve()
  edited.write('outputs/core.xml','edited by hand')
  assert.match(edited.call('verify',edited.id,'none').stderr,/generated export/i)
  edited.write('outputs/core.xml','exported on main')
  edited.write('outputs/other.xml','edited by hand')
  assert.match(edited.call('verify',edited.id,'none').stderr,/generated export/i)
  edited.write('outputs/other.xml','base')
  edited.run('verify',edited.id,'none')

  const both=fixture(t,{ours:({write})=>write('outputs/core.xml','exported here')})
  const repair=both.reopen()
  assert.equal(both.merge().status,1)
  both.write('guide','start\nours\ntheirs\n')
  both.write('outputs/core.xml','exported on main')
  both.run('resolved',both.id,repair,'both sections kept')
  assert.match(both.call('verify',both.id,'none').stderr,/generated export/i)
})

const list=(...extra)=>['a','b','c','d','e','f',...extra].sort().join('\n')+'\n'
const joined={core:list(),exported:list('b2'),theirs:({write})=>write('outputs/core.xml',list('e2'))}

test('an export that Git joins with the target without a conflict needs no new export',t=>{
  const {id,git,run,call,write,resolve,review,bash,head,target}=fixture(t,joined)
  resolve()
  assert.equal(git('show',':outputs/core.xml'),list('b2','e2').trim())
  for(const [name,data] of [['one side dropped',list('e2')],['a line added by hand',list('b2','e2','x')]]){
    write('outputs/core.xml',data)
    assert.match(call('verify',id,'none').stderr,/generated export/i,name)
  }
  write('outputs/core.xml',list('b2','e2'))
  // The exception covers this file only.
  write('outputs/other.xml','edited by hand')
  assert.match(call('verify',id,'none').stderr,/generated export/i)
  write('outputs/other.xml','base')
  assert.equal(run(...review()).phase,'ready-to-publish')
  assert.equal(bash('git add guide'),'')
  git('add','guide')
  assert.equal(bash('git commit -m merge'),'')
  git('commit','-qm','merge')
  assert.equal(git('log','-1','--format=%P'),head+' '+target)
})

test('a verified export that conflicts with the target needs a new export',t=>{
  const {id,run,call,write,reopen,merge}=fixture(t,{core:'base\n',exported:'exported here\n',
    theirs:({write})=>write('outputs/core.xml','exported on main\n')})
  const repair=reopen()
  assert.equal(merge().status,1)
  write('guide','start\nours\ntheirs\n')
  run('resolved',id,repair,'both sections kept')
  for(const data of ['exported here\nexported on main\n','exported here\n','exported on main\n']){
    write('outputs/core.xml',data)
    assert.match(call('verify',id,'none').stderr,/generated export/i,data)
  }
})

test('a clean join with generated work from before the run still needs an export',t=>{
  const {id,git,call,resolve}=fixture(t,{core:list(),ours:({write})=>write('outputs/core.xml',list('b2')),theirs:joined.theirs})
  resolve()
  assert.equal(git('show',':outputs/core.xml'),list('b2','e2').trim())
  assert.match(call('verify',id,'none').stderr,/generated export/i)
})

test('only the fetched PR target can be merged, as one commit on the linked head',t=>{
  const {id,git,call,write,run,reopen,merge}=fixture(t)
  git('switch','-qc','other','main')
  git('commit','--allow-empty','-qm','not on the target')
  git('switch','-q','topic')
  const repair=reopen()
  assert.equal(merge('other').status,1)
  write('guide','start\nours\ntheirs\n')
  run('resolved',id,repair,'both sections kept')
  assert.match(call('verify',id,'none').stderr,/not on the fetched PR target/)
  // A remote branch of another name does not count either.
  git('update-ref','refs/remotes/origin/other','other')
  assert.match(call('verify',id,'none').stderr,/not on the fetched PR target/)
  git('merge','--abort')
  git('commit','--allow-empty','-qm','another commit')
  assert.equal(merge().status,1)
  write('guide','start\nours\ntheirs\n')
  assert.match(call('verify',id,'none').stderr,/linked PR head/)
})

test('leftover conflict markers and a changed merge block publication',t=>{
  const {id,git,run,call,bash,write,review,reopen,merge,resolve}=fixture(t)
  const repair=reopen()
  assert.equal(merge().status,1)
  write('guide','start\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> origin/main\n')
  run('resolved',id,repair,'not really')
  assert.match(call(...review()).stderr,/Conflict markers remain in guide/)
  const token=run('report',id).run.candidate.token
  run('revise',id,token,'blocker','markers','guide|end|remove markers|read the guide')
  write('guide','start\nours\ntheirs\n')
  run('resolved',id,run('report',id).repair.current.id,'markers removed')
  const publish=review()
  assert.equal(run(...publish).phase,'ready-to-publish')
  git('add','guide')
  // Losing the merge state would turn the target's work into our own commit.
  git('merge','--quit')
  assert.match(bash('git commit -m squashed'),/merge in progress changed/)
  git('commit','-qm','squashed')
  assert.match(bash('git push origin topic'),/reviewed parent/)
})

test('a candidate is stale once its merge state changes',t=>{
  const {id,git,run,call,resolve}=fixture(t)
  resolve()
  const {candidate}=run('verify',id,'none')
  assert.equal(candidate.merging.length,1)
  git('merge','--quit')
  assert.match(call('final',id,candidate.token,'reviewer',gate).stderr,/Stale candidate/)
})

for(const kind of ['build-feature','fix-bug'])test(kind+' binds target history to the PR repository, not a same-named branch of a fork',t=>{
  const {id,git,call,reopen,bash,run,write,merge,target}=fixture(t,{kind})
  const repair=reopen()
  git('remote','add','fork','https://dev.azure.com/example/Project/_git/fork')
  git('update-ref','refs/remotes/fork/main',target)
  const command='git -c core.fsmonitor=false merge --no-commit --no-ff '
  assert.match(bash(command+'fork/main'),/PR target/)
  assert.match(bash('git merge origin/main'),/--no-commit/)
  assert.match(bash(command+'origin/main','delivery:developer'),/coordinator/)
  assert.equal(bash(command+'origin/main'),'')
  assert.equal(merge().status,1)
  write('guide','start\nours\ntheirs\n')
  run('resolved',id,repair,'both sections kept')
  git('update-ref','refs/remotes/origin/main','HEAD')
  assert.match(call('verify',id,'none').stderr,/not on the fetched PR target/)
  git('update-ref','refs/remotes/origin/main',target)
  git('remote','set-url','origin','https://dev.azure.com/example/other/_git/project')
  assert.match(call('verify',id,'none').stderr,/PR remote/)
  git('remote','set-url','origin','https://dev.azure.com/example/Project/_git/project')
  assert.equal(call('verify',id,'none').status,0)
})

for(const kind of ['build-feature','fix-bug'])test(kind+' reopens a verified local-policy PR only with the observed head',t=>{
  const {id,git,call,run,resolve,review,head,actor,path,original,snapshot,options}=fixture(t,{kind,local:true})
  assert.match(call('reopen',id,'problem','--open-head=wrong','guide|end|merge|read').stderr,/unchanged local head/)
  resolve()
  const prepared=run(...review())
  assert.equal(prepared.prPreparation.model,'haiku')
  git('add','guide')
  git('commit','-qm','resolved')
  const next=git('rev-parse','HEAD')
  const text=run('pr-text',id,'--fallback=unavailable')
  assert.equal(text.prepared,true)
  const linked=run('link',id,url,'main',next)
  assert.equal(linked.phase,'complete')
  assert.equal(linked.publicationCheck.action,'refresh-existing')
  assert.notEqual(next,head)
  assert.equal(run('report',id).run.ci.results,undefined)
  snapshot(next,original,false)
  assert.match(call('pr-options',id,path,'restore',actor).stderr,/pr-sync/)
  const result=run('pr-sync',id,path)
  assert.equal(result.status,'update')
  assert.equal(result.body,'Human intro\n'+text.body+'\nHuman checklist')
  snapshot(next,result.body,false)
  assert.equal(run('pr-sync',id,path).status,'verified')
  assert.deepEqual(run('pr-options',id,path,'restore',actor).patch.completionOptions,options)
  snapshot(next,original,false)
  assert.match(call('pr-options',id,path,'restore',actor).stderr,/pr-sync/)
  snapshot(next,result.body,true)
  assert.equal(run('pr-options',id,path,'verify',actor).status,'verified')
})
