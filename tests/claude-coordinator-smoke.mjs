// Actual Claude CLI with only Skill enabled. The model is a local loopback fixture.
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {launchPrompt} from './desktop-fixture.mjs'
import {exampleTask,peerFixture} from './peer-fixture.mjs'
import {setTimeout as wait} from 'node:timers/promises'
import {appendFile,mkdtemp,readdir,readFile,rm} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {json} from 'node:stream/consumers'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

const plugin=fileURLToPath(new URL('../plugins/delivery',import.meta.url))
const key='sk-ant-local-only'
const home=await mkdtemp(join(tmpdir(),'delivery-coordinator-'))
let input,calls,peer
// The CLI has no Desktop peer transport. In the temporary home, replay only
// the Desktop records while the loopback model's first request is in flight.
async function inject({session,kind}){
  const projects=join(home,'.claude','projects')
  for(const project of await readdir(projects)){
    const dir=join(projects,project)
    if(!(await readdir(dir)).includes(session+'.jsonl'))continue
    const path=join(dir,session+'.jsonl')
    // Wait for the CLI to flush its initial prompt. It must precede the peer
    // message, otherwise it is a new user instruction that cancels the task.
    for(let i=0;i<100;i++){
      const transcript=await readFile(path,'utf8')
      if(transcript.includes('Wait for the next assignment.'))break
      if(i===99)throw Error('The initial CLI prompt was not flushed')
      await wait(30)
    }
    const {launch,bridge,row}=peerFixture(home,session,kind==='review-pr'?'Task:\n/delivery:review-pr 2608':exampleTask(kind))
    await appendFile(path,[launch,bridge,row].map(r=>JSON.stringify(r)+'\n').join(''))
    return
  }
  throw Error('Missing isolated transcript for Desktop fixture')
}
const server=createServer(async(req,res)=>{
  if(req.url.split('?')[0]!=='/v1/messages' || req.headers['x-api-key']!==key){
    res.writeHead(404).end()
    return
  }
  const {messages,model}=await json(req)
  const first=!calls.length
  if(first && peer)await inject(peer)
  calls.push(messages.flatMap(m=>m.role==='user' ? m.content : []))
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  const send=(type,body)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...body})+'\n\n')
  send('message_start',{message:{id:'msg_'+calls.length,type:'message',model,role:'assistant',content:[],
    stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:1}}})
  send('content_block_start',{index:0,content_block:first ?
    {type:'tool_use',id:'toolu_start',name:'Skill',input:{}} : {type:'text',text:''}})
  send('content_block_delta',{index:0,delta:first ?
    {type:'input_json_delta',partial_json:JSON.stringify(input)} : {type:'text_delta',text:'done'}})
  send('content_block_stop',{index:0})
  send('message_delta',{delta:{stop_reason:first?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:4}})
  send('message_stop',{})
  res.end()
})
try{
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
  const env={PATH:process.env.PATH,HOME:home,CLAUDE_CONFIG_DIR:join(home,'.claude'),ANTHROPIC_API_KEY:key,
    ANTHROPIC_BASE_URL:'http://127.0.0.1:'+server.address().port,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
    DISABLE_AUTOUPDATER:'1',HTTPS_PROXY:'http://127.0.0.1:1',HTTP_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1'}
  const aliases=['build-feature','fix-bug','/delivery:build-feature','/fix-bug','delivery:SDLC','Delivery:build-feature','BugFix',' build-feature ']
  const cases=[...['build-feature','fix-bug','review-pr'].map(kind=>['delivery:'+kind,'wrapped']),['delivery:review-pr','peer'],['delivery:review-pr','authorized'],['delivery:review-pr','changed'],
    ['delivery:build-feature','peer'],['delivery:fix-bug','peer'],['delivery:fix-bug','peer-changed'],
    ['delivery:build-feature','authorized'],['delivery:fix-bug','authorized'],['delivery:build-feature','changed'],
    ['delivery:fix-bug','unrequested'],...aliases.map(s=>[s,'alias'])]
  for(const [skill,scenario] of cases){
    const session=randomUUID()
    peer=scenario.startsWith('peer')?{session,kind:skill.slice(9)}:undefined
    const args=peer?'2608':skill==='delivery:review-pr'?'https://github.com/example/repo/pull/42':skill==='delivery:fix-bug'?'--local fix "a | b" and $HOME':'https://dev.azure.com/example/Board%20One/_workitems/edit/7'
    const prompt=scenario==='wrapped'?launchPrompt(skill.slice(9),args):peer?'Wait for the next assignment.':['unrequested','alias'].includes(scenario) ? 'Explain this ticket and its status. '+args :
      'Background (from the session that started this one):\nThe user requested this workflow.\n\n'+
      'Task:\n/'+skill+' '+args+'\n\nDeliver only the scoped ticket.'
    input={skill,args:scenario.endsWith('changed')?args+'1':args}
    calls=[]
    const call=promisify(execFile)('claude',['--session-id',session,'--plugin-dir',plugin,'--strict-mcp-config',
      '--setting-sources','',...(peer?[]:['--no-session-persistence']),'--prompt-suggestions','false','--model','sonnet',
      '--tools','Skill','--print',prompt],{cwd:home,env,timeout:20000})
    call.child.stdin.end()
    await call
    const result=calls[1]?.find(b=>b.type==='tool_result' && b.tool_use_id==='toolu_start')
    assert.ok(result,'Missing Claude Skill hook response')
    const expanded=calls[1].find(b=>b.text?.includes(join(plugin,skill==='delivery:review-pr'?'superpowers/review.md':'workflow.md')))
    const authorized=['authorized','peer','wrapped'].includes(scenario)
    assert.equal(Boolean(result.is_error),!authorized,JSON.stringify(result.content).slice(0,600))
    assert.equal(Boolean(expanded),authorized,'Unexpected workflow expansion for '+skill+' '+scenario)
    if(authorized)assert.ok(expanded.text.includes(input.args),'Skill altered the literal task arguments')
    else if(scenario!=='alias')assert.match(JSON.stringify(result.content),/explicit coordinator Task/i)
    console.log(input.skill+' '+scenario+' coordinator request '+(authorized?'expanded literally':'blocked'))
  }
}finally{
  server.close()
  await rm(home,{recursive:true,force:true})
}
