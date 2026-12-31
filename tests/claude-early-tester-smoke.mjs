// Run explicitly with node tests/claude-early-tester-smoke.mjs. The real CLI
// starts a tester, records the approval while it works and sends the prepared
// message. A loopback model replays the tool calls. It checks that Claude
// delivers the message mid-work, that waiting for its own background command is
// not taken for a handback, and that one verdict carries both results.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {execFile,execFileSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {json} from 'node:stream/consumers'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

const plugin=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const key='sk-ant-local-only',gate='node --test checks/guard.test.mjs'
const quote=text=>"'"+text.replaceAll("'","'\\''")+"'"
const results={main:[],tester:[]}
let tester,approve,footer,message

const server=createServer(async(req,res)=>{
  if(req.url.split('?')[0]!=='/v1/messages' || req.headers['x-api-key']!==key)return res.writeHead(404).end()
  const {messages,model,tools}=await json(req)
  const parts=content=>typeof content==='string'?[{type:'text',text:content}]:content
  const all=messages.flatMap(m=>parts(m.content)),done=all.filter(b=>b.type==='tool_result')
  const text=b=>typeof b.content==='string'?b.content:(b.content??[]).map(x=>x.text??'').join('')
  const early=messages.filter(m=>m.role==='user').flatMap(m=>parts(m.content)).some(b=>/^Risk: /.test(b.text??''))
  let use,reply='ok'
  if(early){
    results.tester=done.map(b=>({error:!!b.is_error,text:text(b)}))
    message=all.map(b=>b.text??'').find(s=>s.includes('Reviewers approved while you were working'))??message
    // It has nothing to do until Claude reports the end of G1.
    const waiting=done.length===2 && !all.some(b=>b.text?.includes('<task-notification>'))
    if(waiting)reply='Waiting for G1.'
    else use=[{name:'Bash',input:{command:'node checks/focused.mjs one',description:'First focused check'}},
      {name:'Bash',input:{command:gate,description:'Run G1',run_in_background:true}},
      {name:'Bash',input:{command:'node checks/focused.mjs two',description:'Second focused check'}}][done.length]
    footer=/DELIVERY [0-9a-f]{12}(?: \w+=\?)+/.exec(message??'')?.[0]
    if(!use && !waiting && footer)reply='Both focused checks and G1 passed.\n'+footer.replaceAll('=?','=PASS')
  }else if(tools?.some(t=>t.name==='Agent')){
    results.main=done.map(b=>({error:!!b.is_error,text:text(b)}))
    if(!done.length)use={name:'Agent',input:{...tester,run_in_background:true}}
    else if(done.length<approve.length+1)use={name:'Bash',input:{command:approve[done.length-1],description:'Record the approval'}}
    else if(done.length===approve.length+1){
      const {launch}=JSON.parse(text(done.at(-1)))
      use={name:'SendMessage',input:{...launch,summary:'Run the approved checks'}}
    }
  }
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  const emit=(type,data)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n')
  emit('message_start',{message:{type:'message',id:'msg_'+randomUUID(),role:'assistant',model,content:[],stop_reason:null,
    stop_sequence:null,usage:{input_tokens:1,output_tokens:1}}})
  emit('content_block_start',{index:0,content_block:use?
    {type:'tool_use',id:'toolu_'+randomUUID().replaceAll('-','').slice(0,20),name:use.name,input:{}}:{type:'text',text:''}})
  emit('content_block_delta',{index:0,delta:use?{type:'input_json_delta',partial_json:JSON.stringify(use.input)}:{type:'text_delta',text:reply}})
  emit('content_block_stop',{index:0})
  emit('message_delta',{delta:{stop_reason:use?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:4}})
  emit('message_stop')
  res.end()
})
await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))

const home=realpathSync(mkdtempSync(join(tmpdir(),'delivery-early-')))
const sid=randomUUID(),cwd=join(home,'project')
try{
  mkdirSync(join(cwd,'checks'),{recursive:true})
  const env={PATH:process.env.PATH,HOME:home,TMPDIR:home,GIT_CONFIG_NOSYSTEM:'1',SHELL:'/bin/bash'}
  const git=(...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.invalid',...args],{cwd,env,encoding:'utf8'})
  const run=(...args)=>JSON.parse(execFileSync(process.execPath,[plugin+'scripts/run.mjs',...args],{cwd,env,encoding:'utf8'}))
  git('init','-qb','task')
  // Long enough for the approval and the message to arrive during the check.
  writeFileSync(join(cwd,'checks/focused.mjs'),"await new Promise(done=>setTimeout(done,process.argv[2]==='one'?6000:0))\nconsole.log('focused '+process.argv[2])\n")
  writeFileSync(join(cwd,'checks/guard.test.mjs'),"import test from 'node:test'\ntest('guard',()=>new Promise(done=>setTimeout(done,3000)))\n")
  git('add','.')
  git('commit','-qm','base')
  const {id}=run('start','build-feature',sid,'simple','local','none','Guard edits','Edits are guarded')
  run('implement',id,'Guard edits',gate)
  writeFileSync(join(cwd,'guard.ts'),'guarded\n')
  const {candidate}=run('verify',id,'none')
  tester=run('dispatch',id,'reviewers','low','Check the guard','--with-tester','--gate='+gate).tester
  const step=(...args)=>['node',quote(plugin+'scripts/run.mjs'),...args.map(quote)].join(' ')
  approve=[step('final',id,candidate.token,'reviewer',gate,'--next=low')]
  await promisify(execFile)('claude',['--print','Test the guard.','--output-format','json','--session-id',sid,'--plugin-dir',plugin,
    '--strict-mcp-config','--setting-sources','','--model','sonnet','--tools','Agent,Bash,Read,SendMessage',
    '--allowedTools','Agent','Bash','Read','SendMessage'],{cwd,timeout:55000,maxBuffer:2**24,env:{...env,
    CLAUDE_CONFIG_DIR:join(home,'.claude'),ANTHROPIC_API_KEY:key,ANTHROPIC_BASE_URL:'http://127.0.0.1:'+server.address().port,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1',HTTPS_PROXY:'http://127.0.0.1:1',HTTP_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1'}})
  if(process.argv.includes('--show'))console.log(JSON.stringify({results,message},null,1))
  for(const [who,rows] of Object.entries(results))assert.ok(rows.length && rows.every(row=>!row.error),who+' '+JSON.stringify(rows))
  assert.ok(JSON.parse(results.main[1].text).launch.to)
  assert.deepEqual([results.tester.length,results.tester[0].text.trim(),results.tester[2].text.trim()],[3,'focused one','focused two'])
  assert.ok(message,'The prepared message did not reach the working tester')
  // One handback in the final round, signed for the current check. Claude also
  // reports the pause as a stop, and that row does not count as a handback.
  const common=git('rev-parse','--path-format=absolute','--git-common-dir').trim()
  const usage=readdirSync(common,{recursive:true}).find(name=>name.endsWith(id+'.usage'))
  const rows=readFileSync(join(common,usage),'utf8').trim().split('\n').map(line=>JSON.parse(line)).filter(row=>row.role==='tester')
  if(process.argv.includes('--show'))console.log(JSON.stringify(rows))
  const {verification}=run('report',id).run
  assert.deepEqual(verification.focusing,[rows.at(-1).agent])
  assert.deepEqual(rows.map(row=>[!!row.verdict,row.batch===verification.batch]),[...rows.slice(1).map(()=>[false,false]),[true,true]])
  assert.equal(run('finish',id,candidate.token,'reviewer,tester','PASS|guard.ts|G1 guard').phase,'complete')
  console.log('Early tester smoke test passed')
}finally{
  server.close()
  rmSync(home,{recursive:true,force:true})
}
