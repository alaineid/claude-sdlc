// Exercise discovery and a real tester Read using a loopback model, fake ticket and no remote services.
import assert from 'node:assert/strict'
import {execFile,execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {appendFileSync,mkdtempSync,rmSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {json} from 'node:stream/consumers'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {sourceFile} from './source-fixture.mjs'

const plugin=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const key='sk-ant-local-only'
const home=mkdtempSync(join(tmpdir(),'delivery-ticket-read-'))
let path,assignment,round,workerSteps,read,footer,matched
let discovery,focusAfter,reminded,corrected,expanded,prRoute,condensing
const search={command:'grep -rl "review-token" . --include=*.ts --include=*.cs | grep -v package-lock | head -40',description:'Find source files'}
function matches(messages){
  const evidence=JSON.stringify(messages.at(-1).content.filter(item=>item.type==='tool_result' && !item.is_error))
  return evidence.includes('one.cs') && evidence.includes('two.ts') && !evidence.includes('other.md')
}
const server=createServer(async(req,res)=>{
  if(req.url.split('?')[0]!=='/v1/messages' || req.headers['x-api-key']!==key){
    res.writeHead(404).end()
    return
  }
  const {messages,model,output_config}=await json(req)
  const worker=messages.some(m=>m.role==='user' && JSON.stringify(m.content).includes('Inspect the fixture:'))
  let use,input
  if(++round===1){use='Agent';input=assignment}
  else if(assignment.subagent_type==='delivery:pr-assistant'){
    if(worker)prRoute=[model,output_config?.effort]
  }else if(discovery){
    const diagnostic=assignment.subagent_type==='delivery:diagnostician'
    if(worker && condensing){
      condensing=JSON.stringify(messages).includes('Condense the existing evidence')?'corrected':'unexpected'
    }else if(worker){
      const step=workerSteps++
      if((step===1 || step===2) && matches(messages))expanded++
      if(step===0){
        use='Glob'
        input={pattern:'{one.{cs,ts},two.ts}'}
      }else if(step===1){
        use='Grep'
        input={pattern:'review-token',glob:'{one,two}.{cs,ts}'}
      }else if(step<focusAfter){
        use='Grep'
        input={pattern:'review-token|fixture-'+step,glob:'*.{cs,ts}'}
      }else if(step===focusAfter){
        reminded=JSON.stringify(messages).includes('Discovery has used '+focusAfter)
        if(diagnostic){use='Bash';input=search}
      }else corrected=matches(messages)
    }else if(!diagnostic){
      if(workerSteps===focusAfter+1){workerSteps++;use='Bash';input=search}
      else corrected=matches(messages)
    }
  }else if(worker){
    use=['Read','Grep'][workerSteps++]
    input=use==='Grep'?{pattern:'review-token',glob:'*.{cs,ts}'}:{file_path:path}
    if(!use){
      matched=matches(messages)
      if(JSON.stringify(messages).includes('authorized customer can view the changed record'))read++
    }
  }
  let text=worker && assignment.subagent_type==='delivery:tester'?footer:'done'
  if(worker && assignment.subagent_type==='delivery:pr-assistant')text=assignment.order
  if(discovery && worker && !use && !condensing){
    text='details '.repeat(251)
    condensing='sent'
  }
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  const send=(type,body)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...body})+'\n\n')
  send('message_start',{message:{id:'msg_'+round,type:'message',model,role:'assistant',content:[],
    stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:1}}})
  send('content_block_start',{index:0,content_block:use?
    {type:'tool_use',id:'toolu_'+round,name:use,input:{}}:{type:'text',text:''}})
  send('content_block_delta',{index:0,delta:use?
    {type:'input_json_delta',partial_json:JSON.stringify(input)}:{type:'text_delta',text}})
  send('content_block_stop',{index:0})
  send('message_delta',{delta:{stop_reason:use?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:4}})
  send('message_stop',{})
  res.end()
})
try{
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
  const env={PATH:process.env.PATH,HOME:home,CLAUDE_CONFIG_DIR:join(home,'.claude'),ANTHROPIC_API_KEY:key,
    ANTHROPIC_BASE_URL:'http://127.0.0.1:'+server.address().port,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
    DISABLE_AUTOUPDATER:'1',HTTPS_PROXY:'http://127.0.0.1:1',HTTP_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1'}
  for(const kind of ['build-feature','fix-bug']){
    const cwd=mkdtempSync(join(home,'project-'))
    execFileSync('git',['init','-q','-b','topic'],{cwd,env})
    const ticket=kind==='build-feature'?'https://example.atlassian.net/browse/APP-12':
      'https://dev.azure.com/example/Project/_workitems/edit/7'
    const session=randomUUID()
    const run=(...args)=>JSON.parse(execFileSync(process.execPath,[join(plugin,'scripts/run.mjs'),...args],{cwd,env}))
    const {id,progress}=run('start',kind,session,'standard','default','none','--ticket='+ticket,'Example','Record visible')
    run('ticket',id,ticket,'InProgress')
    run('acceptance',id,ticket,'R1|check|The customer can view a changed record.')
    for(const name of ['one.cs','two.ts','other.md'])appendFileSync(join(cwd,name),'review-token')
    path=sourceFile(ticket,cwd)
    appendFileSync(join(cwd,'.git/info/exclude'),'\n*.txt\n')
    if(kind==='fix-bug')appendFileSync(path,'\n')
    run('source',id,ticket,path)
    async function invoke(){
      const call=promisify(execFile)('claude',['--session-id',session,'--plugin-dir',plugin,'--strict-mcp-config',
        '--setting-sources','','--no-session-persistence','--prompt-suggestions','false','--model','sonnet',
        '--tools','Agent,Read,Grep,Glob,Bash','--allowedTools','Agent,Read,Grep,Glob,Bash(grep *),Bash(head *)','--print','/'+kind+' '+ticket],{cwd,env,timeout:25000})
      call.child.stdin.end()
      await call
    }
    discovery=true
    expanded=0
    condensing=undefined
    corrected=reminded=false
    focusAfter=progress.budget.discovery.focusAfter
    round=workerSteps=0
    const bug=kind==='fix-bug'
    assignment={description:'Discovery',subagent_type:bug?'delivery:diagnostician':'delivery:analyst',model:'sonnet',effort:bug?'high':'medium',
      prompt:'Risk: standard\nRead this guide first using Read: "'+join(plugin,bug?'superpowers/debugging.md':'superpowers/design.md')+'"\nInspect the fixture: find the source.'}
    // An unquoted glob expands to the decoy even in shells without failglob.
    for(const ext of ['cs','ts'])appendFileSync(join(cwd,'--include=decoy.'+ext),'')
    await invoke()
    assert.equal(condensing,'corrected',kind+' did not request one concise replacement')
    assert.equal(expanded,2,kind+' nested native searches did not find both files')
    assert.ok(reminded,kind+' worker did not receive the discovery reminder')
    assert.ok(corrected,kind+' grep did not match the requested files')
    console.log('/'+kind+' requested concise evidence, delivered discovery reminder and corrected nested globs and a shell pipeline without retry')
    discovery=false
    const {candidate,checks}=run('verify',id,'none')
    assert.deepEqual(checks.sources.missing,[ticket])
    footer=checks.footer.replaceAll('=?','=PASS')
    matched=false
    round=workerSteps=read=0
    assignment={description:'Read ticket',subagent_type:'delivery:tester',model:'sonnet',effort:'high',
      prompt:'Risk: high\nRead this guide first using Read: "'+join(plugin,'superpowers/verification.md')+'"\nInspect the fixture: read the original ticket excerpt at '+path}
    await invoke()
    assert.ok(matched,'Native Grep must match both extensions and exclude other files')
    assert.equal(read,1,'The tester must receive a complete ticket excerpt.')
    const confirmed=run('report',id).checks
    assert.deepEqual(confirmed.sources.missing,[])
    assert.equal(confirmed.scope.status,'PASS')
    const done=run('finish',id,candidate.token,'reviewer,tester','PASS|portal|confirmed record visibility')
    assert.equal(done.phase,'complete')
    console.log('/'+kind+' verified native brace search and recorded one real tester Read for the exact ticket and current candidate')
    round=0
    prRoute=undefined
    assignment=done.prPreparation
    assert.equal(assignment?.subagent_type,'delivery:pr-assistant')
    assignment.prompt+='\nInspect the fixture: confirmed visibility. No live checks.'
    await invoke()
    assert.match(prRoute?.[0]??'',/haiku/)
    assert.equal(prRoute[1],'low')
    const recorded=run('report',id).agents.find(row=>row.role==='pr-assistant')
    assert.deepEqual([recorded?.model,recorded?.effort],prRoute)
    assert.equal(recorded.order,assignment.order)
    execFileSync('git',['-c','core.fsmonitor=false','add','--','one.cs','two.ts','other.md'],{cwd,env})
    execFileSync('git',['-c','core.fsmonitor=false','-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','fixture'],{cwd,env})
    const rendered=run('pr-text',id,'--agent')
    assert.equal(rendered.prepared,true)
    assert.ok(rendered.body.includes(rendered.head))
    console.log('/'+kind+' PR preparation actual CLI request and stop record',...prRoute)
  }
}finally{
  server.close()
  rmSync(home,{recursive:true,force:true})
}
