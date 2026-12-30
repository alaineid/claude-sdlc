import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {readFileSync,mkdirSync,symlinkSync} from 'node:fs'
import {fixture,plugin,session} from './delivery-fixture.mjs'

const commands=['build-feature','fix-bug','review-pr']
function inspect(f,...args){
  return spawnSync(process.execPath,[join(plugin,'scripts/inspect.mjs'),'files',...args],{
    cwd:f.cwd,encoding:'utf8',env:{HOME:f.cwd,PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1'}})
}
function files(f,...args){
  const result=inspect(f,...args)
  assert.equal(result.status,0,result.stderr)
  return JSON.parse(result.stdout)
}

for(const kind of commands)test(kind+' uses the existing diff first and can inspect a different exact commit without changing the checkout',t=>{
  const f=fixture(t,kind==='review-pr'?'fix-bug':kind)
  const ask=prompt=>f.hook('approval','',{}, {session_id:session+'-command',prompt,hook_event_name:'UserPromptSubmit'})
  const notice=ask('/delivery:'+kind+' check scope')
  assert.match(notice.additionalContext,/diff.*files <full-sha>/)
  assert.match(notice.additionalContext,/ls-tree/)
  assert.equal(notice.permissionDecision,undefined)
  assert.equal(ask('unrelated question').additionalContext,undefined)
  const skill=readFileSync(join(plugin,'skills',kind,'SKILL.md'),'utf8')
  assert.match(skill,/inspect\.mjs" files <full-sha>/)
  const base=f.git('rev-parse','HEAD').trim()
  f.git('mv','CLAUDE.md','old name.md')
  f.write('outputs/line\nbreak.txt','never print this')
  symlinkSync('absent',join(f.cwd,'link'))
  f.git('add','.')
  f.git('commit','-qm','change')
  const head=f.git('rev-parse','HEAD').trim()
  f.git('rm','old name.md')
  f.write('local','untracked')
  f.write('outputs/core.xml','local edit')
  const index=readFileSync(join(f.cwd,'.git/index'))
  for(const commit of [base,head]){
    const result=files(f,commit)
    const expected=f.git('ls-tree','-r','--name-only','-z',commit).split('\0').filter(Boolean)
    assert.equal(result.status,'available')
    assert.equal(result.commit,commit)
    assert.deepEqual(result.paths,expected)
    assert.equal(result.truncated,false)
    assert.doesNotMatch(JSON.stringify(result),/never print this|local edit/)
  }
  assert.deepEqual(files(f,head,'outputs').paths,['outputs/core.xml','outputs/line\nbreak.txt'])
  assert.deepEqual(files(f,head,'missing').paths,[])
  assert.deepEqual(readFileSync(join(f.cwd,'.git/index')),index)
  if(kind==='review-pr'){
    const extra={session_id:'review-files-check'}
    f.hook('approval','',{}, {...extra,hook_event_name:'UserPromptSubmit',prompt:'/review-pr 4'})
    assert.match(f.pre('ghp pr edit 4 --body edited',extra),/read-only/)
  }else{
    const a=f.run('dispatch',kind==='fix-bug'?'diagnostician':'analyst','low','Identify impacted files')
    assert.match(a.prompt,/files <full-sha>/)
  }
})

test('revision inventory rejects expressions, options, non-commit objects and missing revisions without substituting HEAD',t=>{
  const f=fixture(t,'fix-bug')
  const head=f.git('rev-parse','HEAD').trim()
  for(const args of [[],['HEAD'],[head.slice(0,8)],[head+'~1'],['--all'],[head,'../'],[head,'/tmp'],[head,'--output=bad'],
      [head,':(glob)*'],[head,'dir','other'],[head,'--offset=-1'],[head,'dir/.git']])
    assert.notEqual(inspect(f,...args).status,0,JSON.stringify(args))
  for(const oid of ['a'.repeat(40),f.git('rev-parse','HEAD^{tree}').trim(),f.git('rev-parse','HEAD:CLAUDE.md').trim()]){
    const result=files(f,oid)
    assert.equal(result.status,'unavailable')
    assert.match(result.next,/host/)
    assert.equal(result.paths,undefined)
  }
})

test('file inventories page explicit commit paths and ignore local replace refs',t=>{
  const f=fixture(t,'build-feature')
  const previous=f.git('rev-parse','HEAD').trim()
  mkdirSync(join(f.cwd,'many'))
  for(let i=0;i<43;i++)f.write('many/'+String(i).padStart(2,'0')+'.js','export {}')
  f.git('add','many')
  f.git('commit','-qm','many paths')
  const head=f.git('rev-parse','HEAD').trim()
  f.git('replace',head,previous)
  const first=files(f,head,'many')
  assert.equal(first.total,43)
  assert.equal(first.paths.length,40)
  assert.equal(first.truncated,true)
  const second=files(f,head,'many','--offset='+first.nextOffset)
  assert.equal(second.truncated,false)
  assert.deepEqual(second.paths,['many/40.js','many/41.js','many/42.js'])
})
