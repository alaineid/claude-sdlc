import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'
import {cpSync,realpathSync,renameSync,readFileSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs'
import {fixture,plugin,session} from './delivery-fixture.mjs'

function inspect(f,root,...args){
  return spawnSync(process.execPath,[join(root,'scripts/inspect.mjs'),...args],
    {cwd:f.cwd,encoding:'utf8',env:{HOME:f.cwd,PATH:process.env.PATH,CLAUDE_PLUGIN_ROOT:f.cwd}})
}

for(const kind of ['build-feature','fix-bug','review-pr'])test(kind+' looks up Delivery documentation separately from checkout evidence',t=>{
  const f=fixture(t,kind==='review-pr'?'fix-bug':kind)
  f.write('fake.md','pr-facts CHECKOUT_ONLY')
  const extra={session_id:session+'-new'}
  const prompt=f.hook('approval','',{}, {...extra,hook_event_name:'UserPromptSubmit',prompt:'/delivery:'+kind+' 4'})
  assert.match(prompt.additionalContext,/docs <literal>/)
  assert.match(readFileSync(join(plugin,'skills',kind,'SKILL.md'),'utf8'),/inspect\.mjs" docs/)
  const before=f.git('status','--porcelain')
  const search=(...args)=>{
    const res=inspect(f,plugin,...args)
    assert.equal(res.status,0,res.stderr)
    return JSON.parse(res.stdout)
  }
  const result=search('docs','pr-facts')
  assert.ok(result.matches.some(m=>m.startsWith('skills/review-pr/SKILL.md:')&&m.includes('pr-facts')))
  assert.doesNotMatch(JSON.stringify(result),/CHECKOUT_ONLY/)
  assert.deepEqual(search('search',join(plugin,'.'),'pr-facts','*.md'),result)
  assert.deepEqual(search('docs','NOT_FOUND_*[foo]'),{matches:[],truncated:false})
  assert.match(JSON.stringify(search('search','.','pr-facts','*.md')),/CHECKOUT_ONLY/)
  assert.equal(f.git('status','--porcelain'),before)
  if(kind==='review-pr'){
    assert.equal(f.pre('node "'+plugin+'scripts/inspect.mjs" docs "pr-facts"',extra),undefined)
    assert.match(f.pre('node "'+plugin+'scripts/schedule.mjs" '+f.start.id+' '+session+' G1 --wait',extra),/read-only/)
    assert.match(f.pre('ghp pr edit 4 --body edited',extra),/read-only/)
  }else assert.match(f.run('dispatch',kind==='fix-bug'?'diagnostician':'analyst','low','Check guard').prompt,/docs <literal>/)
})

test('plugin docs accepts no external paths or arbitrary filters and follows no linked files or directories',t=>{
  const f=fixture(t,'fix-bug')
  const root=join(realpathSync(f.cwd),'installed')
  cpSync(plugin,root,{recursive:true})
  for(const args of [['docs'],['docs',''],['docs','bad\nterm'],['docs','a'.repeat(401)],['docs','x','../'],
    ['search',root,'x','*.js'],['search',root+'/../installed','x','*.md'],['search',f.cwd,'x','*.md'],['search',root+'/agents','x','*.md']])
    assert.notEqual(inspect(f,root,...args).status,0,JSON.stringify(args))
  f.write('leak.md','FORBIDDEN_MARKER')
  for(const name of ['extra.md','tracking.md']){
    if(name==='tracking.md')unlinkSync(join(root,name))
    symlinkSync(join(f.cwd,'leak.md'),join(root,name))
  }
  const agent=join(root,'agents')
  const moved=join(f.cwd,'outside')
  renameSync(agent,moved)
  writeFileSync(join(moved,'tester.md'),'FORBIDDEN_MARKER')
  symlinkSync(moved,agent)
  const result=inspect(f,root,'docs','FORBIDDEN_MARKER')
  assert.equal(result.status,0,result.stderr)
  assert.deepEqual(JSON.parse(result.stdout).matches,[])
  assert.equal(JSON.parse(result.stdout).truncated,true)
  writeFileSync(join(root,'workflow.md'),('x'.repeat(600)+'NEEDLE\n').repeat(50))
  const {matches,truncated}=JSON.parse(inspect(f,root,'docs','NEEDLE').stdout)
  assert.equal(matches.length,40)
  assert.equal(truncated,true)
  assert.ok(matches.every(m=>m.length<=300&&m.includes('NEEDLE')))
})
