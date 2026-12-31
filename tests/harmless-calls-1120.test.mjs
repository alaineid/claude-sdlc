import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {execFileSync,spawnSync} from 'node:child_process'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fixture,plugin,session} from './delivery-fixture.mjs'
import {supportRead,finalGitRead,inspectionRead} from '../plugins/delivery/hooks/evidence.mjs'
import {nativeFilter} from '../plugins/delivery/hooks/globs.mjs'
import {handbackProblem} from '../plugins/delivery/hooks/discovery.mjs'
import {watchCI} from '../plugins/delivery/scripts/ci-watch.mjs'

const inspect=JSON.stringify(plugin+'scripts/inspect.mjs')
function setup(t,kind,options){
  const f=fixture(t,kind,{slash:true,tier:'simple',...options})
  mkdirSync(join(f.cwd,'src/app'),{recursive:true})
  f.write('src/app/save.ts','role="alert"\nBlocked("x")\n')
  f.write('README.md','## Guard\n')
  f.git('add','.')
  f.git('commit','-qm','sources')
  return f
}
function final(t,kind){
  const f=setup(t,kind)
  f.run('implement','Guard edits','node --test')
  f.stop('developer',{model:'claude-sonnet',effort:'low'})
  const {candidate,required}=f.run('verify','none')
  f.run('coverage',candidate.token,'R1|gate|G1 guard')
  f.run('final',candidate.token,required.filter(role=>role!=='tester').join(','),'node --test')
  const tester={agent_type:'delivery:tester',agent_id:'tester1',tool_use_id:'one'}
  return {...f,ask:(command,description)=>f.hook('preflight','Bash',{command,description},tester)}
}

for(const kind of ['build-feature','fix-bug'])test(kind+' lets the final tester collect plain evidence and nothing else',t=>{
  const {ask,git}=final(t,kind)
  const base=git('rev-parse','--short=8','HEAD~1').trim()
  for(const command of [
    'grep -n -E "Blocked\\(\\"x\\"|Done" src/app/save.ts',
    'grep -rn "role=\\"alert\\"" src --include="*.ts" --exclude-dir="bin" | head -20',
    'grep -rn "a\\|b" src 2>/dev/null | cut -c1-200 | sort -u | wc -l',
    'ls -ld src src/app','ls -l src/app/save.ts README.md','sed -n 1,20p src/app/save.ts','cat README.md | tail -5','wc -l README.md',
    'node '+inspect+' search src "role=\\"alert\\"" "*.ts"',
    ...['diff '+base+' -- README.md src/app','diff --stat '+base+'...HEAD','diff --name-only HEAD~1 HEAD','show HEAD:src/app/save.ts',
      'show --stat '+base,'show --raw HEAD','log --oneline -5 -- src','rev-parse HEAD~1','ls-files --others --exclude-standard src',
      'status --short -uall src/app','status --short -- README.md','grep -n -E "^#{2,4} |^[0-9]\\. " -- README.md',
      "show 'HEAD:src/app/save.ts'"].map(args=>'git -c core.fsmonitor=false '+args)
  ])assert.deepEqual(ask(command),{},command)
  for(const command of [
    'node --test --test-name-pattern=guard','npm test','npx vitest run src','node check.mjs','python3 -c "print(1)"',
    'cat README.md > copy.md','grep x README.md | xargs rm','grep x README.md | sort -o README.md','grep x README.md | tee copy.md',
    'grep x README.md; rm README.md','grep x README.md && node check.mjs','cat "$(id)"','cat `id`','ls $HOME','cat ../outside',
    'sed -i "" 1d README.md','sed -n "1w copy.md" README.md','sed -n 1,2p README.md > copy.md','tail -f README.md','find . -delete',
    ...['diff --output=copy.md','diff --ext-diff','show --textconv HEAD','log --output=copy.md','grep -O Guard','grep --open-files-in-pager=sh Guard',
      'checkout README.md','branch -D task','stash','show HEAD:../outside','diff --stat other','show --stat main','log origin/main','grep Guard other','merge-base HEAD main','show --format=%x00 HEAD','diff HEAD -- .git/config','config --list','-C /tmp status --short',
      '-c core.pager=sh log','-c diff.external=sh diff'].map(args=>'git -c core.fsmonitor=false '+args)
  ])for(const description of [undefined,'Support: read evidence'])
    assert.equal(ask(command,description).permissionDecision,'deny',command)
})

test('evidence parsing keeps shell quoting exact',()=>{
  const run={root:'/repo',baseline:{head:'a'.repeat(40)}}
  assert.equal(finalGitRead(run,'git grep -n "a\\"b" -- README.md'),true)
  assert.equal(finalGitRead(run,"git grep -n 'a|b;c>d' -- README.md"),true)
  for(const command of ['git grep -n "a$HOME"','git grep -n "`id`"','git grep -n a|b','git grep -n a >x','git grep -n "a" b"','git log ~root',
    'git grep','git merge-base HEAD','git log\nrm x'])assert.equal(finalGitRead(run,command),false,command)
  assert.equal(supportRead('sed -n 5p notes.md'),true)
  for(const command of ['sed 5p notes.md','sed -n 5d notes.md','sed -n 5p','ls -R src','wc -l','cat -v a'])assert.equal(supportRead(command),false,command)
  assert.equal(inspectionRead('node '+inspect+' search src "a\\"b"'),true)
  assert.equal(inspectionRead('node '+inspect+' search src "$(id)"'),false)
  assert.equal(inspectionRead('node '+inspect+' search src "a" > x'),false)
})

for(const kind of ['build-feature','fix-bug'])test(kind+' names a missing input and where it is, and runs when others exist',t=>{
  const {hook}=setup(t,kind)
  const developer={agent_type:'delivery:developer',agent_id:'dev1'}
  const ask=(tool,input,extra=developer)=>hook('preflight',tool,input,extra)
  for(const [tool,input] of [['Read',{file_path:'app/save.ts'}],['Grep',{pattern:'x',path:'app/save.ts'}],['Bash',{command:'cat app/save.ts'}],
    ['Glob',{pattern:'*.ts',path:'lib/app'}]]){
    const {permissionDecision,permissionDecisionReason:reason}=ask(tool,input)
    assert.equal(permissionDecision,'deny')
    assert.match(reason,/An input path is missing.*Missing: \["(?:app\/save\.ts|lib\/app)"\]/)
    assert.match(reason,/Tracked here: \["src\/app/)
  }
  assert.doesNotMatch(ask('Read',{file_path:'nowhere/at-all.ts'}).permissionDecisionReason,/Tracked/)
  for(const extra of [developer,{}])for(const command of ['ls -l src gone','cat README.md gone 2>/dev/null','grep -n x README.md gone']){
    if(command.includes('2>'))continue
    const result=ask('Bash',{command},extra)
    assert.notEqual(result.permissionDecision,'deny')
    assert.match(result.additionalContext,/do not exist.*\["gone"\].*Do not read that as no match/)
    assert.equal(result.updatedInput,undefined)
  }
  assert.equal(ask('Bash',{command:'ls gone also-gone'}).permissionDecision,'deny')
  // Beside -e a missing word may be a second pattern, so it is never skipped.
  assert.match(ask('Bash',{command:'grep -n -e alert Blocked src/app/save.ts'}).permissionDecisionReason,/own -e/)
})

const zsh='/bin/zsh'
test('the prepared shell passes an unquoted search filter on without changing the command',{skip:!existsSync(zsh)},t=>{
  const f=setup(t,'fix-bug'),home=realpathSync(f.cwd),file=join(home,'.git','fixture.env')
  const env={HOME:home,PATH:process.env.PATH,TMPDIR:tmpdir()}
  const command='grep -rn alert src --include=*.ts'
  const ask=(text=command,extra={})=>f.hook('preflight','Bash',{command:text},{cwd:home,...extra})
  assert.match(ask().permissionDecisionReason,/Quote/)
  writeFileSync(file,'')
  execFileSync(process.execPath,[plugin+'hooks/shell.mjs'],{cwd:home,env:{...env,CLAUDE_ENV_FILE:file},
    input:JSON.stringify({hook_event_name:'SessionStart',session_id:session,cwd:home})})
  // Prepared but not yet proven to run in this session's shell.
  assert.match(ask().permissionDecisionReason,/Quote/)
  const shell=(text,cwd=home)=>spawnSync(zsh,['-fc','. "$0"; '+text,file],{cwd,env,encoding:'utf8'})
  assert.match(shell(command).stdout,/save\.ts:1:/)
  for(const text of [command,'grep -rn alert src --include=*.{ts,tsx} | head -5']){
    const result=ask(text)
    assert.equal(result.permissionDecision,undefined,text)
    assert.equal(result.updatedInput,undefined)
  }
  assert.match(ask('grep -rn alert lib --include=*.ts').permissionDecisionReason,/Missing: \["lib"\]/)
  assert.match(ask('rg -g *.ts alert src').permissionDecisionReason??'',/^$|Quote/)
  assert.match(ask(command,{session_id:'another-session'}).permissionDecisionReason??'',/^$/)
  // Outside this checkout the shell keeps its own behavior.
  const outside=mkdtempSync(join(tmpdir(),'delivery outside '))
  t.after(()=>rmSync(outside,{recursive:true,force:true}))
  assert.match(shell('print -r -- --include=*.none',outside).stderr,/no matches found/)
})

for(const kind of ['build-feature','fix-bug'])test(kind+' lets the coordinator prepare private scratch files but not change the checkout',t=>{
  const {hook,cwd}=setup(t,kind)
  const scratch=mkdtempSync(join(tmpdir(),'delivery-scratch-'))
  t.after(()=>rmSync(scratch,{recursive:true,force:true}))
  const ask=command=>hook('preflight','Bash',{command}).permissionDecision
  const program=(target,extra='')=>"python3 - <<'E'\nfrom pathlib import Path\np=Path('"+target+"')\nt='a > README.md'\np.write_text(t)\n"+extra+'E'
  for(const command of ['chmod +x '+scratch+'/tool.sh','chmod 600 '+scratch+'/a',"sed -i '' 's/a/b/; s/c/d/' "+scratch+'/a.md',
    "sed -i.bak -e 's/a/b/' "+scratch+'/a.md',"perl -pi -e 's/a/b/' "+scratch+'/a.md',program(scratch+'/a.md'),
    'S='+scratch+"; python3 - <<'E'\nopen('"+scratch+"/b','w').write('x > README.md')\nE\nwc -l $S/b",
    'git -c core.fsmonitor=false checkout -b feature'])assert.notEqual(ask(command),'deny',command)
  for(const command of ['chmod +x src/app/save.ts','chmod 600 README.md',"sed -i '' 's/a/b/' README.md","sed -i -e 's/a/b/' README.md",
    "perl -pi -e 's/a/b/' README.md",program('README.md'),program(cwd+'/README.md'),program(scratch+'/a',"q=Path('src/new.ts')\nq.write_bytes(b'x')\n"),
    'S='+scratch+"; python3 - <<'E'\nopen('README.md','w').write('x')\nE",program(scratch+'/a')+'\nrm README.md',
    "node - <<'E'\nrequire('fs').writeFileSync('README.md','x')\nE",'git -c core.fsmonitor=false checkout -- README.md'])
    assert.equal(ask(command),'deny',command)
  // The same reading protects generated folders from every role.
  const developer={agent_type:'delivery:developer',agent_id:'dev1'}
  assert.equal(hook('preflight','Bash',{command:program('outputs/core.xml')},developer).permissionDecision,'deny')
})

test('native filters accept spaces and match a braced file ID literally',()=>{
  const id='01234567-89ab-4cde-8f01-23456789abcd'
  assert.deepEqual(nativeFilter('Glob',{pattern:'steps/{'+id+'}.xml'}),{pattern:'steps/[{]'+id+'[}].xml'})
  assert.equal(nativeFilter('Glob',{pattern:'Shared Code/*.{csproj,sln}'}),undefined)
  assert.deepEqual(nativeFilter('Glob',{pattern:'a/{b/c d.xml,e/{f,g}.xml}'}),{pattern:'{a/b/c d.xml,a/e/f.xml,a/e/g.xml}'})
  for(const pattern of ['/{'+id+'}.xml','../{'+id+'}.xml','{a,{b,$c}}','{a,{b,`c`}}'])assert.equal(typeof nativeFilter('Glob',{pattern}),'string',pattern)
})

test('a discovery report may overrun slightly but not substantially',()=>{
  const run={workflowVersion:7,tier:'standard',timeline:[{stage:'discovery'}]}
  const check=words=>handbackProblem(run,'delivery:analyst',Array(words).fill('fact').join(' '))
  assert.equal(check(290),undefined)
  assert.match(check(301),/250 words/)
  assert.match(handbackProblem(run,'delivery:analyst','x'.repeat(2401)),/2400 characters/)
})

test('file search accepts ordinary wildcard names and explains an empty term',t=>{
  const {cwd}=setup(t,'fix-bug')
  const search=(...args)=>spawnSync(process.execPath,[plugin+'scripts/inspect.mjs','search',...args],{cwd,encoding:'utf8'})
  for(const filter of ['*','sav*.ts','*.ts','*.{ts,tsx}','save.ts'])assert.equal(JSON.parse(search('src','alert',filter).stdout).matches.length,1,filter)
  assert.equal(JSON.parse(search('src','alert','other*.ts').stdout).matches.length,0)
  assert.match(search('src','','*.ts').stderr,/Supply the text to find/)
  for(const filter of ['../*.ts','a/b.ts',':(top)*','-O'])assert.notEqual(search('src','alert',filter).status,0,filter)
})

test('CI is read every 30 seconds within the same hour',async()=>{
  let looks=0,waited=0
  const last=await watchCI(()=>{looks++;return {status:'PENDING'}},ms=>{waited+=ms})
  assert.equal(last.status,'PENDING')
  assert.deepEqual([looks,waited],[121,3600000])
  looks=0
  await watchCI(()=>{looks++;return {status:'PENDING'}},()=>{},30)
  assert.equal(looks,31)
})

test('dispatch joins a wrapped assignment and explains a refused one',t=>{
  const {run,call}=setup(t,'fix-bug')
  run('implement','Guard edits','node --test')
  const developer=(task,risk='low')=>call('dispatch','developer',risk,task)
  const {prompt}=JSON.parse(developer('Correct the guard.\n  Keep the\tother rules.').stdout)
  assert.match(prompt,/Correct the guard\. Keep the other rules\./)
  assert.match(developer('x'.repeat(2100)).stderr,/2100 characters.*--evidence/)
  assert.match(developer('Correct it','urgent').stderr,/low\|standard\|high\|escalated.*urgent/)
  assert.ok(developer('bad \u0007 text').status)
})
