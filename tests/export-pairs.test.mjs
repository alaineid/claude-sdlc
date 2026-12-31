import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {fixture,plugin} from './delivery-fixture.mjs'
import {exportPairs} from '../plugins/delivery/scripts/export-pairs.mjs'

const roots=['outputs/Catalog','outputs/Catalog_managed']
function folders(f){
  for(const root of roots)mkdirSync(join(f.cwd,root,'Forms'),{recursive:true})
}
function generate(f){
  for(let i=0;i<87;i++)for(const root of roots)f.write(root+'/'+i+'.xml','<row id="'+i+'"/>')
  for(const form of ['card','main','quick']){
    f.write(roots[0]+'/Forms/'+form+'.xml','<label description="Example"/>')
    f.write(roots[1]+'/Forms/'+form+'_managed.xml','<label description=""/>')
  }
}
function check(summary){
  assert.equal(summary.paired,90)
  assert.equal(summary.identical,87)
  assert.equal(summary.different,3)
  assert.equal(summary.suffixPairs,3)
  assert.equal(summary.oneSided,0)
  assert.equal(summary.omitted,0)
  assert.equal(summary.examples.length,3)
  for(const {reason,paths} of summary.examples){
    assert.equal(reason,'different')
    assert.equal(paths[1],paths[0].replace('Catalog/','Catalog_managed/').replace('.xml','_managed.xml'))
  }
  assert.doesNotMatch(JSON.stringify(summary),/description=|<label/)
}

for(const kind of ['build-feature','fix-bug'])test(kind+' compares every changed export pair at freeze and passes differences to independent reviewers',t=>{
  const f=fixture(t,kind)
  f.run('implement','export')
  folders(f)
  const command='pwsh ./tools/Export-Unpack-Catalog.ps1'
  const tool={tool_use_id:'sample_export'}
  f.run('generate',command,...roots)
  assert.equal(f.hook('preflight','Bash',{command},tool).permissionDecision,undefined)
  generate(f)
  f.post(command,{exitCode:0},tool)
  const result=f.run('verify','none')
  assert.equal(result.exportReview.files,180)
  assert.equal(result.exportReview.origin,'observed')
  check(result.reviewEvidence.exportPairs)
  const {reviewers}=f.run('dispatch','reviewers','high','Review changes','--inline')
  for(const reviewer of reviewers)assert.match(reviewer.prompt,/"suffixPairs":3.*"different":3.*card_managed\.xml/)
  f.write(roots[1]+'/Forms/card_managed.xml','<label description="Example"/>')
  assert.ok(f.call('verify','none').status,'pairing cannot waive drift')
})

test('review-pr compares exact PR blob IDs even from a different checkout and reports missing evidence',t=>{
  const f=fixture(t,'build-feature')
  const base=f.git('rev-parse','HEAD').trim()
  folders(f)
  generate(f)
  f.git('add','outputs')
  f.git('commit','-qm','Export')
  const head=f.git('rev-parse','HEAD').trim()
  f.git('checkout','-q','--detach',base)
  const read=(id,...options)=>JSON.parse(execFileSync(process.execPath,
    [plugin+'scripts/review-pr.mjs',base,id,'standard','data',...options],{cwd:f.cwd,encoding:'utf8'}))
  for(const options of [[],['--compact']]){
    const plan=read(head,...options)
    check(plan.exportPairs)
    for(const reviewer of plan.reviewers)assert.match(reviewer.prompt,/card_managed\.xml/)
  }
  assert.ok(read('1'.repeat(40)).exportPairs.unavailable)
  assert.equal(f.git('status','--porcelain'),'')
  assert.equal(f.git('rev-parse','HEAD').trim(),base)
})

test('pairing reports unsupported, deleted, ambiguous and one-sided paths without assuming that they match',()=>{
  const files=new Map([
    ['unmanaged/a.xml','A'],['managed/a.xml','A'],['managed/a_managed.xml','A'],
    ['unmanaged/b.xml','B'],['managed/b_managed.xml','B'],
    ['unmanaged/c.xml',null],['managed/c_managed.xml',null],
    ['unmanaged/d.xml','deleted'],['managed/d.xml','deleted'],
    ['unmanaged/e.xml','E'],['other/ignored.xml','ignore']
  ])
  const result=exportPairs(files)
  assert.equal(result.identical,2)
  assert.equal(result.paired,4)
  assert.equal(result.suffixPairs,2)
  assert.equal(result.unsupported,1)
  assert.equal(result.oneSided,2)
  assert.equal(result.deleted,1)
  assert.equal(exportPairs(new Map([['app/form.xml','A']])),undefined)
  assert.equal(exportPairs(new Map([['outputs/Catalog/x.xml','x']]),roots).oneSided,1)
  assert.equal(exportPairs(new Map([['out/ordinary/x','A'],['out/managed/x','A']]),
    ['out'],['out/ordinary','out/managed']).identical,1)
})

test('large exports count every difference and disclose omitted examples within a bounded summary',()=>{
  const files=new Map()
  for(let i=0;i<500;i++){
    files.set('sample/'+i+'.xml','A')
    files.set('sample_managed/'+i+'_managed.xml','B')
  }
  const result=exportPairs(files)
  assert.equal(result.different,500)
  assert.equal(result.omitted+result.examples.length,500)
  assert.ok(JSON.stringify(result).length<2000)
})
