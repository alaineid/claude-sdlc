import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fixture,plugin} from './delivery-fixture.mjs'
import {project,active,save} from '../plugins/delivery/scripts/store.mjs'

function setup(t){
  const f=fixture(t,'fix-bug',{slash:true,tier:'simple'})
  mkdirSync(join(f.cwd,'src'),{recursive:true})
  f.write('src/save.ts','Blocked\n')
  f.write('README.md','## Guard\n')
  f.git('add','.')
  f.git('commit','-qm','sources')
  return f
}
function final(t,...gates){
  const f=setup(t)
  f.run('implement','Guard edits',...gates)
  f.stop('developer',{model:'claude-sonnet',effort:'low'})
  const {candidate,required}=f.run('verify','none')
  f.run('coverage',candidate.token,'R1|gate|G1 guard')
  f.run('final',candidate.token,required.filter(role=>role!=='tester').join(','),...gates)
  const tester={agent_type:'delivery:tester',agent_id:'tester1',tool_use_id:'one'}
  return {...f,ask:command=>f.hook('preflight','Bash',{command},tester)}
}
const git='git -c core.fsmonitor=false '

test('a registered check that only reads still goes through its reservation',t=>{
  const {ask,run,cwd,git:g}=final(t,'node --test','git diff --check','grep -c Guard README.md')
  for(const command of [git+'diff --check','git --no-pager diff --check','git --no-optional-locks diff --check | head -5','git -C "'+cwd+'" diff --check','git diff --check | head',
    'git diff --check -- README.md','grep -c Guard README.md | head -5'])assert.equal(ask(command).permissionDecision,'deny',command)
  assert.equal(run('report').checks.gates[1].attempts,0)
  assert.deepEqual(ask('git diff --check'),{})
  assert.equal(run('report').checks.gates[1].attempts,1)
  // After CI every registered check is closed, while plain reads stay open.
  const p=project(cwd),state=active(p)[0],head=g('rev-parse','HEAD').trim()
  Object.assign(state,{phase:'ci-verified',scope:'pr',pr:{url:'https://github.com/sample-user/service/pull/21',host:'github',head},
    ci:{suites:['Unit'],results:{head,builds:[{name:'Unit',status:'PASS',ref:'run 5'}]}}})
  save(p,state)
  for(const command of ['git diff --check','grep -c Guard README.md','node --test',git+'show HEAD~2',git+'log main'])
    assert.equal(ask(command).permissionDecision,'deny',command)
  for(const command of [git+'show --stat HEAD',git+'log --oneline -3','cat README.md'])assert.notEqual(ask(command).permissionDecision,'deny',command)
})

test('missing inputs stay visible when a command hides its errors or shortens its output',t=>{
  const {ask}=final(t,'node --test')
  for(const command of ['grep -n Guard README.md gone 2>/dev/null | head -5','ls -l README.md gone | wc -l'])
    assert.match(ask(command).additionalContext,/\["gone"\]/,command)
  for(const command of ['cat gone 2>/dev/null | head -5','ls gone gone2 | wc -l'])assert.match(ask(command).permissionDecisionReason,/missing/,command)
})

test('Git evidence never runs a configured program or follows a branch that looks like a commit ID',t=>{
  const {ask,git:g}=final(t,'node --test')
  const denied=command=>ask(git+command).permissionDecision==='deny'
  const id=g('rev-parse','--short=7','HEAD~1').trim()
  for(const command of ['diff HEAD~1 HEAD','show HEAD','diff --stat '+id,'show '+id+':README.md'])assert.equal(denied(command),false,command)
  assert.ok(denied('log --format=%GS -1'))
  g('branch','1234567','HEAD~1')
  g('tag','20261231','HEAD~1')
  for(const command of ['diff --stat 1234567','show 1234567:README.md','show 20261231','log 1234567..HEAD'])assert.ok(denied(command),command)
  g('config','diff.custom.textconv','./convert')
  for(const command of ['diff HEAD~1 HEAD','show HEAD','log -U3 -1'])assert.ok(denied(command),command)
  for(const command of ['diff --stat HEAD~1 HEAD','log --oneline -3','show --no-ext-diff --no-textconv HEAD','diff --no-ext-diff --no-textconv HEAD~1 HEAD -- README.md'])
    assert.equal(denied(command),false,command)
})

test('write protection reads every sed form and every heredoc the way the shell does',t=>{
  const {hook,cwd}=setup(t)
  const scratch=realpathSync(mkdtempSync(join(tmpdir(),'delivery-scratch-')))
  t.after(()=>rmSync(scratch,{recursive:true,force:true}))
  const coordinator=command=>hook('preflight','Bash',{command}).permissionDecision
  const developer=command=>hook('preflight','Bash',{command},{agent_type:'delivery:developer',agent_id:'dev1'}).permissionDecision
  const python=(open,...body)=>[open,...body,'E'].join('\n')
  const write=file=>"open('"+file+"','w').write('x')"
  const edits=file=>["sed -i.bak -e's/a/b/' "+file,"sed -i '' -es/a/b/ "+file,"sed -i --expression='s/a/b/' "+file,"sed -i.bak -Ee's/a/b/' "+file,
    'sed -i -f edit.sed '+file,"sed -n -i.bak '' "+file,"sed --in-place 's/a/b/' "+file,"perl -pi -e's/a/b/' "+file]
  const hidden=file=>[python("python3 - <<'E' && \\",'rm '+file,'print(1)'),python("python3 - <<'E' > \\",file,'print(1)'),
    'cat > '+scratch+"/a <<EOF\npython3 - <<'E'\nEOF\nrm "+file+'\nE',"# note; python3 - <<'E'\nrm "+file+'\nE',"echo 'x\npython3 - <<\"E\"\n'\nrm "+file+'\nE',
    ...['# note \\\n#','echo a\\\\\n#','echo "x; python3 - <<\'E\'"\n#\nE',"echo $'\\'' '\npython3 - <<\"E\"\n'\n#\nE","python3 - <<'E'X\nprint(1)\nEX\n#\nE",
      'echo "${x:-"\'"}" \'\npython3 - <<"E"\n\'\n#\nE',"echo \\ #'\npython3 - <<\"E\"\n'\n#\nE",'echo $((1<<E))\necho \'\nE\npython3 - <<"X"\n\'\n#\nX',
      'X=1 \\\n#','time \\\n#','env X=1 \\\n#',"# don't\npython3 - <<'E'\nit's\nE\n#\necho 'x'",'node=1; E=2\necho $((\nnode <<"E"\n))\n#\nE',
      "a=b; echo $(( #a )) 'x\npython3 - <<\"E\"\n'\n#\nE","python3 - <<'E'\u00a0\nprint(1)\nE\u00a0\n#\nE","x\u00a0# 'a\npython3 - <<\"E\"\n'\n#\nE",
      "X='a python3 ' sh <<'E'\n#\nE","function python3 { sh; }\npython3 - <<'E'\n#\nE","python3 - <<'E' 'a\nb'\nx\nE\n#\nE",
      "sh >&python3 <<'E'\n#\nE","sh >|python3 <<'E'\n#\nE",'node=1\nE=2\na[0|node <<"E"\n]=1\n#\nE',"functions[node]=sh\nnode <<'E'\n#\nE","setopt cshjunkiequotes\npython3 - <<'E'\nx\nE\n#",
      'bash <<\'E\'\n#\nE','bash -s "; python3 -" <<\'E\'\n#\nE','cat <<\'E\' | sh\n#\nE','rm \\\n '+file+'\n#'].map(text=>text.replace(/^#$|#$|(?<=\n)#(?=\n)/m,'rm '+file)),
    "python3 - <<'E'\nprint(1)\nE\nrm "+file,"python3 - <<'A'\nprint(1)\nA\npython3 - <<'E'\n"+write(file)+'\nE']
  for(const name of ['CDPATH','SECONDS','PWD'])assert.equal(coordinator(name+'='+scratch+'\ncd $'+name+'\nrm README.md'),'deny',name)
  for(const change of ['read S <<< .','S[0]=.','print -v S .','unset S','for S in .; do echo; done'])
    assert.equal(coordinator('S='+scratch+'\n'+change+'\ncd $S\nrm README.md'),'deny',change)
  assert.equal(coordinator("git commit -F - <<'M'\n\ncd "+scratch+"\nM\npython3 - <<'E'\n"+write('README.md')+'\nE'),'deny')
  for(const command of [...edits('README.md'),...hidden('README.md'),python("cd src && python3 - <<'E'",write('new.ts'))])
    assert.equal(coordinator(command),'deny',command)
  for(const command of [...edits('outputs/core.xml'),...hidden('outputs/core.xml'),python("cd outputs && python3 - <<'E'",write('core.xml'))])
    assert.equal(developer(command),'deny',command)
  // Work in scratch stays allowed, also after changing into it.
  for(const command of [python('cd '+scratch+" && python3 - <<'E'",write('notes.md')),python('S='+scratch+"\ncd \"$S\" && python3 - <<'E'",write('notes.md')),
    ...["git tag v1 -F - <<'M'\nIt's a > b\nM\n",'git tag v2 -m "$(cat <<\'M\'\nIt\'s done\nM\n)"\n','cat > '+scratch+'/b <<M\nplain\nM\n','echo \x60date\x60\n',"NL=$'\\n'\n",'echo "$(basename "a b")"\n']
      .map(first=>first+'cat > '+scratch+"/a <<'E'\nrm README.md\nIt's\nE"),
    'mkdir -p '+scratch+'/x && cat > '+scratch+"/x/a <<'E'\nrm README.md\nE",python("python3 - <<'E' | head -5","print('it''s > README.md')")])
    assert.notEqual(coordinator(command),'deny',command)
  assert.ok(cwd)
})

test('a long command is checked quickly',t=>{
  const {hook}=setup(t),started=Date.now()
  const folders='S=/tmp\n'+('cd a;cd $S;'.repeat(100)+"python3 - <<'E'\nprint(1)\nE\n").repeat(40)
  for(const command of [folders,'"'+'$abc'.repeat(3000),'a=b '.repeat(3000)+'x;'.repeat(3000),"cat > /tmp/a <<'E'\n".repeat(500),'cd . && python3'+' '.repeat(4500)+'x > README.md','cat > '+' '.repeat(4500)+'x <<','a=b '.repeat(3000)+"python3 - <<'E'\nx\nE\nrm README.md"])
    hook('preflight','Bash',{command})
  assert.ok(Date.now()-started<8000)
  assert.ok(plugin)
})
