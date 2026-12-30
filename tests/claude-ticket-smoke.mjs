// Claude CLI with a loopback model and simulated Azure MCP work item.
import assert from 'node:assert/strict'
import {execFile,execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdtemp,rm,readFile,readdir} from 'node:fs/promises'
import {createServer} from 'node:http'
import {createInterface} from 'node:readline'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {json} from 'node:stream/consumers'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

const bare=process.argv[3]==='bare'
const title='Fix the workbook comparison'
const expected='AB#17: '+title
const rename='mcp__ccd_session_mgmt__set_session_title'
const input={action:'get',id:17,project:'Project'}
const tool='mcp__azure-devops__wit_work_item'
const ticket='https://dev.azure.com/example/Project/_workitems/edit/17'
const condition='The engine matches the workbook, recorded on this story.'
const item={id:17,url:'https://dev.azure.com/example/Project/_apis/wit/workItems/17',
  fields:{'System.Title':title,'System.TeamProject':'Project','Microsoft.VSTS.Common.AcceptanceCriteria':condition}}
if(process.argv[2]==='fixture'){
  const desktop=process.argv[3]==='desktop'
  const rl=createInterface({input:process.stdin})
  for await(const line of rl){
    const {id,method,params}=JSON.parse(line)
    if(id===undefined)continue
    let result={}
    if(method==='initialize')result={protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'azure-devops',version:'1.0.0'}}
    if(method==='tools/list')result={tools:[{name:'wit_work_item',description:'Read the sample ticket',
      inputSchema:{type:'object',properties:{action:{type:'string'},id:{type:'integer'},project:{type:'string'}},required:['id','action','project']},annotations:{readOnlyHint:true}}]}
    if(desktop && method==='tools/list')result={tools:[{name:'set_session_title',description:'Name only this test session.',
      inputSchema:{type:'object',properties:{title:{type:'string'}},required:['title'],additionalProperties:false}}]}
    if(desktop && method==='tools/call'){
      assert.equal(params.name,'set_session_title')
      assert.deepEqual(params.arguments,{title:expected})
      result={content:[{type:'text',text:'Test title accepted'}]}
    }else if(method==='tools/call'){
      assert.equal(params.name,'wit_work_item')
      assert.deepEqual(params.arguments,input)
      result={content:[{type:'text',text:JSON.stringify(item)}]}
    }
    console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
  }
  process.exit(0)
}
const plugin=fileURLToPath(new URL('../plugins/delivery',import.meta.url))
const key='sk-ant-local-only'
const home=await mkdtemp(join(tmpdir(),'delivery-ticket-'))
const session=randomUUID()
const kind=process.argv[2]||'build-feature'
const calls=[]
const server=createServer(async(req,res)=>{
  if(req.url.split('?')[0]!=='/v1/messages' || req.headers['x-api-key']!==key){
    res.writeHead(404).end()
    return
  }
  const {messages,model}=await json(req)
  const first=!calls.length
  calls.push(messages.flatMap(m=>['user','system'].includes(m.role) ? m.content : []))
  let action=first?{id:'toolu_get',name:tool,input}:undefined
  // Model and Desktop are loopback fixtures. Exercise the actual start result
  // and native MCP dispatch without touching any existing sessions.
  if(bare && calls.length===2){
    const expanded=calls[0].find(b=>b.text?.includes(join(plugin,'workflow.md')))?.text
    assert.ok(expanded.includes(rename) && expanded.includes('sessionTitle'))
    assert.ok(JSON.stringify(calls[1]).includes(title))
    const start=JSON.parse(execFileSync(process.execPath,[join(plugin,'scripts/run.mjs'),'start',kind,session,
      'standard','default','none','--ticket='+ticket,item.fields['System.Title'],'worksheet matches'],{
      cwd:home,env:{HOME:home,PATH:process.env.PATH},encoding:'utf8'}))
    action={id:'toolu_title',name:rename,input:{title:start.sessionTitle}}
  }
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  const send=(type,body)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...body})+'\n\n')
  send('message_start',{message:{id:'msg_'+calls.length,type:'message',model,role:'assistant',content:[],
    stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:1}}})
  send('content_block_start',{index:0,content_block:action ?
    {type:'tool_use',id:action.id,name:action.name,input:{}} : {type:'text',text:''}})
  send('content_block_delta',{index:0,delta:action ?
    {type:'input_json_delta',partial_json:JSON.stringify(action.input)} : {type:'text_delta',text:'done'}})
  send('content_block_stop',{index:0})
  send('message_delta',{delta:{stop_reason:action?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:4}})
  send('message_stop',{})
  res.end()
})
try{
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
  const env={PATH:process.env.PATH,HOME:home,CLAUDE_CONFIG_DIR:join(home,'.claude'),ANTHROPIC_API_KEY:key,
    ANTHROPIC_BASE_URL:'http://127.0.0.1:'+server.address().port,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',ENABLE_TOOL_SEARCH:'false',
    DISABLE_AUTOUPDATER:'1',HTTPS_PROXY:'http://127.0.0.1:1',HTTP_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1'}
  const config={mcpServers:{'azure-devops':{type:'stdio',command:process.execPath,args:[fileURLToPath(import.meta.url),'fixture']}}}
  if(bare)config.mcpServers.ccd_session_mgmt={type:'stdio',command:process.execPath,args:[fileURLToPath(import.meta.url),'fixture','desktop']}
  const call=promisify(execFile)('claude',['--session-id',session,'--plugin-dir',plugin,'--strict-mcp-config',
    '--mcp-config',JSON.stringify(config),'--setting-sources','','--prompt-suggestions','false',
    '--model','sonnet','--tools','Skill','--allowedTools',bare?tool+','+rename:tool,'--print','/'+kind+' '+(bare?'AB#17':ticket+' '+title)],{cwd:home,env,timeout:20000})
  call.child.stdin.end()
  await call
  assert.ok(calls[0]?.some(b=>b.text?.includes(join(plugin,'workflow.md')) && b.text.includes(bare?'AB#17':ticket)),'Missing slash expansion')
  const result=calls[1]?.find(b=>b.type==='tool_result' && b.tool_use_id==='toolu_get')
  assert.ok(result && !result.is_error && JSON.stringify(result).includes(condition),JSON.stringify(result)?.slice(0,600))
  console.log(kind,'expanded and mock work item read successfully')
  const extra=calls[1].slice(calls[1].indexOf(result)+1).find(x=>x.text?.includes('PostToolUse:'+tool+' hook additional context:'))
  assert.match(extra?.text??'',/Delivery detected a required evidence location.*\(ticket\)/i)
  const dir=join(home,'.claude','delivery-v1','intake')
  const flags=(await readdir(dir)).filter(n=>n.startsWith('target-'))
  assert.equal(flags.length,1)
  assert.equal(await readFile(join(dir,flags[0]),'utf8'),'ticket')
  console.log('Captured the original ticket destination without storing ticket content.')
  const projects=join(home,'.claude','projects')
  const entries=[]
  for(const folder of await readdir(projects)){
    const dir=join(projects,folder)
    if(!(await readdir(dir)).includes(session+'.jsonl'))continue
    const transcript=await readFile(join(dir,session+'.jsonl'),'utf8')
    for(const line of transcript.trim().split('\n')){
      const row=JSON.parse(line)
      if(row.sessionId===session && row.type==='custom-title')entries.push(row.customTitle)
    }
  }
  assert.equal(entries.at(-1),bare?'AB#17':expected)
  console.log(kind,'persisted the initial session title',entries.at(-1))
  if(bare){
    const result=calls[2]?.find(b=>b.type==='tool_result' && b.tool_use_id==='toolu_title')
    assert.ok(result && !result.is_error && JSON.stringify(result).includes('Test title accepted'))
    console.log(kind,'mock Desktop received the verified title',expected)
  }
}finally{
  server.close()
  await rm(home,{recursive:true,force:true})
}
