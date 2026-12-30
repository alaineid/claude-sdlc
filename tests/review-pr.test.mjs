import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const base='a'.repeat(40),head='b'.repeat(40)
const session='test-review-only'
function fixture(t){
  const cwd=mkdtempSync(join(tmpdir(),'delivery-review-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  function call(file,args=[],input){
    return spawnSync(process.execPath,[root+file+'.mjs',...args],{cwd,encoding:'utf8',
      input:JSON.stringify(input),env:{PATH:process.env.PATH,HOME:cwd}})
  }
  function hook(name,more){
    const result=call('hooks/'+name,[],{session_id:session,cwd,...more})
    assert.equal(result.status,0,result.stderr)
    return result.stdout?JSON.parse(result.stdout).hookSpecificOutput:{}
  }
  const submit=prompt=>hook('approval',{hook_event_name:'UserPromptSubmit',prompt})
  return {call,hook,submit,cwd}
}

test('exactly three explicit commands, with standalone read-only review',()=>{
  assert.deepEqual(readdirSync(root+'skills').sort(),['build-feature','fix-bug','review-pr'])
  const doc=readFileSync(root+'skills/review-pr/SKILL.md','utf8')
  assert.match(doc,/^name: review-pr$/m)
  assert.match(doc,/^description: Use only .*explicit/m)
  assert.doesNotMatch(doc,/^allowed-tools:|^hooks:|^context:|!\x60/m)
  assert.equal(doc.match(/\$ARGUMENTS/g)?.length,1)
  for(const phrase of ['read-only','GitHub','Azure Repos','GitLab','merge base','unresolved','Copilot',
    'delivery:reviewer','superpowers/review.md','scripts/review-pr.mjs','insufficient evidence','re-read','file:line'])
    assert.ok(doc.toLowerCase().includes(phrase.toLowerCase()),phrase)
  assert.doesNotMatch(doc,/scripts\/run\.mjs|open or update one ready-for-review PR/)
})

test('review-pr routes by PR identity and leaves ticket intake inactive',t=>{
  const {submit,call,cwd}=fixture(t)
  for(const [args,title] of [
    ['','PR review'],['123','PR #123'],['#42: Prevent duplicate charges','PR #42: Prevent duplicate charges'],
    ['https://github.com/acme/orders/pull/123/files?token=ignored','PR #123'],
    ['https://dev.azure.com/acme/Team%20A/_git/repo/pullrequest/77','PR #77'],
    ['https://gitlab.com/group/project/-/merge_requests/64','MR !64'],
    ['https://example.com/?token=secret','PR review']
  ])assert.equal(submit('/review-pr '+args).sessionTitle,title)
  assert.equal(submit('/delivery:review-pr 91').sessionTitle,'PR #91')
  assert.equal(submit('/sdlc AB#123').sessionTitle,undefined)
  assert.equal(submit('/bugfix ABC-9').sessionTitle,undefined)
  assert.equal(submit('/pr-review 91').sessionTitle,undefined)
  submit('/build-feature AB#17')
  submit('/review-pr 17')
  const dir=join(cwd,'.claude','delivery-v1','intake')
  assert.ok(!readdirSync(dir).some(s=>s.startsWith('scope-')))
  assert.equal(call('scripts/run',['start','review-pr',session,'standard','default','none','review','task']).status,1)
})

test('standalone reviews receive bounded output hints without affecting later work',t=>{
  const {submit,hook}=fixture(t)
  const large=()=>hook('observe',{hook_event_name:'PostToolUse',tool_name:'Bash',tool_input:{command:'git diff'},
    tool_response:{stdout:'a'.repeat(30000)}})
  assert.deepEqual(large(),{})
  submit('/review-pr 42')
  assert.match(large().additionalContext,/bounded/i)
  submit('unrelated request')
  assert.deepEqual(large(),{})
})

test('read-only reviewer assignments use the same role routes, head and guide without a delivery run',t=>{
  const {call,hook,cwd}=fixture(t)
  const routes=JSON.parse(readFileSync(root+'routes.json'))
  for(const risk of ['low','standard','high']){
    const result=call('scripts/review-pr',[base,head,risk,risk==='high'?'security,api,security':'none'])
    assert.equal(result.status,0,result.stderr)
    const {reviewers}=JSON.parse(result.stdout)
    assert.deepEqual(reviewers.map(r=>r.subagent_type),risk==='high'?
      ['delivery:reviewer','delivery:security-reviewer','delivery:compatibility-reviewer']:['delivery:reviewer'])
    for(const input of reviewers){
      const role=input.subagent_type.slice(9)
      assert.equal(input.model+'/'+input.effort,routes[role][risk])
      assert.match(readFileSync(root+'agents/'+role+'.md','utf8'),/^tools: Read, Glob, Grep$/m)
      assert.ok(input.prompt.includes(head) && input.prompt.includes(base))
      const event={hook_event_name:'PreToolUse',tool_name:'Agent',tool_input:input}
      assert.deepEqual(hook('route',event),{})
      assert.equal(hook('route',{...event,tool_input:{...input,model:'haiku'}}).permissionDecision,'deny')
    }
  }
  assert.deepEqual(readdirSync(cwd),[])
})

test('review-pr rejects untrusted refs, invalid risk and unrecognized specialist requests',t=>{
  const {call}=fixture(t)
  for(const args of [['main',head,'high','none'],[base,'--help','standard','none'],
    [base,head,'max','none'],[base,head,'low','developer'],[base,head,'high','constructor'],
    [base,head,'standard','none','extra']]){
    const result=call('scripts/review-pr',args)
    assert.equal(result.status,1)
    assert.equal(result.stdout,'')
  }
})
