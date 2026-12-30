import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const plugin=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const azure='https://dev.azure.com/example/Example%20Project/_workitems/edit/1234'
const jira='https://example.atlassian.net/browse/APP-42'
const session='session-title-1'
function fixture(t){
  const cwd=mkdtempSync(join(tmpdir(),'delivery-title-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const opts={cwd,encoding:'utf8',env:{PATH:process.env.PATH,HOME:cwd},stdio:'pipe'}
  const submit=(prompt,extra={})=>{
    const input=JSON.stringify({hook_event_name:'UserPromptSubmit',session_id:session,cwd,prompt,...extra})
    const out=execFileSync(process.execPath,[plugin+'hooks/approval.mjs'],{...opts,input})
    return out?JSON.parse(out).hookSpecificOutput:{}
  }
  const run=(...args)=>JSON.parse(execFileSync(process.execPath,[plugin+'scripts/run.mjs',...args],opts))
  return {submit,run}
}

for(const kind of ['build-feature','fix-bug']){
  test(kind+' names direct and delegated sessions from the primary request',t=>{
    const {submit}=fixture(t)
    const title=args=>submit('/'+kind+' '+args).sessionTitle
    assert.equal(title('AB#1234: Fix retry behavior'),'AB#1234: Fix retry behavior')
    assert.equal(title('--design --pr '+azure+'?view=mine Fix retry behavior'),'AB#1234: Fix retry behavior')
    assert.equal(title('--plan '+jira+' - Duplicate invoices'),'APP-42: Duplicate invoices')
    assert.equal(title('--local APP-42 Fix duplicates\nDo not publish.'),'APP-42: Fix duplicates')
    assert.equal(title('Ticket #2442: Save fails'),'#2442: Save fails')
    assert.equal(title('2463 Add case number'),'2463: Add case number')
    assert.equal(title('AB#1234'),'AB#1234')
    assert.equal(title('Add CSV export'),'Add CSV export')
    assert.equal(title('APP-42: Fix\u200b   retry\tbehavior'),'APP-42: Fix retry behavior')
    assert.equal(title('APP-42: '+ 'x'.repeat(300)).length,120)
    const delegated=submit('<system-reminder>Worktree</system-reminder>\nTask:\n/delivery:'+kind+' APP-42 Save fails\nLeave tickets alone.')
    assert.equal(delegated.sessionTitle,'APP-42: Save fails')
    assert.match(delegated.additionalContext,/Skill once/)
    assert.equal(delegated.permissionDecision,undefined)
  })
  test(kind+' keeps unrelated sessions, manual follow-ups and credentials out of names',t=>{
    const {submit}=fixture(t)
    const cmd='/delivery:'+kind
    for(const text of ['discuss '+cmd+' APP-42','/other:'+kind+' APP-42',cmd,cmd+' --resume',cmd+' --resume 123abcdef0',
      cmd+' --sync 123abcdef0',cmd+' --unknown APP-42',cmd+' --local',cmd+' https://example.test/?token=secret',
      'Task:\n'+cmd+' APP-42\n'+cmd+' APP-99','<system-reminder>'+cmd+' APP-42</system-reminder>']){
      assert.equal(submit(text).sessionTitle,undefined,text)
    }
    for(const extra of [{agent_id:'worker'},{agent_type:'delivery:developer'},{hook_event_name:'PostToolUse'}])
      assert.equal(submit(cmd+' APP-42 Save fails',extra).sessionTitle,undefined)
    assert.equal(submit(cmd+' APP-42 password=secret').sessionTitle,'APP-42')
    assert.equal(submit(cmd+' APP-42 Fix checkout\nurl=https://example.test/?token=secret').sessionTitle,'APP-42: Fix checkout')
  })
  test(kind+' returns the verified primary ticket title at checkpoint start',t=>{
    const {run}=fixture(t)
    const start=(key,url,title)=>run('start',kind,session+key,'standard','default','none','--ticket='+url,title,'works')
    assert.equal(start('aa',azure,'Add case type and number').sessionTitle,'AB#1234: Add case type and number')
    assert.equal(start('bb',jira,'APP-42: Save fails').sessionTitle,'APP-42: Save fails')
    assert.equal(start('cc',jira,'APP-42').sessionTitle,'APP-42')
    const multi=run('start',kind,session+'dd','standard','default','none','--ticket='+jira,'--ticket='+azure,'Correct retry window','works')
    assert.equal(multi.sessionTitle,'APP-42: Correct retry window')
    assert.equal(run('resume',kind,session+'ee',multi.id).sessionTitle,multi.sessionTitle)
    const skill=readFileSync(plugin+'skills/'+kind+'/SKILL.md','utf8')
    assert.match(skill,/mcp__ccd_session_mgmt__set_session_title/)
    assert.match(skill,/sessionTitle/)
  })
}
