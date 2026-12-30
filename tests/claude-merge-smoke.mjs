// Actual Claude CLI and PostToolUse dispatch. Only local fake model/provider responses.
import {sourceFile,sourceRead} from './source-fixture.mjs'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {execFile,execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {json} from 'node:stream/consumers'
import {promisify} from 'node:util'
import {setTimeout as wait} from 'node:timers/promises'

const plugin=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const root=mkdtempSync(join(tmpdir(),'delivery-merge-'))
const key='sk-ant-local-only'
let command,readStatus,round=0
const server=createServer(async(req,res)=>{
  if(req.url.split('?')[0]!=='/v1/messages' || req.headers['x-api-key']!==key){res.writeHead(404).end();return}
  const {model}=await json(req)
  const start=++round===1
  if(!start)for(let i=0;i<30 && ['watching','awaiting-hook'].includes(readStatus());i++)await wait(100)
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  const send=(type,body)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...body})+'\n\n')
  send('message_start',{message:{id:'msg_'+round,type:'message',model,role:'assistant',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:1}}})
  send('content_block_start',{index:0,content_block:start?{type:'tool_use',id:'toolu_1',name:'Bash',input:{}}:{type:'text',text:''}})
  send('content_block_delta',{index:0,delta:start?{type:'input_json_delta',partial_json:JSON.stringify({command,description:'Bind the fixture PR'})}:{type:'text_delta',text:'done'}})
  send('content_block_stop',{index:0})
  send('message_delta',{delta:{stop_reason:start?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:4}})
  send('message_stop',{})
  res.end()
})
try{
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
  for(const kind of ['build-feature','fix-bug']){
    round=0
    const cwd=mkdtempSync(join(root,kind))
    const sid=randomUUID()
    const env={PATH:cwd+':'+process.env.PATH,HOME:root,CLAUDE_CONFIG_DIR:join(root,'.claude'),ANTHROPIC_API_KEY:key,
      ANTHROPIC_BASE_URL:'http://127.0.0.1:'+server.address().port,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
      DISABLE_AUTOUPDATER:'1',HTTPS_PROXY:'http://127.0.0.1:1',HTTP_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1'}
    const opts={cwd,env,encoding:'utf8'}
    const git=(...args)=>execFileSync('git',args,opts).trim()
    git('init','-qb','topic')
    git('-c','user.name=Test','-c','user.email=test@example.invalid','-c','core.hooksPath=/dev/null','commit','--allow-empty','-qm','base')
    git('remote','add','origin','git@ssh.dev.azure.com-work:v3/example/Board%20One/repo')
    const head=git('rev-parse','HEAD')
    const pr='https://dev.azure.com/example/Board%20One/_git/repo/pullrequest/40'
    const ticket='https://dev.azure.com/example/Board%20One/_workitems/edit/7'
    const data={pullRequestId:40,repository:{name:'repo',project:{name:'Board One'}},status:'completed',targetRefName:'refs/heads/main',
      lastMergeSourceCommit:{commitId:head},lastMergeCommit:{commitId:'f'.repeat(40)},closedDate:new Date().toISOString()}
    writeFileSync(join(cwd,'az'),'#!/bin/sh\n[ "$1 $2 $3" = "repos pr show" ] || exit 1\nprintf "%s\\n" \''+JSON.stringify(data)+'\'\n',{mode:0o700})
    const script=join(plugin,'scripts/run.mjs')
    const run=(...args)=>JSON.parse(execFileSync(process.execPath,[script,...args],opts))
    const {id}=run('start',kind,sid,'simple','pr','none','--ticket='+ticket,'sample','outcome')
    run('ticket',id,ticket,'InProgress')
    run('acceptance',id,ticket,'R1|check|record changed')
    const source=sourceFile(ticket,root)
    run('source',id,ticket,source)
    const {candidate,checks}=run('verify',id,'none')
    execFileSync(process.execPath,[join(plugin,'hooks/tester-source.mjs')],{...opts,input:JSON.stringify({
      cwd,session_id:sid,agent_type:'delivery:tester',agent_id:'tester',...sourceRead(ticket,source)})})
    const input=JSON.stringify({cwd,session_id:sid,hook_event_name:'SubagentStop',agent_type:'delivery:tester',
      agent_id:'tester',last_assistant_message:'DELIVERY '+checks.checkId+' R1=PASS SCOPE=PASS'})
    execFileSync(process.execPath,[join(plugin,'hooks/usage.mjs')],{...opts,input})
    run('finish',id,candidate.token,'reviewer,tester','PASS|fixture|observation')
    command='node "'+script+'" link '+id+" '"+pr+"' main "+head
    readStatus=()=>run('handoff',id).watch.status
    const call=promisify(execFile)('claude',['--session-id',sid,'--plugin-dir',plugin,'--strict-mcp-config','--setting-sources','',
      '--no-session-persistence','--prompt-suggestions','false','--model','sonnet','--tools','Bash','--allowedTools','Bash(node *)',
      '--print','Link the fixture PR'],{...opts,timeout:25000})
    call.child.stdin.end()
    await call
    const result=run('report',id)
    assert.equal(result.run.pr?.url,pr)
    assert.equal(result.watch.status,'merged')
    assert.equal(result.run.release,undefined)
    assert.equal(result.run.mergedAt,undefined)
    console.log(kind+' PostToolUse observed the mock Azure merge and left ticket release pending')
  }
}finally{
  server.close()
  rmSync(root,{recursive:true,force:true})
}
