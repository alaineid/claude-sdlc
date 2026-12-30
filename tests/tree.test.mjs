import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {mkdtempSync,rmSync,symlinkSync,writeFileSync,chmodSync,readFileSync,existsSync} from 'node:fs'
import {project,snapshot} from '../plugins/delivery/scripts/store.mjs'
import {reviewedTree,checkCommit} from '../plugins/delivery/scripts/tree.mjs'

function fixture(t,initial=true){
  const cwd=mkdtempSync(join(tmpdir(),'delivery tree '))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const git=(...args)=>execFileSync('git',['-c','user.email=test@example.invalid','-c','user.name=Test',
    '-c','core.hooksPath=/dev/null',...args],{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
  git('init','-q','-b','topic')
  const p=project(cwd)
  const write=(file,content='draft')=>writeFileSync(join(cwd,file),content)
  const commit=()=>{
    git('add','-A')
    git('commit','-qm','fixture')
    return git('rev-parse','HEAD')
  }
  const freeze=()=>{
    const manifest={}
    const candidate=snapshot(p,manifest)
    return {manifest,candidate}
  }
  if(initial){write('file');write('remove');commit()}
  return {p,cwd,git,write,freeze,commit}
}

test('reviewed tree matches exact committed bytes across staged, unstaged, new and deleted files',t=>{
  const {p,cwd,git,write,freeze,commit}=fixture(t)
  write('file','staged')
  git('add','file')
  write('file','reviewed bytes')
  rmSync(join(cwd,'remove'))
  write('new \tfile',Buffer.from([255,0,1]))
  chmodSync(join(cwd,'new \tfile'),0o755)
  symlinkSync('new \tfile',join(cwd,'link'))
  const run=freeze()
  const index=()=>readFileSync(join(cwd,'.git','index'))
  const original=index()
  const plan=JSON.parse(JSON.stringify(reviewedTree(p,run)))
  assert.doesNotMatch(JSON.stringify(plan),/reviewed bytes/)
  assert.deepEqual(index(),original)
  const head=commit(),published=index()
  checkCommit(p,run,plan,head)
  assert.deepEqual(index(),published)
  assert.throws(()=>checkCommit(p,run,plan,run.candidate.head),/head/i)
  git('switch','-q','-c','other')
  assert.throws(()=>checkCommit(p,run,plan,head),/branch/i)
})

test('existing reviewed HEAD and a first root commit work without an extra commit',t=>{
  for(const initial of [true,false]){
    const {p,freeze,write,commit}=fixture(t,initial)
    if(!initial)write('file')
    const run=freeze()
    const plan=reviewedTree(p,run)
    checkCommit(p,run,plan,initial?run.candidate.head:commit())
  }
})

for(const change of ['extra','bytes','mode','link','missing','untracked','index','amend','additional commit']){
  test('reject '+change+' after review',t=>{
    const {p,cwd,write,git,freeze,commit}=fixture(t)
    write('new','approved')
    symlinkSync('new',join(cwd,'link'))
    const run=freeze(),plan=reviewedTree(p,run)
    if(change==='extra')write('extra')
    if(change==='bytes')write('new','other')
    if(change==='mode')chmodSync(join(cwd,'new'),0o755)
    if(change==='link'){rmSync(join(cwd,'link'));symlinkSync('file',join(cwd,'link'))}
    if(change==='missing')rmSync(join(cwd,'new'))
    if(change==='amend')git('commit','--amend','-qm','different parent')
    const head=commit()
    if(change==='untracked')write('untracked')
    if(change==='index'){write('file','other');git('add','file');write('file')}
    if(change==='additional commit')git('commit','--allow-empty','-qm','another')
    assert.throws(()=>checkCommit(p,run,plan,change==='additional commit'?git('rev-parse','HEAD'):head),/review|clean|index|parent/i)
  })
}

test('current candidate, unchanged tracked files and index must still match at publication',t=>{
  const {p,git,write,freeze}=fixture(t)
  write('new','first')
  const run=freeze()
  write('new','late')
  assert.throws(()=>reviewedTree(p,run),/review|changed/i)
  write('new','first')
  write('file','late')
  assert.throws(()=>reviewedTree(p,run),/review|changed/i)
  write('file')
  git('add','new')
  assert.throws(()=>reviewedTree(p,run),/index/i)
})

test('proof never runs a configured clean filter',t=>{
  const {cwd,p,git,write,freeze,commit}=fixture(t)
  write('.gitattributes','file filter=probe\n')
  write('file','changed')
  const run=freeze()
  git('config','filter.probe.clean','touch probe-ran && cat')
  const plan=reviewedTree(p,run)
  assert.ok(!existsSync(join(cwd,'probe-ran')))
  git('config','--unset','filter.probe.clean')
  const head=commit()
  git('config','filter.probe.clean','touch probe-ran && cat')
  checkCommit(p,run,plan,head)
  assert.ok(!existsSync(join(cwd,'probe-ran')))
})

test('Git links are refused without inspecting the nested checkout',t=>{
  const {p,git,freeze}=fixture(t)
  const head=git('rev-parse','HEAD')
  git('update-index','--add','--cacheinfo','160000,'+head+',component')
  const run=freeze()
  assert.throws(()=>reviewedTree(p,run),/submodules/)
})
