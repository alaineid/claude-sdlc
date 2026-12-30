import './github-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {project,save} from '../plugins/delivery/scripts/store.mjs'
import {evidenceRead} from '../plugins/delivery/hooks/evidence.mjs'

const hook=fileURLToPath(new URL('../plugins/delivery/hooks/preflight.mjs',import.meta.url))
const head='a'.repeat(40)
const org='https://dev.azure.com/example'
const path=org+'/Board%20One'
const azpr={url:path+'/_git/service/pullrequest/1963',host:'azure',head}
const ghpr={url:'https://github.com/sample-user/service/pull/21',host:'github',head}
const rest='az rest --resource 499b84ac-1321-427f-aa17-267ca6975798 --url "'+path+'/_apis/build/builds'
const batch=rest+'?buildIds=3388,3389&api-version=7.1" --query "value[].{id:id,prSource:triggerInfo.\\"pr.sourceSha\\"}" -o json'
const azbuild='az pipelines build show --id 3388 --project "Board One" --org '+org+' --only-show-errors'
const prshow='az repos pr show --id 1963 --organization '+org
const sample=()=>({
  id:'a123456789',session:'current-session',workflowVersion:6,phase:'ci-verified',
  pr:azpr,testPolicy:{mode:'ci-only'},work:{gates:['fake']},verification:{final:true},
  ci:{suites:['Unit','Lint'],results:{head,builds:[
    {name:'Unit',status:'PASS',ref:'run 3388 on merge commit b02c884'},
    {name:'Lint',status:'PASS',ref:path+'/_build/results?buildId=3389'}
  ]}}
})

function fixture(t){
  const cwd=mkdtempSync(join(tmpdir(),'tester evidence '))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const git=(...args)=>execFileSync('git',args,{cwd})
  git('init','-q','-b','topic')
  const p=project(cwd)
  const run={...sample(),root:p.root}
  const persist=()=>save(p,run)
  persist()
  const probe=(command,extra={})=>{
    const input=JSON.stringify({cwd,session_id:run.session,agent_type:'delivery:tester',agent_id:'tester-1',
      tool_name:'Bash',tool_input:{command,description:'Support: verify the build'},...extra})
    const out=execFileSync(process.execPath,[hook],{input,encoding:'utf8',cwd})
    if(!out)return ''
    const result=JSON.parse(out).hookSpecificOutput
    assert.equal(result.permissionDecision,'deny')
    return result.permissionDecisionReason
  }
  return {git,run,persist,probe,cwd}
}

test('after CI the tester can read the matching local and Azure evidence without relaunching gates',t=>{
  const {probe,cwd,persist,run}=fixture(t)
  writeFileSync(join(cwd,'result.txt'),'recorded result')
  assert.equal(probe('',{tool_name:'Read',tool_input:{file_path:join(cwd,'result.txt')}}),'')
  for(const cmd of ['git status --short','git show --stat HEAD',batch,azbuild,prshow]){
    assert.equal(probe(cmd,{tool_input:{command:cmd}}),'',cmd)
  }
  for(const cmd of ['npm test','git add .','python3 ci_evidence.py','git status --short && npm run lint',
    'az pipelines run --id 3388 --project "Board One" --org '+org,prshow.replace('1963','1964')]){
    assert.ok(probe(cmd),cmd)
  }
  run.verification.hold='blocked'
  persist()
  assert.match(probe('git status --short'),/blocker/)
  delete run.verification.hold
  run.phase='ci-pending'
  persist()
  assert.match(probe('git show --stat HEAD'),/Wait/)
})

test('only single literal reads of this PR and current successful build IDs are recognized',()=>{
  const run=sample()
  for(const cmd of ['git --no-optional-locks status --porcelain','git rev-parse HEAD',
    'git show --name-status '+head,prshow.replace('pr show','pr policy list'),
    azbuild.replace('build show','runs show').replace('3388','3389'),
    rest+'/3388/timeline?api-version=7.1" --method get',rest+'/3389/logs/12?api-version=7.1"']){
    assert.equal(evidenceRead(run,cmd),true,cmd)
  }
  for(const cmd of ['git -C elsewhere status','git show --stat HEAD --output=file','git show --stat other',
    'git status | cat','git status >file','git status\nnpm test','git status; echo hello','git status $(whoami)',
    'git status "\x60whoami\x60"','git -c core.fsmonitor=x status','node --test','az rest --method post',
    batch+' --method patch',batch+' --headers @keys',batch+' --output-file /tmp/something',batch.replace('3388','123'),
    batch.replace('3389','33890'),batch.replace(/"/g,''),batch.replace('example','other'),
    batch.replace('Board%20One','Other'),batch.replace('build/builds','another/resource'),azbuild+' --org '+org,
    azbuild+' --id 123',azbuild.replace('3388','123'),azbuild.replace('Board One','Unknown'),
    azbuild.replace('example','other'),prshow+' --query "$(whoami)"',prshow+' --query @result',
    prshow.replace('show','update'),prshow.replace('1963','19630'),prshow.replace('example','other'),
    'ghp pr view 1963 --repo sample-user/service']){
    assert.equal(evidenceRead(run,cmd),false,cmd)
  }
  run.ci.results.builds[0].ref='unrelated 3388'
  assert.equal(evidenceRead(run,azbuild),false)
  run.ci.results.builds[0].ref='build 3388'
  assert.equal(evidenceRead(run,azbuild),true)
  run.ci.results.head='b'.repeat(40)
  assert.equal(evidenceRead(run,azbuild),false)
  run.ci.results.head=head
  run.ci.results.builds[0].status='FAIL'
  assert.equal(evidenceRead(run,prshow),false)
})

test('GitHub reads require an explicit matching repository, routed wrapper and exact PR or recorded run',t=>{
  const {git,run,persist,probe}=fixture(t)
  git('remote','add','origin','git@github.com:sample-user/service.git')
  run.pr=ghpr
  run.ci.results.builds[1].ref='https://github.com/sample-user/service/actions/runs/3389'
  persist()
  const pr='ghp pr view 21 --repo sample-user/service --json headRefOid,statusCheckRollup'
  const build='ghp run view 3389 -R github.com/sample-user/service --json conclusion,headSha'
  assert.equal(probe(pr),'')
  assert.equal(probe(build),'')
  for(const cmd of [pr.replace('ghp','ghw'),pr.replace('21','22'),pr.replace('view','merge'),
    pr.replace('service','other'),pr.replace('ghp','gh'),build.replace('3389','3339'),build+' --web',
    build.replace('view','rerun'),prshow])assert.equal(evidenceRead(run,cmd),false,cmd)
  git('remote','set-url','origin','git@github-work:sample-user/service.git')
  assert.equal(evidenceRead(run,pr),false)
  assert.equal(evidenceRead(run,pr.replace('ghp','ghw')),true)
  git('remote','set-url','origin','git@github.com:sample-user/other.git')
  assert.equal(evidenceRead(run,pr),false)
})

test('the active coordinator gets discovery guidance for simple missing inputs and BSD-only format flags',t=>{
  const {probe}=fixture(t)
  const parent={agent_type:undefined,agent_id:undefined}
  const cmd='grep -rnE "test|plan" missing'
  assert.match(probe(cmd,parent),/Glob is unavailable/)
  assert.equal(probe(cmd,{...parent,session_id:'another'}),'')
  assert.match(probe('stat -f "%Sm %N" README.md',parent),/BSD and GNU/)
  assert.equal(probe('stat -f README.md',parent),'')
})

test('a tester can inspect HEAD and its parent only in the verified checkout after CI',t=>{
  const {probe,cwd}=fixture(t)
  const base='git -C "'+cwd+'" '
  for(const cmd of ['status --short','rev-parse HEAD HEAD^','show --stat=200 --format=%H%n%P%n%s HEAD'])
    assert.equal(probe(base+cmd),'',cmd)
  for(const cmd of ['show --stat=200 --format=%x00 HEAD','show --stat=200 HEAD --output=x','rev-parse HEAD HEAD^^',
    'rev-parse HEAD other','-C elsewhere status --short','status --short && echo hi','show --stat=200 --format=%H%n%P%n%s other',
    'show --stat=0 HEAD','show --stat=999999999 HEAD','-c user.name=x show --stat HEAD'])
    assert.ok(probe(base+cmd),cmd)
  assert.ok(probe('git -C "'+tmpdir()+'" status --short'))
})
