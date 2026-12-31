import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {verifyGenerated} from '../plugins/delivery/scripts/generated.mjs'

// A main branch with one commit, where the run starts, and a task branch at the same commit.
function repository(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'delivery-moved-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const git=(...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false',
    '-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',...args],{cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
  const commit=(path,text)=>{
    mkdirSync(join(root,path,'..'),{recursive:true})
    writeFileSync(join(root,path),text)
    git('add','--',path)
    git('commit','-qm',path)
    return git('rev-parse','HEAD')
  }
  git('init','-qb','main')
  const start=commit('exports/a.xml','one')
  const fetched=()=>{
    git('update-ref','refs/remotes/origin/main','main')
    git('symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/main')
  }
  fetched()
  git('switch','-qc','task')
  const verify=(head=git('rev-parse','HEAD'),run={})=>
    verifyGenerated({root,git:true},{protectedPaths:['exports'],baseline:{head:start},...run},{paths:{}},{head})
  // Another task's export lands on main, and is fetched.
  const landed=()=>{
    git('switch','-q','main')
    const head=commit('exports/b.xml','two')
    git('switch','-q','task')
    fetched()
    return head
  }
  return {git,commit,verify,landed}
}
const refused=/committed before verification/

test('an export that landed on main is not the branch\'s own commit',t=>{
  const {git,verify,landed}=repository(t)
  landed()
  git('merge','-q','--ff-only','main')
  assert.doesNotThrow(()=>verify())
})

test('an export the branch committed is refused, also after it moved up to main',t=>{
  const {git,commit,verify,landed}=repository(t)
  landed()
  git('merge','-q','--ff-only','main')
  commit('exports/c.xml','own')
  assert.throws(()=>verify(),refused)
})

test('merging main in does not hide an export the branch committed before',t=>{
  const {git,commit,verify,landed}=repository(t)
  commit('exports/c.xml','own')
  assert.throws(()=>verify(),refused)
  landed()
  git('merge','-q','--no-edit','main')
  assert.throws(()=>verify(),refused)
})

test('an export on another branch, or without a recorded main branch, is still refused',t=>{
  const {git,commit,verify,landed}=repository(t)
  git('switch','-qc','other')
  commit('exports/c.xml','unreviewed')
  git('update-ref','refs/remotes/origin/other','other')
  git('switch','-q','task')
  git('merge','-q','--ff-only','other')
  assert.throws(()=>verify(),refused)
  git('reset','-q','--hard','main')
  landed()
  git('merge','-q','--ff-only','main')
  git('symbolic-ref','--delete','refs/remotes/origin/HEAD')
  assert.throws(()=>verify(),refused)
})

test('a linked pull request keeps its own starting point',t=>{
  const {git,verify,landed}=repository(t)
  const previousPR={head:git('rev-parse','HEAD')}
  landed()
  git('merge','-q','--ff-only','main')
  assert.throws(()=>verify(undefined,{ci:{previousPR}}),refused)
})
