import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {project,save} from '../plugins/delivery/scripts/store.mjs'

const hook=fileURLToPath(new URL('../plugins/delivery/hooks/ticket-guard.mjs',import.meta.url))
const org='https://dev.azure.com/example'
const azure=org+'/My%20Board/_workitems/edit/2072'
const jira='https://example.atlassian.net/browse/WORK-76'
const session='session-live'
const update='az boards work-item update --id 2072 --org '+org+' --state Delivered'
const azmcp='mcp__azure-devops__wit_work_item_write'
const transition='mcp__atlassian__transitionJiraIssue'
const jiraInput={issueIdOrKey:'WORK-76',transition:{id:'73'}}
const jiraCLI='acli jira workitem transition --key WORK-76 --status "Ready for QA"'
const patch={action:'update',id:2072,project:'My Board',updates:[
  {op:'test',path:'/rev',value:17},{op:'add',path:'/fields/System.State',value:'Delivered'}]}

function fixture(t){
  const cwd=mkdtempSync(join(tmpdir(),'ticket guard '))
  t.after(()=>rmSync(cwd,{force:true,recursive:true}))
  execFileSync('git',['init','-q'],{cwd})
  const p=project(cwd)
  const run={root:p.root,kind:'build-feature',workflowVersion:6,scope:'pr',phase:'complete',session,id:'9876543210',
    ticketScope:[azure,jira],tickets:[{url:azure,access:'both',action:'preserve',mergeState:'Delivered'},
      {url:jira,access:'close-only',action:'read-only',mergeState:'Ready for QA'}],
    pr:{head:'a'.repeat(40)},merge:'b'.repeat(40),mergedAt:new Date(Date.now()-1200000).toISOString()}
  const release=(overrides={})=>{
    run.release={session,at:new Date().toISOString(),head:run.pr.head,merge:run.merge,tickets:[azure,jira],...overrides}
  }
  const check=(tool_name,tool_input,extra={})=>{
    save(p,run)
    const input=JSON.stringify({cwd,session_id:session,hook_event_name:'PreToolUse',tool_name,tool_input,...extra})
    const out=execFileSync(process.execPath,[hook],{input,cwd,encoding:'utf8'})
    if(!out)return ''
    const result=JSON.parse(out).hookSpecificOutput
    assert.equal(result.permissionDecision,'deny')
    return result.permissionDecisionReason
  }
  const bash=(command=update,extra={})=>check('Bash',{command},extra)
  return {run,release,check,bash,cwd}
}

test('ticket #2072 cannot transition concurrently with validation or with the merge sync action',t=>{
  const {run,release,bash,check}=fixture(t)
  const calls=[update,update+' --query "{id:id}" -o json --only-show-errors',
    '/opt/homebrew/bin/az boards work-item update --organization='+org+' --id=2072 --state="Delivered"',
    'node run.mjs sync 9876543210 build-feature && '+update,
    update.replace('--state Delivered','--fields "System.State=Delivered"')]
  for(const cmd of calls)assert.match(bash(cmd),/follow-up checks/)
  assert.match(check(azmcp,patch),/merge sync/)
  assert.match(check('mcp__azure__wit_update_work_item',{workItemId:2072,fields:{'System.State':'Delivered'}}),/merge sync/)
  release()
  for(const cmd of calls.slice(0,3))assert.equal(bash(cmd),'')
  assert.equal(check(azmcp,patch),'')
  assert.match(bash(update.replace('Delivered','Closed')),/destination/)
  assert.match(bash(update,{agent_type:'delivery:tester'}),/coordinator/)
  assert.match(bash(update+' --state Closed'),/one exact/)
  assert.match(bash(update.replace('--org '+org,'--org=')),/one exact/)
  assert.match(bash(update.replace('--state Delivered','--fields System.State=Wrong=Delivered')),/destination/)
  assert.match(bash(update.replace('Delivered','$target')),/one exact/)
  delete run.release
  assert.match(bash(),/merge sync/)
})

test('ticket guard requires the exact current release, ticket, identity, time and session',t=>{
  const {run,release,bash}=fixture(t)
  const next='synchronized-session'
  run.workflowVersion=7
  run.syncSession=next
  for(const overrides of [{at:'invalid'},{at:new Date(Date.now()-601000).toISOString()},
    {at:new Date(Date.now()+63000).toISOString()},{head:'c'.repeat(40)},{merge:'e'.repeat(40)},
    {tickets:[jira]},{tickets:null},{session:'different'}]){
    release(overrides)
    assert.match(bash(),/merge sync/)
  }
  assert.match(bash(update,{session_id:next}),/merge sync/)
  release({session:next})
  assert.equal(bash(update,{session_id:next}),'')
  assert.match(bash(),/merge sync/)
  release()
  run.phase='ci-verified'
  assert.match(bash(),/merge sync/)
  run.phase='complete'
  delete run.mergedAt
  assert.match(bash(),/merge sync/)
})

test('Jira transitions require sync too, without blocking issue or transition metadata reads',t=>{
  const {run,release,check,bash}=fixture(t)
  assert.match(check(transition,jiraInput),/merge sync/)
  assert.match(check('mcp__jira__jira_transition_issue',{issue_key:'WORK-76',transition_id:'21'}),/merge sync/)
  assert.match(bash(jiraCLI),/merge sync/)
  assert.equal(check('mcp__atlassian__getTransitionsForJiraIssue',jiraInput),'')
  assert.equal(check(transition,{...jiraInput,issueIdOrKey:'OTHER-76'}),'')
  assert.equal(check(transition,{...jiraInput,cloudId:'https://another.atlassian.net'}),'')
  release()
  assert.equal(check(transition,jiraInput),'')
  assert.equal(bash(jiraCLI),'')
  assert.match(bash(jiraCLI.replace('Ready for QA','Closed')),/destination/)
  run.tickets[1].access='read-only'
  assert.match(check(transition,jiraInput),/read-only/)
})

test('only registered work starts can transition early, and existing read-only restrictions survive release',t=>{
  const {run,release,bash,check}=fixture(t)
  release()
  for(const access of ['start-only','read-only']){
    run.tickets[0].access=access
    assert.match(bash(),/permission|read-only/)
  }
  run.phase='started'
  delete run.pr
  delete run.release
  Object.assign(run.tickets[0],{access:'start-only',action:'transition',target:'In Progress'})
  assert.equal(bash(update.replace('Delivered','"In Progress"')),'')
  assert.match(bash(),/start transition/)
  Object.assign(run.tickets[1],{access:'both',action:'transition',target:'In Progress'})
  assert.equal(check(transition,jiraInput),'')
  run.tickets=[]
  assert.match(bash(),/Register/)
})

test('other checkouts, sessions, tickets, organizations, comments and read actions stay untouched',t=>{
  const {bash,check,cwd}=fixture(t)
  const other=join(cwd,'nested')
  mkdirSync(other)
  execFileSync('git',['init','-q'],{cwd:other})
  assert.equal(bash(update,{cwd:other}),'')
  assert.equal(bash(update,{session_id:'unrelated'}),'')
  for(const action of [update.replace('2072','2073'),update.replace(org,org+'-other'),
      update.replace('--state Delivered','--discussion "note"'),update.replace('update','show'),
      'echo "'+update+'"','git commit -m "'+update+'"'])assert.equal(bash(action),'')
  assert.equal(check(azmcp,{...patch,project:'Another Project'}),'')
  assert.equal(check(azmcp,{...patch,updates:[{op:'test',path:'/fields/System.State',value:'Active'}]}),'')
  assert.equal(check(azmcp,{...patch,updates:[{op:'add',path:'/fields/System.Title',value:'other'}]}),'')
})
