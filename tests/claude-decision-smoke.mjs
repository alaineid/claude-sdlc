// Run explicitly with node tests/claude-decision-smoke.mjs. The real CLI asks a
// workflow decision and this script answers over the same control protocol as the
// Desktop app. It checks the event and transcript that Claude itself writes.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {execFileSync,spawn} from 'node:child_process'
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {json} from 'node:stream/consumers'
import {fileURLToPath} from 'node:url'

const plugin=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const key='sk-ant-local-only'
const requests=new Map()

const server=createServer(async(req,res)=>{
  if(req.url.split('?')[0]!=='/v1/messages' || req.headers['x-api-key']!==key)return res.writeHead(404).end()
  const {messages,model,tools}=await json(req)
  const text=JSON.stringify(messages)
  const state=[...requests.values()].find(s=>text.includes(s.word))
  const results=messages.flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(b=>b.type==='tool_result')
  let use
  if(state && tools?.some(t=>t.name==='AskUserQuestion')){
    // Claude adds the hook's text beside the result, so look through the whole request.
    const command=/require success\.\n(node [^\n]*decision\.mjs' 'confirm' '[a-f0-9]{10}' '[\w-]+')/.exec(
      messages.flatMap(m=>typeof m.content==='string'?[m.content]:m.content.flatMap(b=>[b.text,b.content].flat().map(x=>x?.text??x)))
        .filter(x=>typeof x==='string').join('\n'))?.[1]
    if(!results.length)use={name:'AskUserQuestion',input:state.decision}
    else if(command && results.length===1){
      state.confirmed=true
      use={name:'Bash',input:{command,description:'Confirm the recorded choice'}}
    }
  }
  const block=use?{type:'tool_use',id:'toolu_'+randomUUID().replaceAll('-','').slice(0,20),name:use.name,input:{}}:{type:'text',text:''}
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  const emit=(type,data)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n')
  emit('message_start',{message:{type:'message',id:'msg_'+randomUUID(),role:'assistant',model,content:[],stop_reason:null,
    stop_sequence:null,usage:{input_tokens:1,output_tokens:1}}})
  emit('content_block_start',{index:0,content_block:block})
  emit('content_block_delta',{index:0,delta:use?{type:'input_json_delta',partial_json:JSON.stringify(use.input)}:{type:'text_delta',text:'ok'}})
  emit('content_block_stop',{index:0})
  emit('message_delta',{delta:{stop_reason:use?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:4}})
  emit('message_stop')
  res.end()
})
await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))

async function scenario(name,label,extra){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'delivery-decision-')))
  try{
    const sid=randomUUID(),cwd=join(home,'project'),log=join(home,'events.jsonl')
    mkdirSync(cwd)
    const env={PATH:process.env.PATH,HOME:home,TMPDIR:home,GIT_CONFIG_NOSYSTEM:'1'}
    execFileSync('git',['init','-qb','task'],{cwd,env})
    execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','base','--allow-empty'],{cwd,env})
    const run=(...args)=>JSON.parse(execFileSync(process.execPath,[plugin+'scripts/run.mjs',...args],{cwd,env,encoding:'utf8'}))
    const {id}=run('start','build-feature',sid,'standard','local','none','Add guard','Guard rejects edits')
    run('add',id,'Live monitoring')
    const {decision}=run('defer',id,'R2','Await deployment')
    const state={word:'scenario-'+name,decision}
    requests.set(name,state)
    // A second hook records the raw event. It returns nothing.
    writeFileSync(join(home,'log.mjs'),"import {appendFileSync,readFileSync} from 'node:fs'\nappendFileSync(process.argv[2],readFileSync(0,'utf8').trim()+'\\n')\n")
    const record=[{matcher:'^AskUserQuestion$',hooks:[{type:'command',command:'node "'+join(home,'log.mjs')+'" "'+log+'"'}]}]
    const child=spawn('claude',['--print','--input-format','stream-json','--output-format','stream-json','--verbose',
      '--permission-prompt-tool','stdio','--session-id',sid,'--plugin-dir',plugin,'--strict-mcp-config','--setting-sources','',
      '--settings',JSON.stringify({hooks:{PreToolUse:record,PostToolUse:record}}),'--model','sonnet',
      '--tools','AskUserQuestion,Bash','--allowedTools','Bash(node *)'],{cwd,timeout:40000,env:{...env,CLAUDE_CONFIG_DIR:join(home,'.claude'),
      ANTHROPIC_API_KEY:key,ANTHROPIC_BASE_URL:'http://127.0.0.1:'+server.address().port,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
      DISABLE_AUTOUPDATER:'1',HTTPS_PROXY:'http://127.0.0.1:1',HTTP_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1'}})
    let errors=''
    child.stderr.on('data',s=>errors+=s)
    const closed=new Promise(resolve=>child.once('close',resolve))
    const send=data=>child.stdin.write(JSON.stringify(data)+'\n')
    send({type:'user',session_id:sid,parent_tool_use_id:null,message:{role:'user',content:state.word}})
    let asked=0
    for await(const line of createInterface({input:child.stdout})){
      const row=JSON.parse(line)
      if(row.type==='control_request' && row.request.subtype==='can_use_tool'){
        const {tool_name,input,tool_use_id}=row.request
        assert.equal(tool_name,'AskUserQuestion')
        asked++
        send({type:'control_response',response:{subtype:'success',request_id:row.request_id,response:{behavior:'allow',toolUseID:tool_use_id,
          decisionClassification:'user_temporary',updatedInput:{...input,answers:{[input.questions[0].question]:label},...extra}}}})
      }
      if(row.type==='result')child.stdin.end()
    }
    assert.equal(await closed,0,errors)
    assert.equal(asked,1)
    const events=readFileSync(log,'utf8').trim().split('\n').map(s=>JSON.parse(s))
    const post=events.find(e=>e.hook_event_name==='PostToolUse')
    const dir=join(home,'.claude/projects'),file=join(dir,readdirSync(dir)[0],sid+'.jsonl')
    const answered=readFileSync(file,'utf8').trim().split('\n').map(s=>JSON.parse(s)).find(r=>r.toolUseResult?.answers)
    const shape=value=>Object.keys(value).sort().join(',')
    return {name,input:shape(post.tool_input),response:shape(post.tool_response),transcript:shape(answered.toolUseResult),
      permission:answered.permissionDecision,confirmed:!!state.confirmed,status:run('report',id).run.deferrals.R2.status}
  }finally{rmSync(home,{recursive:true,force:true})}
}

try{
  const results=await Promise.all([
    scenario('allow','Allow'),
    scenario('empty','Allow',{annotations:{}}),
    scenario('decline','Decline'),
    scenario('notes','Allow',{annotations:{note:{notes:'Only this week'}}})])
  if(process.argv.includes('--show'))console.log(JSON.stringify(results,null,1))
  const by=Object.fromEntries(results.map(r=>[r.name,r]))
  // The Desktop app sends no annotations, and Claude adds none.
  assert.deepEqual([by.allow.input,by.allow.response,by.allow.transcript],Array(3).fill('answers,questions'))
  for(const name of ['allow','empty'])assert.equal(by[name].status,'approved',name)
  for(const name of ['decline','notes']){
    assert.equal(by[name].status,'pending',name)
    assert.equal(by[name].confirmed,false,name)
  }
  console.log('Decision smoke test passed')
}finally{server.close()}
