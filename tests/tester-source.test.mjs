import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {mkdtempSync,readFileSync,readdirSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {checks,requireTester,reserve} from '../plugins/delivery/scripts/checks.mjs'
import {project,save,usage} from '../plugins/delivery/scripts/store.mjs'
import {recordSource,sourceStatus} from '../plugins/delivery/scripts/tester-source.mjs'
import {sourceFile,sourceRead} from './source-fixture.mjs'

const hook=fileURLToPath(new URL('../plugins/delivery/hooks/tester-source.mjs',import.meta.url))
const azure='https://dev.azure.com/example/Board%20One/_workitems/edit/77'
const jira='https://example.atlassian.net/browse/APP-12'
const tester='tester-123'

function fixture(t){
  const cwd=mkdtempSync(join(tmpdir(),'source review '))
  t.after(()=>rmSync(cwd,{force:true,recursive:true}))
  execFileSync('git',['init','-q','-b','test'],{cwd})
  const p=project(cwd)
  const run={id:'deadc0ffee',root:p.root,workflowVersion:7,scope:'default',phase:'review',session:'original-sid',
    candidate:{token:'eab378d7341678e4'},verification:{checkId:'44b385bcfd02',batch:'44b385bcfd02'},
    sourceReview:true,ticketScope:[azure,jira]}
  const status=(agent=tester)=>sourceStatus(p,run,agent)
  const read=(event,overrides={})=>{
    save(p,run)
    const input=JSON.stringify({cwd,session_id:run.session,agent_type:'delivery:tester',agent_id:tester,...event,...overrides})
    assert.equal(execFileSync(process.execPath,[hook],{input,cwd,encoding:'utf8'}),'')
  }
  return {p,run,status,read}
}

test('each ticket needs a complete read by the same tester on this session and candidate',t=>{
  const {p,run,status,read}=fixture(t)
  const files=[sourceFile(azure),sourceFile(jira)]
  assert.deepEqual(status().missing,[azure,jira])
  assert.deepEqual(status().unregistered,[azure,jira])
  assert.equal(recordSource(p,run,azure,files[0]),true)
  assert.equal(recordSource(p,run,azure,files[0]),false)
  assert.deepEqual(status().unregistered,[jira])
  assert.equal(recordSource(p,run,jira,files[1]),true)
  assert.deepEqual(status().paths,{[azure]:files[0],[jira]:files[1]})
  read(sourceRead(azure,files[0]))
  assert.deepEqual(status().missing,[jira])
  const second=sourceRead(jira,files[1])
  read(second,{agent_id:'other'})
  assert.deepEqual(status('other').missing,[azure])
  assert.deepEqual(status().missing,[jira])
  read(second)
  assert.deepEqual(status().missing,[])
  assert.deepEqual(sourceStatus(p,run).missing,[azure,jira])
  for(const filename of readdirSync(p.dir))
    assert.doesNotMatch(readFileSync(join(p.dir,filename),'utf8'),/authorized customer|Original acceptance/)
  run.phase='ci-verified'
  run.verification.checkId='12abc192d46f'
  assert.deepEqual(status().missing,[])
  for(const patch of [{verification:{...run.verification,batch:'112233445566'}},
    {candidate:{token:'other'}},{id:'aeba989898'},{session:'new-session'}])
    assert.deepEqual(sourceStatus(p,{...run,...patch},tester).missing,[azure,jira])
  const updated=sourceFile(azure)
  writeFileSync(updated,azure+'\nNow every account holder can read the changed record.')
  recordSource(p,run,azure,updated)
  assert.deepEqual(status().missing,[azure])
  read(sourceRead(azure,updated))
  assert.deepEqual(status().missing,[])
})

test('a partial, malformed or stale read cannot establish an independent source check',t=>{
  const {p,run,status,read}=fixture(t)
  const path=sourceFile(azure)
  recordSource(p,run,azure,path)
  const e=sourceRead(azure,path)
  const file=e.tool_response.file
  for(const patch of [{hook_event_name:'PostToolUseFailure'},{tool_name:'Grep'},{agent_type:'delivery:reviewer'},
    {agent_id:''},{session_id:'elsewhere'},{tool_input:{file_path:path,offset:2}},{tool_input:{file_path:path,limit:1}},
    {tool_input:{file_path:sourceFile(azure)}},{tool_response:{type:'image',file}},
    {tool_response:{is_error:true,type:'text',file}},...[
      {content:file.content.slice(0,-1)},{filePath:sourceFile(azure)},{numLines:0},{startLine:2},{totalLines:3}
    ].map(delta=>({tool_response:{type:'text',file:{...file,...delta}}}))]){
    read(e,patch)
    assert.deepEqual(status().missing,[azure,jira])
  }
  writeFileSync(path,azure+'\nDifferent condition that the assigned tester has not read.')
  read(e)
  assert.deepEqual(status().missing,[azure,jira])
  read(sourceRead(azure,path))
  assert.deepEqual(status().missing,[azure,jira])
  writeFileSync(path,file.content)
  read(e)
  assert.deepEqual(status().missing,[jira])
  writeFileSync(path,azure+'\nAdditional cases changed after review.')
  assert.deepEqual(status().missing,[azure,jira])
})

test('registration requires a bounded regular text file anchored to the exact scoped ticket',t=>{
  const {p,run}=fixture(t)
  const path=sourceFile(azure)
  assert.throws(()=>recordSource(p,run,azure,'relative.txt'))
  assert.throws(()=>recordSource(p,run,jira,path))
  assert.throws(()=>recordSource(p,run,'https://other.invalid',path))
  assert.throws(()=>recordSource(p,run,azure,p.dir))
  symlinkSync(path,join(p.root,'test-link'))
  assert.throws(()=>recordSource(p,run,azure,join(p.root,'test-link')))
  for(const body of ['','\nR1=PASS','\nTBD','\n'+'a'.repeat(33000),'\n'+'a\n'.repeat(302),
    '\nAn unsafe\u0000binary ticket payload with a null byte.','\n'+' '.repeat(30)]){
    writeFileSync(path,azure+body)
    assert.throws(()=>recordSource(p,run,azure,path))
  }
  assert.equal(run.testerSources,undefined)
})

test('new source reads do not change local scopes, untracked work or in-flight older runs',t=>{
  const {p,run}=fixture(t)
  for(const patch of [{sourceReview:undefined},{workflowVersion:6},{scope:'local'},{ticketScope:[]},{ticketScope:undefined}]){
    const old={...run,...patch}
    assert.deepEqual(sourceStatus(p,old,tester).required,[])
    assert.deepEqual(sourceStatus(p,old,tester).missing,[])
    assert.throws(()=>recordSource(p,old,azure,sourceFile(azure)))
  }
})

test('only a finished run can archive its ticket excerpt without losing a recorded read',t=>{
  const {p,run,status,read}=fixture(t)
  const file=sourceFile(azure)
  recordSource(p,run,azure,file)
  read(sourceRead(azure,file))
  run.phase='complete'
  rmSync(file)
  assert.deepEqual(status().missing,[jira])
  assert.deepEqual(status('someone-else').missing,[azure,jira])
  run.phase='review'
  assert.deepEqual(status().missing,[azure,jira])
})

test('a delayed source read cannot upgrade a stale tester verdict or require rerunning a passed gate',t=>{
  const {p,run,read}=fixture(t)
  run.ticketScope=[azure]
  run.criteria=['Record visible']
  run.verification.attempts=[1]
  run.verification.final=true
  const path=sourceFile(azure)
  recordSource(p,run,azure,path)
  save(p,run)
  assert.equal(reserve(p,run,0),undefined)
  const verdict=()=>{
    const input=JSON.stringify({cwd:p.root,session_id:run.session,agent_type:'delivery:tester',agent_id:tester,
      hook_event_name:'SubagentStop',last_assistant_message:'DELIVERY '+run.verification.checkId+' R1=PASS G1=PASS SCOPE=PASS'})
    execFileSync(process.execPath,[fileURLToPath(new URL('../plugins/delivery/hooks/usage.mjs',import.meta.url))],
      {input,cwd:p.root,encoding:'utf8'})
  }
  const signoff=()=>requireTester(p,run,usage(p,run.id))
  verdict()
  assert.throws(signoff,/original ticket/)
  read(sourceRead(azure,path))
  assert.throws(signoff,/SCOPE/)
  verdict()
  signoff()
  run.session='resumed-sid'
  read(sourceRead(azure,path))
  assert.throws(signoff,/SCOPE/)
  verdict()
  signoff()
  assert.deepEqual(checks(p,run,usage(p,run.id)).gates,[{id:'G1',attempts:1,status:'PASS'}])
})

test('tester dispatch requires the full set of current original ticket paths',t=>{
  const {p,run}=fixture(t)
  run.tickets=run.ticketScope.map(url=>({url,action:'active'}))
  const guide=fileURLToPath(new URL('../plugins/delivery/superpowers/verification.md',import.meta.url))
  const route=fileURLToPath(new URL('../plugins/delivery/hooks/route.mjs',import.meta.url))
  function dispatch(...files){
    save(p,run)
    const prompt='Risk: high\nRead this guide first using Read: '+JSON.stringify(guide)+'\nRead '+files.join(' ')
    const input=JSON.stringify({session_id:run.session,cwd:p.root,tool_name:'Agent',
      tool_input:{subagent_type:'delivery:tester',model:'sonnet',effort:'high',prompt}})
    const output=execFileSync(process.execPath,[route],{input,cwd:p.root,encoding:'utf8',env:{PATH:process.env.PATH}})
    return output && JSON.parse(output).hookSpecificOutput.permissionDecisionReason
  }
  assert.match(dispatch(),/unregistered/)
  const files=run.ticketScope.map(url=>sourceFile(url))
  for(const [i,url] of run.ticketScope.entries())recordSource(p,run,url,files[i])
  assert.match(dispatch(files[0]),/sources.paths/)
  assert.equal(dispatch(...files),'')
  writeFileSync(files[1],'changed')
  assert.match(dispatch(...files),/unregistered/)
})
