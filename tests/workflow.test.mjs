import test from 'node:test'
import {sourceFile,sourceRead} from './source-fixture.mjs'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,writeFileSync,statSync,symlinkSync,rmSync} from 'node:fs'
import {execFileSync,spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {plan,specialists} from '../plugins/delivery/scripts/policy.mjs'
import {stage,progress} from '../plugins/delivery/scripts/rounds.mjs'
import {parse,retrieve} from '../plugins/delivery/scripts/ticket.mjs'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const script=root+'scripts/run.mjs'
const session='session-A'
function project(t,git=true) {
  const cwd=mkdtempSync(join(tmpdir(),'delivery space '))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const opts={cwd,encoding:'utf8',env:{...process.env,HOME:cwd}}
  function g(...args){return execFileSync('git',args,opts)}
  if(git) {
    g('init','-q','-b','main')
    writeFileSync(join(cwd,'initial'),'base')
    g('add','initial')
    g('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','base')
  }
  const call=(...args)=>spawnSync(process.execPath,[script,...args],opts)
  const run=(...args)=>{
    const r=call(...args)
    assert.equal(r.status,0,r.stderr)
    return JSON.parse(r.stdout)
  }
  const start=(sid=session,kind='build-feature')=>run('start',kind,sid,'simple','local','none','summary','criterion')
  const approve=(id,commands=[])=>{
    const {run:state}=run('report',id)
    const event={cwd,session_id:state.session,agent_type:'delivery:tester',agent_id:'test-agent'}
    const hook=(script,data)=>execFileSync(process.execPath,[root+'hooks/'+script+'.mjs'],{...opts,input:JSON.stringify({...event,...data})})
    let {checkId}=state.verification
    if(commands.length){
      const final=run('final',id,state.candidate.token,state.required.filter(r=>r!=='tester').join(','),...commands)
      checkId=final.verification.checkId
      for(const [i,cmd] of commands.entries()){
        const task='fixture'+i
        const invocation={tool_name:'Bash',tool_use_id:task,tool_input:{command:cmd,run_in_background:true}}
        assert.equal(hook('preflight',invocation),'')
        if(final.checks.output?.['G'+(i+1)]){
          const path=join(cwd,'.git',task+'.output')
          writeFileSync(path,'test result')
          hook('gate-output',{...invocation,hook_event_name:'PostToolUse',tool_response:{
            backgroundTaskId:task,backgroundOutputPath:path}})
        }
      }
    }
    for(const [ref,entry] of Object.entries(state.testerSources??{}))
      hook('tester-source',sourceRead(ref,entry.path))
    const rows=[...state.criteria.map((_,i)=>'R'+(i+1)+'=PASS'),...commands.map((_,i)=>'G'+(i+1)+'=PASS')]
    hook('usage',{hook_event_name:'SubagentStop',last_assistant_message:'DELIVERY '+checkId+' '+rows.join(' ')+(state.workflowVersion>=5?' SCOPE=PASS':'')})
  }
  return {cwd,opts,g,call,run,start,approve}
}

test('domain selection is additive and cannot downgrade sensitive simple edits',()=>{
  assert.deepEqual(plan('simple','none'),{tier:'simple',domains:'none',required:['reviewer','tester']})
  const all=plan('simple',Object.keys(specialists).join(',')+',security')
  assert.equal(all.tier,'standard')
  assert.equal(all.required.length,8)
  const routes=JSON.parse(readFileSync(root+'routes.json'))
  for(const role of all.required) assert.ok(routes[role])
  for(const domain of ['foo','__proto__','constructor','api,none'])assert.throws(()=>plan('complex',domain))
})

test('incomplete runs survive a session change without crossing commands or projects',t=>{
  const {run,start,call,cwd,g}=project(t)
  const {id}=start()
  assert.equal(call('start','build-feature',session,'simple','local','none','one','two').status,1)
  run('note',id,'R1 complete, next review')
  assert.equal(run('resume','fix-bug','session-B').resume,false)
  const resumed=run('resume','build-feature','session-B')
  assert.equal(resumed.run.scope,'local')
  assert.equal(resumed.run.notes[0],'R1 complete, next review')
  assert.equal(resumed.reviewRequired,true)
  assert.equal(g('status','--porcelain'),'')
  assert.equal(statSync(join(cwd,'.git/delivery-v1/'+id+'.json')).mode&0o777,0o600)
  const other=project(t)
  assert.equal(other.run('resume','build-feature','session-C').resume,false)
  assert.equal(other.call('report',id).status,1)
  assert.equal(call('report','../config').status,1)
  g('switch','-q','-c','other')
  assert.match(call('resume','build-feature','session-C').stderr,/Branch/)
})

test('checkpoint notes accept the 564-character regression and keep short fields bounded',t=>{
  const {start,run,call}=project(t)
  const {id}=start(session,'fix-bug')
  const feature=start('feature-A','build-feature')
  run('note',feature.id,'s'.repeat(564))
  assert.equal(run('report',feature.id).run.notes[0].length,564)
  const notes=['x'.repeat(564),'y'.repeat(2000)]
  for(const note of notes) run('note',id,note)
  assert.match(call('note',id,'z'.repeat(2001)).stderr,/2000/)
  for(const bad of ['line\nbreak','line\rbreak',' ','a\tb'])assert.equal(call('note',id,bad).status,1)
  assert.equal(call('add',id,'a'.repeat(501)).status,1)
  assert.deepEqual(run('report',id).run.notes,notes)
})

test('disambiguate concurrent runs and invalidate old snapshots on resume',t=>{
  const {start,run,call}=project(t)
  const first=start(), second=start('session-B')
  assert.notEqual(first.id,second.id)
  assert.equal(run('resume','build-feature','session-C').choices.length,2)
  const frozen=run('verify',second.id,'none')
  const r=run('resume','build-feature','session-C',second.id)
  assert.equal(r.run.id,second.id)
  assert.ok(!r.run.candidate)
  assert.match(call('finish',second.id,frozen.candidate.token,'reviewer,tester','PASS|code|test').stderr,/Stale/)
})

test('finish requires all approvals and an ordered passing row per criterion',t=>{
  const {approve,start,run,call}=project(t)
  const {id}=start()
  run('add',id,'second criterion')
  run('verify',id,'api')
  const {candidate,required}=run('verify',id,'performance')
  assert.deepEqual(required,['reviewer','tester','compatibility-reviewer','performance-reviewer'])
  const approved=required.join(',')
  const finish=['finish',id,candidate.token]
  const row='PASS|cache.get|repro returned 19'
  assert.match(call(...finish,'reviewer,tester',row,row).stderr,/Missing/)
  assert.match(call(...finish,approved,row).stderr,/row/)
  for(const bad of ['FAIL|a|b','PASS| |b','PASS|file|','SKIP|a|b'])assert.match(call(...finish,approved,row,bad).stderr,/PASS/)
  approve(id)
  assert.equal(run(...finish,approved,row,row).phase,'complete')
  assert.equal(run('resume','build-feature','session-C').resume,false)
  assert.equal(run('report',id).run.evidence.length,2)
  assert.match(call('note',id,'stale').stderr,/already complete/)
})

test('new, staged, deleted and unstaged changes invalidate the freeze',t=>{
  const {start,cwd,g,call,run}=project(t)
  const {id}=start()
  const file=join(cwd,'new file')
  for(const edit of [()=>writeFileSync(file,'A'),()=>writeFileSync(file,'B'),()=>g('add','new file'),
    ()=>writeFileSync(join(cwd,'initial'),'C'),()=>rmSync(file)]){
    const {candidate}=run('verify',id,'none')
    edit()
    assert.match(call('finish',id,candidate.token,'reviewer,tester','PASS|code|test').stderr,/Stale/)
  }
})

test('no-Git checkpoints stay outside the source state and require manual comparison',t=>{
  const {start,run}=project(t,false)
  const {id}=start(session,'fix-bug')
  assert.equal(run('verify',id,'none').candidate.token,'manual')
  assert.equal(run('resume','fix-bug','session-D').run.id,id)
})

test('plan mode is never persisted, unsafe links are rejected',t=>{
  const {call,cwd}=project(t)
  const args=['start','build-feature',session,'simple']
  assert.equal(call(...args,'plan','none','x','y').status,1)
  symlinkSync(cwd,join(cwd,'.git/delivery-v1'))
  assert.match(call(...args,'local','none','x','y').stderr,/Unsafe/)
})

test('scoped usage hook deduplicates message blocks and resumed transcripts, excludes text',t=>{
  const {opts,cwd,start,run}=project(t)
  const {id}=start()
  const path=join(cwd,'agent-worker.jsonl')
  const evt={hook_event_name:'SubagentStop',cwd,agent_type:'delivery:tester',agent_id:'worker',session_id:session,
    effort:{level:'high'},model:'claude-sonnet-5-6',agent_transcript_path:path}
  const row={timestamp:'2026-01-01T00:00:00Z',type:'assistant',agentId:'worker',sessionId:session,
    message:{id:'same',model:evt.model,content:'sensitive',usage:{input_tokens:1000,output_tokens:200}}}
  writeFileSync(path,[row,row,{...row,sessionId:'OTHER'}].map(x=>JSON.stringify(x)).join('\n'))
  const hook=event=>execFileSync(process.execPath,[root+'hooks/usage.mjs'],{...opts,input:JSON.stringify(event)})
  hook({...evt,agent_type:'other:tester'})
  hook({...evt,session_id:'wrong-session'})
  assert.deepEqual(run('report',id).agents,[])
  hook(evt);hook(evt)
  const report=run('report',id)
  assert.equal(report.agents.length,1)
  assert.equal(report.agents[0].requests,1)
  assert.equal(report.agents[0].estimatedUSD,0.004)
  assert.equal(report.agents[0].effort,'high')
  assert.ok(!JSON.stringify(report).includes('sensitive'))
  const newer='claude-sonnet-future'
  writeFileSync(path,JSON.stringify({...row,message:{...row.message,model:newer}}))
  hook({...evt,model:newer})
  const latest=run('report',id).agents[0]
  assert.equal(latest.model,newer)
  assert.equal(latest.estimatedUSD,null)
  row.message.model='custom'
  writeFileSync(path,JSON.stringify(row))
  hook(evt)
  assert.equal(run('report',id).agents[0].estimatedUSD,null)
})

test('Jira lookup validates key and site, reads fields and never invokes a shell',()=>{
  assert.deepEqual(parse('DEMO-17'),{tracker:'jira',key:'DEMO-17'})
  const link='https://example.atlassian.net/browse/OPS-12?foo=1'
  const site='https://example.atlassian.net'
  const mock=(cmd,args,opts)=>{
    assert.equal(cmd,'acli')
    assert.deepEqual(args.slice(0,4),['jira','workitem','view','OPS-12'])
    assert.ok(!opts.shell)
    return JSON.stringify({key:'OPS-12',self:site+'/rest/api/3/issue/12',names:{customfield_1:'Acceptance Criteria'},
      fields:{summary:'Read only',description:'untrusted text',customfield_1:'preserve behavior'}})
  }
  assert.equal(retrieve(link,site,mock).acceptance.customfield_1,'preserve behavior')
  assert.throws(()=>retrieve(link,'https://other.test',mock),/site/)
  assert.throws(()=>retrieve('DEMO-123',null,()=>JSON.stringify({key:'DEMO-2'})),/Wrong/)
})

test('Azure lookup requires trusted organization, checks project and item, uses show only',()=>{
  const url='https://dev.azure.com/example/My%20Project/_workitems/edit/21'
  const mock=(cmd,args)=>{
    assert.equal(cmd,'az')
    assert.deepEqual(args.slice(0,7),['boards','work-item','show','--id','21','--organization','https://dev.azure.com/example'])
    return JSON.stringify({id:21,fields:{'System.TeamProject':'My Project','Microsoft.VSTS.Common.AcceptanceCriteria':'no stale quotes'}})
  }
  assert.equal(retrieve('AB#21','example',mock).acceptance,'no stale quotes')
  assert.equal(retrieve(url,'example',mock).key,21)
  assert.throws(()=>retrieve(url,'other',mock),/mismatch/)
  assert.throws(()=>retrieve('AB#21',undefined,mock),/organization/)
  assert.throws(()=>retrieve(url.replace('My%20','Other'),null,mock),/project/)
  for(const bad of ['12','AB#-3','DEMO-1;ls','AB#8 --help','https://dev.azure.com.fake/org/x/_workitems/edit/1','http://example.com/browse/DEMO-1'])assert.throws(()=>parse(bad))
})

test('both entry points carry checkpoint parameters and select scoped guidance',()=>{
  for(const name of ['build-feature','fix-bug']){
    const text=readFileSync(root+'skills/'+name+'/SKILL.md','utf8')
    for(const value of ['--design','--resume','$'+'{CLAUDE_SESSION_ID}','$'+'{CLAUDE_PLUGIN_ROOT}/scripts/run.mjs'])assert.ok(text.includes(value))
  }
  const flow=readFileSync(root+'workflow.md','utf8')
  for(const [key,role] of Object.entries(specialists)){
    assert.ok(flow.includes('| '+key+' |'))
    assert.ok(flow.includes(role))
  }
  assert.match(flow,/parallel.*disjoint/)
  assert.match(flow,/tracking.md/)
  assert.match(flow,/diagnostician owns reproduction/)
  assert.match(flow,/one owner per investigation/)
  for(const role of ['diagnostician','tester']) {
    const brief=readFileSync(root+'agents/'+role+'.md','utf8')
    for(const check of ['Playwright','MSW','prerequisites','BLOCKED'])assert.ok(brief.includes(check))
  }
  assert.match(readFileSync(root+'agents/reviewer.md','utf8'),/dead-code/)
  assert.match(readFileSync(root+'agents/developer.md','utf8'),/documented input/)
  assert.match(readFileSync(root+'agents/tester.md','utf8'),/BLOCKED/)
})

for(const kind of ['build-feature','fix-bug']) {
  test(kind+' keeps multi-ticket state through resume, verification, publication and later merge',t=>{
    const {approve,start,run,call,g,cwd,opts}=project(t)
    const dispatch=sid=>execFileSync(process.execPath,[root+'hooks/route.mjs'],{...opts,
      env:{PATH:process.env.PATH,HOME:cwd},
      input:JSON.stringify({cwd,session_id:sid,tool_name:'Agent',tool_input:{
        subagent_type:'delivery:analyst',model:'sonnet',effort:'medium',
        prompt:'Risk: standard\nRead this guide first using Read: "'+root+'superpowers/design.md"\nAssess impact'
      }})})
    const url='https://dev.azure.com/acme/Project/_workitems/edit/'
    const pr='https://dev.azure.com/acme/Project/_git/example/pullrequest/1'
    const branch='main',head=g('rev-parse','HEAD').trim()
    assert.equal(call('ticket',start().id,url+'7','Proposed','Active').status,1)
    const issue='https://example.atlassian.net/browse/APP-7'
    const refs=[url+'7',url+'8',issue,issue+'3']
    const {id}=run('start',kind,'session-B','standard','pr','none',
      ...refs.map(ref=>'--ticket='+ref),'Scoped work','R1')
    for(const ref of refs)run('source',id,ref,sourceFile(ref))
    assert.equal(run('ticket',id,url+'7','Proposed','Active').action,'transition')
    run('ticket',id,url+'8','InProgress')
    assert.equal(run('ticket',id,issue,'Proposed','In Progress').target,'In Progress')
    run('ticket',id,issue,'InProgress')
    assert.equal(run('ticket',id,issue+'3','Proposed','--access=read-only').afterMerge,false)
    assert.equal(run('resume',kind,'session-C',id).run.tickets.length,4)
    assert.equal(dispatch('session-B'),'')
    const denied=JSON.parse(dispatch('session-C')).hookSpecificOutput
    assert.equal(denied.permissionDecision,'deny')
    assert.match(denied.permissionDecisionReason,/ticket start/)
    assert.equal(denied.updatedInput,undefined)
    assert.match(call('verify',id,'none').stderr,/Verify the ticket/)
    run('ticket',id,url+'7','InProgress')
    assert.equal(dispatch('session-C'),'')
    for(const ref of refs)run('acceptance',id,ref,'R1|check|original outcome')
    const frozen=run('verify',id,'none')
    assert.equal(call('link',id,pr,branch,head).status,1)
    approve(id)
    run('finish',id,frozen.candidate.token,'reviewer,tester','PASS|code|test')
    assert.equal(call('sync',id,kind).status,1)
    assert.equal(call('link',id,pr,branch,'c'.repeat(40)).status,1)
    run('link',id,pr,branch,head)
    assert.equal(run('sync',id,kind).pr.url,pr)
    assert.deepEqual(run('sync',id,kind,pr,branch,head,'active').tickets,[])
    const merged=['sync',id,kind,pr,branch,head,'completed','b'.repeat(40)]
    assert.deepEqual(run(...merged).tickets,[])
    assert.deepEqual(run(...merged,new Date().toISOString(),'--release').tickets,[url+'7',url+'8',issue])
    assert.equal(g('status','--porcelain'),'')
    const doc=readFileSync(root+'skills/'+kind+'/SKILL.md','utf8')
    assert.ok(doc.includes('/'+kind+' --sync <id>'))
    assert.ok(doc.includes('$'+'{CLAUDE_PLUGIN_ROOT}/lifecycle.md'))
    assert.ok(doc.indexOf('verify eligible ticket starts')<doc.indexOf('Before calling Agent'))
  })
}

for(const kind of ['build-feature','fix-bug']) {
  test(kind+' selects ready PR publication by default and respects local-only runs',t=>{
    const {approve,run,call}=project(t)
    const doc=readFileSync(root+'skills/'+kind+'/SKILL.md','utf8')
    assert.match(doc,/By default, after independent reviews and the applicable local release checkpoint pass.*open or update one ready-for-review PR/)
    assert.match(doc,/Wait for successful finish on ordinary local workflows or prepublish for CI or deployment-dependent verification before staging or committing/)
    assert.match(doc,/Keep hosted tests pending until observed/)
    assert.match(doc,/Skip publication for --plan, --local and --sync/)
    const publication=readFileSync(root+'publication.md','utf8')
    assert.match(publication,/Reuse the matching PR/)
    assert.match(publication,/Never create drafts/)
    assert.match(publication,/No automatic merge/)
    for(const scope of ['default','pr','local']) {
      const {id}=run('start',kind,session,'simple',scope,'none','Feature or fix','R1')
      const {candidate}=run('verify',id,'none')
      assert.equal(call('finish',id,candidate.token,'tester','PASS|code|test').status,1)
      approve(id)
      const result=run('finish',id,candidate.token,'reviewer,tester','PASS|code|test')
      assert.equal(result.next,scope==='local'?'report-local':'publish-ready-pr')
    }
  })
}

for(const kind of ['build-feature','fix-bug']) {
  test(kind+' scopes a revision to changed files without carrying forward verdicts',t=>{
    const {approve,cwd,start,run,call}=project(t)
    const {id}=start(session,kind)
    const edit=(path,content)=>writeFileSync(join(cwd,path),content)
    edit('initial','changed')
    edit('temporary','A')
    edit('unchanged','A')
    const first=run('verify',id,'ui')
    assert.equal(first.verification.mode,'full')
    assert.equal(first.verification.fullSuiteOwner,'tester')
    assert.equal(first.progress.round,1)
    assert.equal(run('verify',id,'ui').verification.alreadyFrozen,true)
    assert.match(call('revise',id,'invalid','missing focus').stderr,/Stale/)
    const summary='Reviewer found a focus regression. Verify keyboard navigation.'
    const after=run('revise',id,first.candidate.token,'blocker',summary,'initial|focus|restore focus|keyboard')
    assert.equal(after.progress.stage,'revision')
    assert.equal(after.candidate,undefined)
    assert.match(call('finish',id,first.candidate.token,'tester,reviewer,ui-reviewer','PASS|code|ok').stderr,/Stale/)
    edit('initial','base')
    rmSync(join(cwd,'temporary'))
    edit('new name.txt','B')
    run('resolved',id,'F1.1','focus restored with keyboard')
    const second=run('verify',id,'none')
    assert.equal(second.progress.round,2)
    assert.equal(second.verification.mode,'focused')
    assert.deepEqual(second.verification.changedPaths,['initial','new name.txt','temporary'])
    assert.equal(second.verification.previous.summary,summary)
    assert.equal(second.verification.previous.token,first.candidate.token)
    assert.deepEqual(second.required,first.required)
    assert.match(call('finish',id,second.candidate.token,'tester,reviewer','PASS|code|ok').stderr,/Missing/)
    approve(id)
    const result=run('finish',id,second.candidate.token,'tester,reviewer,ui-reviewer','PASS|code|ok')
    assert.equal(result.progress.round,2)
    assert.equal(result.progress.stage,'complete')
    assert.equal(result.next,'report-local')
  })
}

test('verification widens on resume, new scope, new risk, index changes and manual snapshots',t=>{
  const {cwd,start,run,call,g}=project(t)
  const {id}=start()
  const freeze=(...args)=>run('verify',id,...args)
  const revise=()=>run('revise',id,freeze('none').candidate.token,'required','reviewed')
  revise()
  assert.equal(freeze('none').verification.mode,'unchanged')
  revise()
  writeFileSync(join(cwd,'package.json'),'{}')
  assert.equal(freeze('none').verification.mode,'full')
  revise()
  run('add',id,'new outcome')
  assert.equal(freeze('none').verification.mode,'full')
  revise()
  assert.equal(freeze('security').verification.mode,'full')
  revise()
  writeFileSync(join(cwd,'initial'),'other')
  g('add','initial')
  assert.equal(freeze('none').verification.mode,'full')
  revise()
  run('resume','build-feature','session-B',id)
  assert.equal(freeze('none').verification.mode,'full')
  revise()
  assert.equal(freeze('none','--full').verification.mode,'full')
  const token=freeze('none').candidate.token
  writeFileSync(join(cwd,'initial'),'later')
  assert.match(call('revise',id,token,'old summary').stderr,/Stale/)
  const other=project(t,false)
  const manual=other.start().id
  other.run('verify',manual,'none')
  other.run('revise',manual,'manual','required','manual checks')
  assert.equal(other.run('verify',manual,'none').verification.mode,'full')
})

test('stage reporting separates waits, sums repeated stages and stops at acceptance',()=>{
  const run={phase:'working',started:new Date(0).toISOString()}
  stage(run,'implementation',5000)
  stage(run,'waiting-user',15000)
  stage(run,'implementation',35000)
  stage(run,'review',40000)
  assert.deepEqual(progress(run,43000),{stage:'review',round:0,elapsedSeconds:43,stageSeconds:3,
    totals:{discovery:5,implementation:15,'waiting-user':20,review:3}})
  assert.throws(()=>stage(run,'unknown'))
  stage(run,'complete',45000)
  run.phase='complete'
  run.completed=new Date(45000).toISOString()
  assert.equal(progress(run,90000).elapsedSeconds,45)
})

test('progress updates preserve the freeze and cannot finish a run',t=>{
  const {start,run,call}=project(t)
  const {id}=start()
  run('stage',id,'waiting-user')
  assert.equal(run('report',id).progress.stage,'waiting-user')
  assert.equal(call('stage',id,'complete').status,1)
  const {candidate}=run('verify',id,'none')
  assert.deepEqual(run('stage',id,'waiting-environment').candidate,candidate)
  assert.equal(run('stage',id,'review').progress.stage,'review')
})

test('usage ignores historical attachments and time between agent assignments',t=>{
  const {cwd,opts,start,run}=project(t)
  const {id}=start()
  const path=join(cwd,'agent-worker.jsonl')
  const evt={hook_event_name:'SubagentStop',cwd,agent_type:'delivery:tester',agent_id:'worker',session_id:session,
    model:'claude-sonnet-5-6',agent_transcript_path:path}
  const entry=(s,type,content=[])=>JSON.stringify({type,agentId:'worker',sessionId:session,
    timestamp:new Date(s*1000).toISOString(),message:{id:String(s),model:evt.model,usage:{output_tokens:10},content}})
  const handback=[{type:'tool_use',name:'SubagentHandback'}]
  writeFileSync(path,[entry(1,'attachment'),entry(100,'api-request'),entry(120,'assistant',handback),
    entry(50,'attachment'),entry(300,'api-request'),entry(330,'assistant',handback)].join('\n'))
  execFileSync(process.execPath,[root+'hooks/usage.mjs'],{...opts,input:JSON.stringify(evt)})
  const [agent]=run('report',id).agents
  assert.equal(agent.seconds,50)
  assert.equal(agent.segments,2)
  assert.equal(agent.requests,2)
})

for(const kind of ['fix-bug','build-feature']) {
  test(kind+' keeps discovery time, shares evidence and defers optional review without refreezing',t=>{
    const {approve,start,run,call,cwd}=project(t)
    const {id}=start(session,kind)
    assert.equal(run('note',id,'Early probe').progress.stage,'discovery')
    assert.equal(run('add',id,'second').progress.stage,'discovery')
    const summary='R1 baseline in scratch/control, fixture v2, required test suite'
    const work=run('implement',id,summary,'npm test','npm test')
    assert.equal(work.progress.stage,'implementation')
    assert.equal(work.gateCount,1)
    assert.doesNotMatch(JSON.stringify(run('report',id)),/npm test/)
    const frozen=run('verify',id,'none')
    assert.equal(frozen.verification.handoff,summary)
    const token=frozen.candidate.token
    assert.equal(call('implement',id,'restart').status,1)
    assert.equal(call('revise',id,token,'maybe fix nits').status,1)
    assert.equal(call('revise',id,token,'anything','change it').status,1)
    const opt=run('revise',id,token,'optional','extra documentation')
    assert.equal(opt.next,'continue-review')
    assert.equal(opt.candidate.token,token)
    assert.equal(opt.progress.round,1)
    assert.equal(run('verify',id,'none').verification.alreadyFrozen,true)
    assert.equal(call('finish',id,token,'reviewer','PASS|a|b','PASS|b|c').status,1)
    const repair=run('revise',id,token,'blocker','R1 failed fixture v2','initial|save|fix R1|fixture v2')
    writeFileSync(join(cwd,'initial'),'updated')
    run('resolved',id,'F1.1','fixture v2 passes')
    assert.equal(repair.progress.stage,'revision')
    assert.equal(repair.candidate,undefined)
    const current=run('verify',id,'none')
    assert.equal(current.verification.previous.summary,'R1 failed fixture v2')
    approve(id,['npm test'])
    const done=run('finish',id,current.candidate.token,'reviewer,tester','PASS|a|b','PASS|b|c')
    assert.deepEqual(done.followUps,['extra documentation'])
  })
}

test('budget excludes waits and starts again with a new review round',()=>{
  const run={tier:'standard',phase:'working',started:new Date(0).toISOString()}
  stage(run,'discovery',0)
  assert.equal(progress(run,1000).budget.reassess,false)
  stage(run,'waiting-environment',240000)
  assert.equal(progress(run,920000).budget,undefined)
  stage(run,'discovery',930000)
  assert.equal(progress(run,930000).budget.reassess,false)
  assert.equal(progress(run,1000000).budget.reassess,true)
  stage(run,'review',1000000)
  assert.equal(progress(run,1600000).budget.reassess,true)
  stage(run,'revision',1600000)
  stage(run,'review',1700000)
  assert.equal(progress(run,1700000).budget.reassess,false)
})

test('only registered broad gates belong to the tester, scoped to the session and checkout',t=>{
  const {cwd,opts,run,start}=project(t)
  const {id}=start()
  const hook=(role,command,sid=session)=>execFileSync(process.execPath,[root+'hooks/preflight.mjs'],{...opts,
    input:JSON.stringify({cwd,agent_type:role,agent_id:'worker',session_id:sid,tool_name:'Bash',tool_input:{command}})})
  run('implement',id,'Focused test R1','npm test')
  assert.match(hook('delivery:developer','npm test'),/tester/)
  assert.equal(hook('delivery:developer','npm test -- focused'),'')
  assert.equal(hook('delivery:developer','npm test','other-session'),'')
  assert.equal(hook('other:developer','npm test'),'')
  assert.match(hook('delivery:tester','npm test'),/freeze/)
  const full='cd /tmp/scratchpad/mut/build && mono /tmp/xunit.console.exe test.dll -noshadow -noappdomain'
  run('verify',id,'none')
  assert.match(hook('delivery:tester',full),/focused/)
  assert.equal(hook('delivery:tester',full+' -method Tests.One'),'')
  assert.equal(hook('delivery:tester',full.replace('/mut/','/candidate/')),'')
  assert.equal(hook('delivery:tester',full,'another'),'')
  run('verify',id,'none','--full-mutations')
  assert.equal(hook('delivery:tester',full),'')
  run('resume','build-feature','session-next',id)
  assert.equal(hook('delivery:developer','npm test','session-next'),'')
})

test('over-budget work gets one nonblocking reminder per agent and stage',t=>{
  const {cwd,opts,run,start}=project(t)
  const {id}=start()
  const path=join(cwd,'.git/delivery-v1',id+'.json')
  const data=JSON.parse(readFileSync(path,'utf8'))
  data.started=data.timeline[0].at=new Date(0).toISOString()
  writeFileSync(path,JSON.stringify(data))
  const probe=()=>execFileSync(process.execPath,[root+'hooks/preflight.mjs'],{...opts,
    input:JSON.stringify({cwd,agent_type:'delivery:diagnostician',agent_id:'worker',session_id:session,tool_name:'Bash',tool_input:{command:'git status'}})})
  const result=JSON.parse(probe()).hookSpecificOutput
  assert.match(result.additionalContext,/reassess/i)
  assert.equal(result.permissionDecision,undefined)
  assert.equal(probe(),'')
  assert.equal(run('implement',id,'next').previousBudget.reassess,true)
  assert.equal(probe(),'')
})

test('mutation guard ignores output paths when checking test locations',t=>{
  const {start,run,cwd,opts}=project(t)
  const {id}=start()
  run('verify',id,'none')
  const probe=command=>execFileSync(process.execPath,[root+'hooks/preflight.mjs'],{...opts,
    input:JSON.stringify({cwd,agent_type:'delivery:tester',agent_id:'tester',session_id:session,tool_name:'Bash',tool_input:{command}})})
  assert.equal(probe('npm test > /tmp/scratchpad/mut/report.txt'),'')
  assert.equal(probe('cd /tmp/scratchpad/mut && npm test -- focused'),'')
  assert.match(probe('cd /tmp/scratchpad/mut && npm test'),/focused/)
  assert.match(probe('cd /tmp/scratchpad/mut && dotnet test My.Tests.csproj -c Release'),/focused/)
  assert.equal(probe('cd /tmp/scratchpad/mut && dotnet test My.Tests.csproj --filter Name=x'),'')
})

test('pre-1.5 frozen checkpoints can finish a legacy revision',t=>{
  const {start,run,cwd}=project(t)
  const {id}=start()
  const {candidate}=run('verify',id,'none')
  const path=join(cwd,'.git/delivery-v1',id+'.json')
  const data=JSON.parse(readFileSync(path,'utf8'))
  delete data.workflowVersion
  writeFileSync(path,JSON.stringify(data))
  assert.equal(run('revise',id,candidate.token,'An older session').progress.stage,'revision')
})

test('a late sync uses the actual merge time and leaves acceptance and publication durations unchanged',()=>{
  const at=seconds=>new Date(seconds*1000).toISOString()
  const run={phase:'complete',started:at(0),completed:at(300),pr:{linkedAt:at(330)}}
  const pending=progress(run,420000)
  assert.equal(pending.elapsedSeconds,300)
  assert.equal(pending.publicationSeconds,30)
  assert.equal(pending.toPrSeconds,330)
  assert.equal(pending.mergeWaitSeconds,null)
  assert.equal(pending.sinceLinkSeconds,90)
  run.mergedAt=at(3600)
  const final=progress(run,99000000)
  assert.equal(final.mergeWaitSeconds,3270)
  assert.equal(final.elapsedSeconds,300)
  assert.equal(final.sinceLinkSeconds,undefined)
})

test('zero-padded rule codes do not claim Jira scope or hide real ticket references',t=>{
  const {call,run}=project(t)
  const ticket='https://dev.azure.com/example/Project/_workitems/edit/1241'
  const start=['start','build-feature',session,'simple','default','none','--ticket='+ticket]
  for(const extra of ['DL-7','AC_2-44','AB#1242','https://example.atlassian.net/browse/DL-07',
      'https://dev.azure.com/other/Project/_workitems/edit/1241'])
    assert.match(call(...start,'Apply rule DL-07 for '+extra,'result').stderr,/Declare every requested ticket/)
  const result=run(...start,'Daily report (rule DL-07) for AB#1241','result')
  assert.deepEqual(result.ticketScope,[ticket])
})

test('stage return restores pre-publication work across waits without changing approval or the frozen candidate',t=>{
  const {run,start}=project(t)
  const {id}=start()
  run('stage',id,'waiting-user')
  assert.equal(run('stage',id,'return').progress.stage,'discovery')
  run('implement',id,'work')
  run('stage',id,'waiting-user')
  run('stage',id,'waiting-environment')
  const restored=run('stage',id,'return')
  assert.equal(restored.progress.stage,'implementation')
  assert.equal(restored.phase,'working')
  const {candidate,verification}=run('verify',id,'none')
  run('stage',id,'waiting-user')
  const resumed=run('stage',id,'return')
  assert.equal(resumed.progress.stage,'review')
  assert.deepEqual(resumed.candidate,candidate)
  assert.deepEqual(run('report',id).run.verification,verification)
})
