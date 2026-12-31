import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync,mkdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const hooks=JSON.parse(readFileSync(join(root,'hooks/hooks.json'))).hooks.PreToolUse
const cwd=mkdtempSync(join(tmpdir(),'delivery preflight '))
test.after(()=>rmSync(cwd,{recursive:true,force:true}))
writeFileSync(join(cwd,'a file.cs'),'hello')
writeFileSync(join(cwd,'file.ts'),'hello')

function check(input, role='delivery:developer') {
  const event={cwd,agent_type:role,tool_name:typeof input==='string'?'Bash':'Grep',
    tool_input:typeof input==='string'?{command:input}:input}
  const entry=hooks.find(h=>new RegExp(h.matcher).test(event.tool_name))
  if(!entry)return
  const out=execFileSync(process.execPath,[join(root,'hooks/preflight.mjs')],{input:JSON.stringify(event),encoding:'utf8'})
  if(!out)return
  const {hookSpecificOutput:result}=JSON.parse(out)
  assert.equal(result.hookEventName,'PreToolUse')
  assert.equal(result.permissionDecision,'deny')
  assert.equal(result.updatedInput,undefined)
  return result.permissionDecisionReason
}

test('all three shell agents catch guessed paths before a partial search',()=>{
  for(const role of ['diagnostician','developer','tester']){
    for(const cmd of ['grep -rnE "x|y" missing.cs -l',
       'grep -n "x\\|y" -A8 "'+cwd+'/missing.cs"', 'rg -n -e foo -e bar file.ts missing',
       'ls -la missing', 'cat "missing file"']){
      assert.match(check(cmd,'delivery:'+role)??'',/Glob/,cmd)
    }
    // With another valid path the search runs and names the one it could not read.
    const event={cwd,agent_type:'delivery:'+role,tool_name:'Bash',tool_input:{command:'grep -rnE "x|y" "a file.cs" missing.cs -l'}}
    const {hookSpecificOutput:result}=JSON.parse(execFileSync(process.execPath,[join(root,'hooks/preflight.mjs')],{input:JSON.stringify(event),encoding:'utf8'}))
    assert.equal(result.permissionDecision,undefined)
    assert.match(result.additionalContext,/\["missing\.cs"\].*Do not read that as no match/)
  }
})
test('lookaround and missing paths get actionable native search guidance',()=>{
  assert.match(check({pattern:'x',path:join(cwd,'missing')},'delivery:reviewer')??'',/Glob/)
  assert.match(check({pattern:'name(?!Suffix)'},'delivery:ui-reviewer')??'',/lookaround/)
  assert.match(check({pattern:'first\\nsecond'})??'',/multiline/)
  for(const pattern of ['foo\\(\\?=','[()?=]','foo\\\\n','(abc|def)'])assert.equal(check({pattern}),undefined)
  assert.equal(check({pattern:'first\\nsecond',multiline:true}),undefined)
})
test('quote shell filters and avoid ambiguous rg expressions and nonportable scratch edits',()=>{
  for(const cmd of ['node --test --test-name-pattern=^[CD]: file.ts','grep -rn foo . --include=*.ts']){
    assert.match(check(cmd)??'',/quote/i)
  }
  assert.match(check('rg -n -A3 "listeners: \\{" . --glob "*.tsx" -e "submit"')??'',/-e/)
  assert.match(check('sed -i -e "/x/d" file.ts')??'',/portable|Edit/)
  assert.match(check('cp -cR src dest')??'',/portable|copy/)
})
test('valid, dynamic and unknown inputs pass unchanged, with no implicit grants',()=>{
  for(const cmd of ['grep -rnE "missing|x" "a file.cs"','rg -n "missing" . -g "*.ts"',
      'grep -n foo --include="*.ts" .','rg -e "x" -e "y" file.ts','grep -rn foo "$DIR"',
      'rg --unknown value file.ts','cat *.cs','cat ~user/file','cat "$(echo missing)"',
      'cd elsewhere && cat missing','node --test --test-name-pattern="^[CD]:" file.ts',
      'node --test failing.test.ts','dotnet build','mono run.exe','npm test','git status',
      'cat file.ts','grep -rn "foo" .','cat -','cp -R a b']){
    assert.equal(check(cmd),undefined,cmd)
  }
  for(const role of ['', 'Explore','vendor:developer','developer','delivery:other']){
    assert.equal(check('grep -rnE x missing',role),undefined)
    assert.equal(check({pattern:'a(?=b)'},role),undefined)
  }
})

test('do not assume BSD flags on a GNU PATH or collect shard status via shell arrays',()=>{
  for(const cmd of ['ls -lT file.ts','ls -l -D "%F %T" file.ts'])
    assert.match(check(cmd,'delivery:tester')??'',/ls -l /)
  assert.equal(check('ls -T 4 file.ts'),undefined)
  assert.equal(check('ls -l file.ts'),undefined)
  const loop='for i in 1 2; do node --test --test-shard=$i/2 & P[$i]=$!; done\nfor i in 1 2; do wait $P[$i]; echo $?; done'
  assert.match(check(loop,'delivery:tester')??'',/background/)
  assert.equal(check(loop,'Explore'),undefined)
})

test('a coordinator collecting shard PIDs is guarded only in its own active checkout',()=>{
  const scratch=mkdtempSync(join(cwd,'work-'))
  execFileSync('git',['init','-q'],{cwd:scratch})
  const cli=join(root,'scripts/run.mjs')
  for(const kind of ['fix-bug','build-feature']){
    const session='my-session-'+kind
    const event={cwd:scratch,tool_name:'Bash',tool_input:{command:'node --test --test-shard=$i/4 & P[$i]=$!; wait $P[$i]'}}
    const probe=key=>execFileSync(process.execPath,[join(root,'hooks/preflight.mjs')],{
      input:JSON.stringify({...event,session_id:key}),encoding:'utf8'})
    assert.equal(probe(session),'')
    execFileSync(process.execPath,[cli,'start',kind,session,'simple','local','none','test','test'],{cwd:scratch})
    assert.match(probe(session),/background/)
    assert.equal(probe('unrelated'),'')
  }
})

test('the tester and coordinator require a focused passing control before optional mutation work',()=>{
  for(const file of ['workflow.md','agents/tester.md']){
    const guide=readFileSync(join(root,file),'utf8')
    assert.match(guide,/mutation/i)
    assert.match(guide,/unmodified scratch copy/)
    assert.match(guide,/zero selected tests/i)
  }
})

test('native Grep accepts supported brace lists and rejects malformed ones and backreferences',()=>{
  for(const glob of ['*.{cs,ts,tsx,py,json,yml}','test_{save,submit,approve}*.py','{abc*,def*,ghi*}','**/{Invoice*,Order*}.cs'])
    assert.equal(check({pattern:'x',glob}),undefined,glob)
  for(const glob of ['*.{ts,,js}','*.{ts,js','*.{ts,{js,jsx}}','*.{,js}'])
    assert.match(check({pattern:'x',glob}),/simple glob/)
  assert.match(check({pattern:'(a)\\1'}),/backreferences/)
  assert.equal(check({pattern:'x',glob:'**/*.cs'}),undefined)
  assert.equal(check({pattern:'x\\\\1'}),undefined)
})

test('a package-relative ESLint file under npm exec needs the package working directory',()=>{
  mkdirSync(join(cwd,'app','src'),{recursive:true})
  writeFileSync(join(cwd,'app','src','fixture.ts'),'export {}')
  const cmd='npm --prefix app exec -- eslint --max-warnings 0 '
  assert.match(check(cmd+'src/fixture.ts')??'',/working directory/)
  for(const valid of ['file.ts','app/src/fixture.ts','"**/*.ts"','src/missing.ts','missing.ts && echo ok'])
    assert.equal(check(cmd+valid),undefined)
  assert.equal(check('npm --prefix app run lint'),undefined)
  assert.equal(check('cd app && npm exec -- eslint src/fixture.ts'),undefined)
})
