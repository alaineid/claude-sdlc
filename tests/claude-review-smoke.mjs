// Real Claude plugin expansion, Agent dispatch and read against an isolated
// fixture. The loopback model supplies the coordinator actions and verdict.
import assert from 'node:assert/strict'
import {execFile,execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {json} from 'node:stream/consumers'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

const plugin=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const home=mkdtempSync(join(tmpdir(),'delivery-pr-'))
const cwd=mkdtempSync(join(home,'repo-'))
const patch=join(cwd,'sample.diff')
const padding=Array.from({length:680},(_,i)=>' // unchanged context for line '+(i+1)+'\n')
const diff='--- a/orders.js\n+++ b/orders.js\n@@ -1,681 +1,681 @@\n'+padding.join('')+
  '-if (qty > 0) ship()\n+if (qty >= 0) ship()\n'
const issue='orders.js:681 permits shipping an order of quantity zero'
const key='sk-ant-local-only'
const base='a'.repeat(40), head='b'.repeat(40)
let scopePath,scopeRead,round=0,received,expanded,delegated,route,assignment,workerTools,kind,context,continued
const server=createServer(async(req,res)=>{
  if(req.url.split('?')[0]!=='/v1/messages'||req.headers['x-api-key']!==key)return res.writeHead(404).end()
  const {messages,model,output_config,tools}=await json(req)
  const body=JSON.stringify(messages)
  const worker=messages.some(m=>m.role==='user' && JSON.stringify(m.content).includes('Read the fixture patch'))
  let use,input,text
  if(!round++){
    expanded=body.includes('delivery:'+kind) && (kind==='review-pr'?
      body.includes('scripts/review-pr.mjs') && body.includes('pull/42') && !body.includes('scripts/run.mjs'):
      body.includes('workflow.md'))
    use='Agent'
    input=assignment
  }else if(worker){
    route=[model,output_config?.effort]
    workerTools=tools.map(t=>t.name)
    if(!delegated){
      delegated=body.includes(head) && body.includes(base)
      assert.ok(body.includes(JSON.stringify(assignment.prompt).slice(1,-1)),'Reviewer input drifted')
    }
    if(scopePath && !scopeRead){
      scopeRead=true
      use='Read'
      input={file_path:scopePath}
    }else if(!context){
      context=body.includes('only positive quantities') && body.includes('approved wording') && body.includes('R1')
      use='Read'
      input={file_path:patch}
    }else if(!continued){
      const next=body.match(/Delivery narrowed this Read to (\d+) lines\. After a full page continue at offset=(\d+)/)
      assert.ok(next && Number(next[2])===Number(next[1])+1, 'Reviewer must see the exact next patch offset')
      assert.ok(body.includes('unchanged context for line 1') && !body.includes('+if (qty >= 0) ship()'))
      continued=true
      use='Read'
      input={file_path:patch,offset:Number(next[2])}
    }else{
      const contextLines=Array.from(body.matchAll(/unchanged context for line (\d+)/g),m=>Number(m[1]))
      assert.deepEqual(contextLines,padding.map((_,i)=>i+1),'Every context line must appear once, in order')
      received=body.includes('+if (qty >= 0) ship()')
      text=received?issue+(kind==='review-pr'?'':'\nOps-gap: README.md|Specify the checkout step'):'Insufficient evidence'
    }
  }else text=body.includes(issue)?issue:'Review missing'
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
  writeFileSync(patch,diff)
  for(kind of ['review-pr','build-feature','fix-bug']){
    round=0
    scopePath=undefined
    scopeRead=received=expanded=delegated=context=continued=false
    const sid=randomUUID()
    const standalone=kind==='review-pr'
    const snapshot=join(home,'review.json')
    writeFileSync(snapshot,JSON.stringify({url:'https://github.com/example/orders/pull/42',base:'main',head,target:base,body:'Original PR text'}))
    const extra=standalone?['--pr-facts='+snapshot,'--criterion=only positive quantities','--agreement=approved wording']:[]
    const plan=JSON.parse(execFileSync(process.execPath,[join(plugin,'scripts/review-pr.mjs'),base,head,standalone?'high':'standard','none','--evidence='+patch,...extra],{cwd,env}))
    assignment=plan.reviewers[0]
    if(standalone){
      assert.match(assignment.prompt,/Verify PR test claims/)
      delete assignment.effort // Exercise automatic xhigh for an otherwise valid reviewer.
    }
    let checkpoint
    if(!standalone){
      const run=(...args)=>JSON.parse(execFileSync(process.execPath,[join(plugin,'scripts/run.mjs'),...args],{cwd,env}))
      const {id}=run('start',kind,sid,'standard','local','none','order','only positive quantities','A bounded scope '.repeat(25),'Affected scenario '.repeat(25))
      run('agreement',id,'R1','approved wording')
      run('implement',id,'inspect fixture')
      run('verify',id,'none')
      checkpoint=()=>run('handoff',id)
      assignment=run('dispatch',id,'reviewer','standard','Review '+base+' '+head,'--evidence='+patch)
      scopePath=JSON.parse(assignment.prompt.match(/Read scope: (".*")/)[1])
      assert.ok(!assignment.prompt.includes('only positive quantities'))
    }
    assert.ok(assignment.prompt.includes(patch))
    assignment.prompt+='\nRead the fixture patch referenced above.'
    const call=promisify(execFile)('claude',['--session-id',sid,'--plugin-dir',plugin,'--strict-mcp-config',
      '--setting-sources','','--no-session-persistence','--prompt-suggestions','false','--model','sonnet',
      '--tools','Agent,Read,Grep,Glob,Bash,Write,Edit','--allowedTools','Agent,Read','--print',
      standalone?'/review-pr https://github.com/example/orders/pull/42':'/'+kind+' --local order'],{cwd,env,timeout:25000})
    call.child.stdin.end()
    const {stdout}=await call
    assert.ok(expanded,'Missing '+kind+' expansion')
    const timing=JSON.parse(execFileSync(process.execPath,[join(plugin,'scripts/timing.mjs'),sid],{cwd,env}))
    assert.equal(timing.command,kind)
    assert.equal(timing.status,'stopped')
    assert.ok(timing.invocationToStopSeconds>0)
    if(checkpoint)assert.equal(checkpoint().operational[0]?.path,'README.md','Missing operational finding from '+kind)
    assert.ok(context,'Missing '+kind+' numbered review context')
    assert.ok(delegated && continued && received,'The reviewer must inspect the patch for both verified commits')
    assert.ok(!workerTools.some(name=>['Write','Edit','Bash','Agent'].includes(name)))
    assert.match(route[0],/opus/i)
    assert.equal(route[1],standalone?'xhigh':'high')
    assert.ok(stdout.includes(issue),'Missing reviewer finding')
    assert.deepEqual(readdirSync(cwd),['sample.diff'])
    assert.equal(readFileSync(patch,'utf8'),diff)
    console.log('/'+kind+' passed numbered scope and two consecutive patch pages to the read-only reviewer and left the checkout untouched',...route)
  }
}finally{
  server.close()
  rmSync(home,{recursive:true,force:true})
}
