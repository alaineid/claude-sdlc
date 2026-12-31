import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {generatedWrite} from '../plugins/delivery/scripts/generated.mjs'

const SITE='solutions/example-site'
const EXPORT='solutions/ExampleReview'

function refused(protectedPaths,tool,input,settings=[SITE],prepare=()=>{}){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'delivery-hand-')))
  try{
    for(const dir of [SITE,EXPORT])mkdirSync(join(root,dir),{recursive:true})
    const git=(...args)=>execFileSync('git',args,{cwd:root,stdio:'ignore'})
    git('init','-q')
    for(const path of settings)git('config','--local','--add','delivery.handWritten',path)
    prepare(root)
    return generatedWrite({root,protectedPaths},root,tool,input)!==undefined
  }finally{rmSync(root,{recursive:true,force:true})}
}

test('the hand-written site folder can be edited while the exports beside it stay protected',()=>{
  const at=file_path=>['Write',{file_path}]
  assert.equal(refused(['solutions'],...at(SITE+'/.powerpages-site/server-logic/a/a.js')),false)
  assert.equal(refused(['solutions'],...at(SITE+'/server-logic-ownership.json')),false)
  assert.equal(refused(['solutions'],...at(EXPORT+'/Other/Customizations.xml')),true)
  assert.equal(refused(['solutions'],...at(EXPORT+'_managed/Other/Solution.xml')),true)
  assert.equal(refused(['solutions'],...at(SITE+'-copy/a.xml')),true)
  assert.equal(refused(['solutions'],...at(SITE+'/../ExampleReview/a.xml')),true)
})

test('shell writes follow the same rule',()=>{
  const run=command=>refused(['solutions'],'Bash',{command})
  assert.equal(run('cp /tmp/a.js '+SITE+'/a.js'),false)
  assert.equal(run('cp /tmp/a.xml '+EXPORT+'/a.xml'),true)
  assert.equal(run('rm -r solutions'),true)
})

test('a root named inside the site folder is still protected',()=>{
  assert.equal(refused(['solutions',SITE+'/out'],'Write',{file_path:SITE+'/out/a.js'}),true)
  assert.equal(refused(['solutions',SITE],'Write',{file_path:SITE+'/a.js'}),true)
})

test('without a usable setting in this clone the folder stays protected',()=>{
  const site=['Write',{file_path:SITE+'/a.js'}]
  assert.equal(refused(['solutions'],...site,[]),true)
  // An exemption must be below the protected root, and must be a plain relative path.
  for(const path of ['solutions','.','..','../solutions/example-site','/','solutions/*',''])
    assert.equal(refused(['solutions'],...site,[path]),true,path)
  assert.equal(refused(['solutions'],...site,['Solutions/Example-Site/']),false)
  assert.equal(refused(['solutions'],...site,['solutions/other',SITE]),false)
  // A file in the checkout cannot supply the setting.
  assert.equal(refused(['solutions'],...site,[],root=>writeFileSync(join(root,'.gitconfig'),'[delivery]\n\thandWritten = '+SITE+'\n')),true)
  assert.equal(refused(['solutions'],...site,[SITE],root=>rmSync(join(root,'.git'),{recursive:true})),true)
})

test('a delivery cannot grant itself the exemption, but can read it',()=>{
  const run=command=>refused(['solutions'],'Bash',{command},[])
  assert.equal(run('git config --local --add delivery.handWritten '+SITE),true)
  assert.equal(run('git status && git -C . config set Delivery.HandWritten '+SITE),true)
  assert.equal(run('git config --local --get-all delivery.handWritten'),false)
})
