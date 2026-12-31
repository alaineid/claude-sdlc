// Run explicitly with node tests/claude-repairs-smoke.mjs. The real CLI launches
// two repair developers in one turn. A loopback model replays their tool calls.
// It checks the events, agent transcripts and Bash environment Claude provides.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {execFile,execFileSync} from 'node:child_process'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {json} from 'node:stream/consumers'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

const plugin=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const key='sk-ant-local-only',search='grep -rn initial src --include=*.ts'
const zsh=existsSync('/bin/zsh')
let developers=[],results={},launched=false,shellReady=false

const server=createServer(async(req,res)=>{
  if(req.url.split('?')[0]!=='/v1/messages' || req.headers['x-api-key']!==key)return res.writeHead(404).end()
  const {messages,model,tools}=await json(req)
  const parts=content=>typeof content==='string'?[{type:'text',text:content}]:content
  const opening=messages.filter(m=>m.role==='user').flatMap(m=>parts(m.content)).find(b=>/^Risk: /.test(b.text??''))?.text
  const done=messages.flatMap(m=>parts(m.content)).filter(b=>b.type==='tool_result')
  const uses=[]
  if(opening){
    const [,id,path]=/^Repair: (F\S+) \| ([^|]+?) \|/m.exec(opening)
    results[id]=done.map(b=>({error:!!b.is_error,text:JSON.stringify(b.content)}))
    const step=[
      {name:'Read',input:{file_path:join(cwd,path)}},
      {name:'Bash',input:{command:search,description:'Find the remaining matches'}},
      {name:'Edit',input:{file_path:join(cwd,path),old_string:'initial',new_string:'corrected '+id}}
    ][done.length]
    if(step)uses.push(step)
  }else if(tools?.some(t=>t.name==='Agent')){
    if(!shellReady){shellReady=true;uses.push({name:'Bash',input:{command:'pwd',description:'Show the folder'}})}
    else if(!launched && done.length){
      launched=true
      uses.push(...developers.map(input=>({name:'Agent',input:{...input}})))
    }
  }
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  const emit=(type,data)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n')
  emit('message_start',{message:{type:'message',id:'msg_'+randomUUID(),role:'assistant',model,content:[],stop_reason:null,
    stop_sequence:null,usage:{input_tokens:1,output_tokens:1}}})
  const blocks=uses.length?uses:[{text:'ok'}]
  blocks.forEach((use,index)=>{
    emit('content_block_start',{index,content_block:use.name?
      {type:'tool_use',id:'toolu_'+randomUUID().replaceAll('-','').slice(0,20),name:use.name,input:{}}:{type:'text',text:''}})
    emit('content_block_delta',{index,delta:use.name?{type:'input_json_delta',partial_json:JSON.stringify(use.input)}:{type:'text_delta',text:'ok'}})
    emit('content_block_stop',{index})
  })
  emit('message_delta',{delta:{stop_reason:uses.length?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:4}})
  emit('message_stop')
  res.end()
})
await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))

const home=realpathSync(mkdtempSync(join(tmpdir(),'delivery-repairs-')))
const sid=randomUUID(),cwd=join(home,'project'),log=join(home,'events.jsonl')
try{
  mkdirSync(join(cwd,'src'),{recursive:true})
  const env={PATH:process.env.PATH,HOME:home,TMPDIR:home,GIT_CONFIG_NOSYSTEM:'1',SHELL:zsh?'/bin/zsh':'/bin/bash'}
  const git=(...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.invalid',...args],{cwd,env,encoding:'utf8'})
  const run=(...args)=>JSON.parse(execFileSync(process.execPath,[plugin+'scripts/run.mjs',...args],{cwd,env,encoding:'utf8'}))
  git('init','-qb','task')
  git('commit','-qm','base','--allow-empty')
  const {id}=run('start','build-feature',sid,'simple','local','none','Guard edits','Edits are guarded')
  run('implement',id,'Guard edits','node --test')
  for(const file of ['src/a.ts','src/b.ts'])writeFileSync(join(cwd,file),'initial\n')
  const {candidate}=run('verify',id,'none')
  const revision=run('revise',id,candidate.token,'blocker','Two findings',
    'src/a.ts|save|correct save|check save','src/b.ts|load|correct load|check load','--next=low','--task=Correct the assigned file')
  developers=revision.launch.developers
  assert.equal(developers.length,2,JSON.stringify(revision.launch))
  writeFileSync(join(home,'log.mjs'),"import {appendFileSync,readFileSync} from 'node:fs'\nappendFileSync(process.argv[2],readFileSync(0,'utf8').trim()+'\\n')\n")
  const record=[{hooks:[{type:'command',command:'node "'+join(home,'log.mjs')+'" "'+log+'"'}]}]
  await promisify(execFile)('claude',['--print','Run both repairs.','--output-format','json','--session-id',sid,'--plugin-dir',plugin,
    '--strict-mcp-config','--setting-sources','','--settings',JSON.stringify({hooks:{PreToolUse:record}}),'--model','sonnet',
    '--tools','Agent,Bash,Read,Edit','--allowedTools','Agent','Bash','Read','Edit'],{cwd,timeout:55000,maxBuffer:2**24,env:{...env,
    CLAUDE_CONFIG_DIR:join(home,'.claude'),ANTHROPIC_API_KEY:key,ANTHROPIC_BASE_URL:'http://127.0.0.1:'+server.address().port,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1',HTTPS_PROXY:'http://127.0.0.1:1',HTTP_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1'}})
  if(process.argv.includes('--show'))console.log(JSON.stringify(results,null,1))
  const events=readFileSync(log,'utf8').trim().split('\n').map(s=>JSON.parse(s))
  const agents=new Set(events.filter(e=>e.agent_type==='delivery:developer').map(e=>e.agent_id))
  assert.equal(agents.size,2)
  for(const event of events)assert.ok(event.transcript_path?.endsWith('.jsonl'),event.tool_name)
  // Each developer was matched to its own repair from Claude's own transcript.
  const common=git('rev-parse','--path-format=absolute','--git-common-dir').trim()
  const receipts=readdirSync(common,{recursive:true}).filter(name=>name.includes(id+'.agent-'))
  assert.deepEqual(receipts.map(name=>/^Repair: (F\S+)/.exec(readFileSync(join(common,name),'utf8'))?.[1]).sort(),['F1.1','F1.2'])
  for(const name of ['F1.1','F1.2']){
    assert.equal(results[name].length,3)
    assert.ok(results[name].every(result=>!result.error),name+' '+JSON.stringify(results[name]))
    // The unquoted filter reached grep as written.
    assert.match(results[name][1].text,/src\/[ab]\.ts:1:/)
  }
  const last=run('resolved',id,'F1.1','save checked','F1.2','load checked')
  assert.equal(last.next,'refreeze-and-review')
  assert.equal(last.repair.completed,2)
  console.log('Parallel repair smoke test passed')
}finally{
  server.close()
  rmSync(home,{recursive:true,force:true})
}
