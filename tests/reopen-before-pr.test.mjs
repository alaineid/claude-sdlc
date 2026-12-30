import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {keepCheckedCommit,verifyGenerated} from '../plugins/delivery/scripts/generated.mjs'
import {onAzure} from '../plugins/delivery/scripts/pr-remote.mjs'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const azure='git@ssh.dev.azure.com:v3/example/Project/project'
const github='git@github.com:example/project.git'
const gate='node --version'
const session='reopen-session'
const short='CI|api|run build'

// A reviewed change with one project export, up to the publication checkpoint.
function fixture(t,{remote=azure,criteria=1,kind='build-feature',local=false}={}){
  const cwd=mkdtempSync(join(tmpdir(),'delivery reopen '))
  t.after(()=>rmSync(cwd,{force:true,recursive:true}))
  const opts={cwd,encoding:'utf8',env:{PATH:process.env.PATH,HOME:cwd,GIT_CONFIG_NOSYSTEM:'1'},stdio:['pipe','pipe','pipe']}
  const git=(...args)=>execFileSync('git',['-c','user.email=test@example.invalid','-c','user.name=Test','-c','commit.gpgsign=false',
    '-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',...args],opts).trim()
  const write=(file,data)=>writeFileSync(join(cwd,file),data)
  git('init','-q','-b','main')
  mkdirSync(join(cwd,'outputs'))
  write('CLAUDE.md','**\x60outputs/\x60** is generated. Never edit it by hand.\n')
  write('outputs/core.xml','base')
  write('api','before')
  write('guide','start\n')
  git('add','.')
  git('commit','-qm','base')
  git('remote','add','origin',remote)
  git('switch','-qc','topic')
  const call=(...args)=>spawnSync(process.execPath,[root+'scripts/run.mjs',...args],opts)
  const run=(...args)=>{
    const r=call(...args)
    assert.equal(r.status,0,args[0]+' '+r.stderr)
    return JSON.parse(r.stdout)
  }
  const hook=(name,event)=>execFileSync(process.execPath,[root+'hooks/'+name+'.mjs'],
    {...opts,input:JSON.stringify({cwd,session_id:session,...event})})
  const {id}=run('start',kind,session,'standard','pr','none','outcome',...Array.from({length:criteria},(_,i)=>'records '+(i+1)))
  if(!local)run('policy',id,'hybrid','trusted project instructions','project-build')
  run('implement',id,'one outcome',gate)
  const generate=text=>{
    const command='node generate.js core'
    run('generate',id,command,'outputs/core.xml')
    write('outputs/core.xml',text)
    hook('observe',{hook_event_name:'PostToolUse',tool_name:'Bash',tool_input:{command},tool_response:{exitCode:0}})
  }
  // Review and test the current files. Returns the prepublish arguments for the given evidence row.
  const review=()=>{
    const {candidate:{token}}=run('verify',id,'none')
    const {checks:{checkId}}=run('final',id,token,'reviewer',gate)
    hook('preflight',{hook_event_name:'PreToolUse',tool_name:'Bash',agent_type:'delivery:tester',agent_id:'worker',tool_input:{command:gate}})
    hook('usage',{agent_id:'worker',agent_type:'delivery:tester',hook_event_name:'SubagentStop',last_assistant_message:
      'DELIVERY '+checkId+' '+Array.from({length:criteria},(_,i)=>'R'+(i+1)+(local?'=PASS':'=CI')).join(' ')+' G1=PASS SCOPE=PASS'})
    return row=>[local?'finish':'prepublish',id,token,'reviewer,tester',...Array(criteria).fill(row)]
  }
  const commit=(...paths)=>{
    git('add','--',...paths)
    git('commit','-qm','change')
    return git('rev-parse','HEAD')
  }
  const reopen=()=>{
    const {repair}=run('reopen',id,'Shorten the evidence rows','guide|start|add the missing line|read the guide')
    write('guide','start\nadded\n')
    run('resolved',id,repair.current.id,'line added')
  }
  return {cwd,id,git,write,call,run,generate,review,commit,reopen,report:()=>run('report',id).run}
}
const kinds=['build-feature','fix-bug']
const refused=/committed before verification/

for(const kind of kinds)test(kind+' reopens only a checked commit before a PR exists',t=>{
  const f=fixture(t,{kind})
  f.write('api','changed')
  f.generate('exported')
  f.run(...f.review()(short))
  const head=f.commit('api','outputs/core.xml')
  assert.equal(f.run('pr-text',f.id,'--fallback=unavailable').head,head)
  f.reopen()
  const publish=f.review()
  const saved=f.report()
  assert.equal(saved.ci.history.at(-1).checkedHead,head)
  assert.deepEqual(saved.ci.history.at(-1).exportPlan.paths,['outputs/core.xml'])
  assert.equal(saved.exportPlan,undefined)
  assert.equal(f.run(...publish(short)).phase,'ready-to-publish')
  // The next round starts from the second commit, and still creates the first PR.
  const next=f.commit('guide')
  assert.equal(f.run('pr-text',f.id,'--fallback=unavailable').head,next)
  assert.equal(f.run('link',f.id,'https://dev.azure.com/example/Project/_git/project/pullrequest/47','main',next).phase,'ci-pending')
})

test('a reopened run without a PR can export again, and an edit by hand is still refused',t=>{
  const f=fixture(t)
  f.write('api','changed')
  f.generate('exported')
  f.run(...f.review()(short))
  f.commit('api','outputs/core.xml')
  f.run('pr-text',f.id,'--fallback=unavailable')
  f.reopen()
  f.write('outputs/core.xml','by hand')
  assert.match(f.call('verify',f.id,'none').stderr,/generated export evidence/)
  f.write('outputs/core.xml','exported')
  f.generate('exported again')
  assert.equal(f.run(...f.review()(short)).phase,'ready-to-publish')
})

test('an export committed without that check is still refused',t=>{
  const unchecked=fixture(t)
  unchecked.write('api','changed')
  unchecked.generate('exported')
  unchecked.run(...unchecked.review()(short))
  unchecked.commit('api','outputs/core.xml')
  unchecked.reopen()
  assert.match(unchecked.call('verify',unchecked.id,'none').stderr,refused)

  const later=fixture(t)
  later.write('api','changed')
  later.generate('exported')
  later.run(...later.review()(short))
  later.commit('api','outputs/core.xml')
  later.run('pr-text',later.id,'--fallback=unavailable')
  later.reopen()
  later.write('outputs/core.xml','another')
  later.commit('outputs/core.xml')
  assert.match(later.call('verify',later.id,'none').stderr,refused)
})

test('prepublish refuses a section too long for Azure DevOps and accepts shorter rows',t=>{
  const long='CI|'+'a'.repeat(480)+'|'+'b'.repeat(480)
  const f=fixture(t,{criteria:5})
  f.write('api','changed')
  const publish=f.review()
  const result=f.call(...publish(long))
  assert.equal(result.status,1)
  assert.match(result.stderr,/section would be \d+ characters\. Azure DevOps allows 4000/)
  // Nothing was published or recorded, so the same command can be repeated.
  assert.equal(f.report().phase,'review')
  assert.equal(f.run(...publish(short)).phase,'ready-to-publish')

  const other=fixture(t,{kind:'fix-bug',criteria:5,remote:github})
  other.write('api','changed')
  assert.equal(other.run(...other.review()(long)).phase,'ready-to-publish')
})

test('pr-text refuses a template that makes the description too long for Azure DevOps',t=>{
  const f=fixture(t)
  f.write('api','changed')
  f.run(...f.review()(short))
  const head=f.commit('api')
  const path=join(f.cwd,'.git','template.md'),option='--template='+path
  writeFileSync(path,'n'.repeat(4000)+'\n{{delivery}}')
  assert.match(f.call('pr-text',f.id,'--fallback=unavailable',option).stderr,/description is \d+ characters.*section takes \d+/)
  assert.equal(f.report().publicationText,undefined)
  writeFileSync(path,'Notes\n{{delivery}}')
  const text=f.run('pr-text',f.id,'--fallback=unavailable',option)
  assert.equal(text.head,head)
  assert.ok(readFileSync(text.bodyFile,'utf8').length<=4000)
})

test('the PR destination wins over unrelated mirrors in either direction',t=>{
  const f=fixture(t)
  assert.equal(onAzure(f.cwd),true)
  f.git('remote','add','mirror',github)
  assert.equal(onAzure(f.cwd),true)
  const run={candidate:{branch:'topic'}}
  f.git('config','branch.topic.remote','mirror')
  assert.equal(onAzure(f.cwd,run),false)
  f.git('config','remote.pushDefault','origin')
  assert.equal(onAzure(f.cwd,run),true)
  f.git('config','branch.topic.pushRemote','mirror')
  assert.equal(onAzure(f.cwd,run),false)
  assert.equal(onAzure(f.cwd,run,'origin'),true)
  assert.equal(onAzure(f.cwd,{ci:{previousPR:{host:'github'}}}),false)
  assert.equal(onAzure(f.cwd,{pr:{url:'https://dev.azure.com/org/p/_git/repo/pullrequest/8'}}),true)
  assert.throws(()=>onAzure(f.cwd,run,'--bad'),/verified PR destination/)
  f.git('remote','remove','origin')
  assert.equal(onAzure(f.cwd),false)
  f.git('remote','remove','mirror')
  assert.equal(onAzure(f.cwd),false)
})

for(const kind of kinds)test(kind+' uses the selected Azure remote for both the section and the full template',t=>{
  const f=fixture(t,{kind,criteria:5,remote:github})
  f.git('remote','add','target',azure)
  f.write('api','changed')
  const cmd=f.review(),large=cmd('CI|'+'a'.repeat(480)+'|'+'b'.repeat(480))
  const pick='--pr-remote=target'
  assert.match(f.call(...large,'--pr-remote=unknown').stderr,/verified PR destination/)
  assert.match(f.call(...large,pick).stderr,/Azure DevOps allows 4000/)
  assert.equal(f.report().phase,'review')
  f.run(...cmd(short),pick)
  f.commit('api')
  const args=['pr-text',f.id,'--fallback=unavailable'],n=f.run(...args).body.length
  const path=join(f.cwd,'.git','exact.md'),option='--template='+path
  writeFileSync(path,'x'.repeat(4001-n)+'{{delivery}}')
  assert.match(f.call(...args,option).stderr,/description is 4001 characters/)
  writeFileSync(path,'x'.repeat(4000-n)+'{{delivery}}')
  assert.equal(f.run(...args,option).body.length,4000)
})

test('a checked commit cannot replace unrelated history or survive a change of candidate',t=>{
  const f=fixture(t)
  const current=f.git('rev-parse','HEAD')
  f.write('api','feature')
  const later=f.commit('api')
  const last={local:{token:'original'}}
  const run={ci:{history:[last]},protectedPaths:['outputs'],publicationText:{head:later,token:'stale',payload:'a'.repeat(64)}}
  keepCheckedCommit(run)
  assert.equal(last.checkedHead,undefined)
  run.publicationText.token='original'
  delete run.publicationText.payload
  keepCheckedCommit(run)
  assert.equal(last.checkedHead,undefined)
  run.publicationText.payload='a'.repeat(64)
  keepCheckedCommit(run)
  assert.equal(last.checkedHead,later)
  assert.throws(()=>verifyGenerated({git:true,root:f.cwd},run,{paths:{}},{head:current}),/no longer on this branch/)
})

test('review-pr reports Azure length and rechecks earlier export evidence without executing PR code or changing a checkout',t=>{
  const f=fixture(t)
  f.git('remote','add','mirror',github)
  const head=f.git('rev-parse','HEAD'),target='a'.repeat(40)
  const before=f.git('status','--porcelain')
  const snapshot=join(f.cwd,'.git','facts.json')
  const plan=(url,count)=>{
    const json=JSON.stringify({url,target,head,base:'main',body:'x'.repeat(count)})
    writeFileSync(snapshot,json)
    const result=execFileSync(process.execPath,[root+'scripts/review-pr.mjs',target,head,'standard','none','--pr-facts='+snapshot],
      {cwd:f.cwd,encoding:'utf8',env:{PATH:process.env.PATH,HOME:f.cwd}})
    assert.equal(readFileSync(snapshot,'utf8'),json)
    return JSON.parse(result)
  }
  const url='https://dev.azure.com/example/Project/_git/project/pullrequest/47'
  const oversized=plan(url,4001)
  assert.match(oversized.flags.join(' '),/exceeds 4000/)
  assert.match(oversized.reviewers[0].prompt,/previously checked commit/)
  assert.doesNotMatch(plan(url,4000).flags.join(' '),/exceeds 4000/)
  assert.doesNotMatch(plan('https://github.com/example/project/pull/1',4001).flags.join(' '),/exceeds 4000/)
  assert.equal(f.git('status','--porcelain'),before)
  assert.equal(f.report().phase,'working')
})

for(const kind of kinds)test(kind+' can shorten local test evidence without spending another test attempt',t=>{
  const f=fixture(t,{kind,criteria:5,local:true})
  f.git('remote','add','mirror',github)
  f.write('api','changed')
  const finish=f.review()
  const long='PASS|'+'a'.repeat(480)+'|'+'b'.repeat(480)
  assert.match(f.call(...finish(long)).stderr,/Azure DevOps allows 4000/)
  assert.equal(f.report().phase,'review')
  assert.equal(f.run(...finish('PASS|api|checked locally')).phase,'complete')
})

test('an earlier version reopened before it could record the checked head',t=>{
  const f=fixture(t)
  f.generate('exported')
  f.run(...f.review()(short))
  const head=f.commit('outputs/core.xml')
  f.run('pr-text',f.id,'--fallback=unavailable')
  f.reopen()
  // Reconstruct the persisted layout from before checkedHead was introduced.
  const path=join(f.cwd,'.git','delivery-v1',f.id+'.json')
  const run=JSON.parse(readFileSync(path,'utf8')),entry=run.ci.history.at(-1)
  run.exportPlan=entry.exportPlan
  delete entry.exportPlan
  delete entry.checkedHead
  writeFileSync(path,JSON.stringify(run))
  f.review()
  assert.equal(f.report().ci.history.at(-1).checkedHead,head)
})
