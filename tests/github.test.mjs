import {file} from './github-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {unlinkSync,writeFileSync} from 'node:fs'
import {githubCLI} from '../plugins/delivery/scripts/github.mjs'

test('account selection is local, repository-bound and restricted to known wrappers',()=>{
  const select=(owner='sample-user',root='/tmp/work/tool',host='github.com')=>
    githubCLI('git@'+host+':'+owner+'/tool.git',root,owner,'tool')
  assert.equal(select(),'ghp')
  assert.equal(select('other'),'ghw')
  assert.equal(select('other','/tmp/work-other'),'ghp')
  assert.equal(select('example-org','/tmp'),'ghw')
  assert.equal(select('sample-user','/tmp','github-work'),'ghw')
  assert.equal(select('sample-user','/tmp','unknown'),undefined)
  assert.equal(githubCLI('https://github.com/other/tool','/tmp','sample-user','tool'),undefined)
  writeFileSync(file,'{')
  assert.equal(select(),undefined)
  unlinkSync(file)
  assert.equal(select(),'gh')
  assert.equal(select('other','/tmp','github-work'),undefined)
})
