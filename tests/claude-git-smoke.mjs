// Real Claude Code shell, isolated settings and local deterministic model.
import assert from 'node:assert/strict'
import {execFile,execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {json} from 'node:stream/consumers'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {project,save,snapshot} from '../plugins/delivery/scripts/store.mjs'
import {reviewedTree} from '../plugins/delivery/scripts/tree.mjs'
const plugin=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const home=realpathSync(mkdtempSync(join(tmpdir(),'delivery-git-')))
const cwd=mkdtempSync(join(home,'repo-'))
const key='sk-ant-local-only'
let round,kind,toolResult,noticed,fileProbe
const stage='git -c core.fsmonitor=false add -- probe.cjs'
const server=createServer(async(req,res)=>{
  if(req.url.split('?')[0]!=='/v1/messages'||req.headers['x-api-key']!==key)return res.writeHead(404).end()
  const {messages,model}=await json(req)
  let use,input,text
  if(!round++){
    use='Bash'
    input=fileProbe?{command:fileProbe,description:'Check committed paths'}:kind==='timeout'?{command:stage,description:'Stage the fixture'}:{command:kind==='review-pr'?'git config --get core.fsmonitor':'node probe.cjs',description:'Read effective Git runtime settings'}
  }else{
    if(kind==='timeout'){
      noticed||=JSON.stringify(messages).includes('Delivery rechecked the local tree and index')
      if(round===2)await new Promise(resolve=>setTimeout(resolve,2200))
    }
    toolResult=messages.flatMap(m=>Array.isArray(m.content)?m.content:[]).find(m=>m.type==='tool_result' && m.tool_use_id==='toolu_1')
    text='done'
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
  const git=(...args)=>execFileSync('git',args,{cwd,env,encoding:'utf8',timeout:12000}).trim()
  git('init','-q')
  git('config','--local','core.fsmonitor','true')
  writeFileSync(join(cwd,'probe.cjs'),"const g=k=>require('node:child_process').execFileSync('git',['config','--get',k],{encoding:'utf8'}).trim(); console.log('probe='+g('core.fsmonitor')+' '+g('delivery.fixture'))")
  for(kind of ['build-feature','fix-bug','review-pr','ordinary']){
    round=0
    toolResult=undefined
    const sid=randomUUID()
    const call=promisify(execFile)('claude',['--session-id',sid,'--plugin-dir',plugin,'--strict-mcp-config',
      '--setting-sources','','--no-session-persistence','--prompt-suggestions','false','--model','sonnet',
      '--tools','Bash','--allowedTools','Bash(node probe.cjs)','Bash(git config --get core.fsmonitor)','--print',
      kind==='ordinary'?'Read the local configuration':kind==='review-pr'?'/review-pr https://github.com/example/orders/pull/42':'/'+kind+' --local order'],
      {cwd,env:{...env,GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'delivery.fixture',GIT_CONFIG_VALUE_0:'preserved'},timeout:25000})
    call.child.stdin.end()
    await call
    assert.ok(toolResult && !toolResult.is_error,JSON.stringify(toolResult))
    const observed=typeof toolResult.content==='string'?toolResult.content:toolResult.content.map(b=>b.text).join('')
    console.log(kind,observed.trim().slice(0,68))
    assert.ok(observed.includes(kind==='review-pr'?'false':kind==='ordinary'?'probe=true preserved':'probe=false preserved'))
    assert.equal(git('config','--local','--get','core.fsmonitor'),'true')
  }

  // Intentionally miss a one-second Bash preflight on a local staging action.
  // The model's second reply leaves time for the real async watcher to wake.
  kind='timeout'
  round=0
  noticed=false
  const sid=randomUUID()
  git('-c','core.fsmonitor=false','-c','user.name=Test','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','base')
  const p=project(cwd),manifest={},candidate=snapshot(p,manifest)
  const run={id:'1234abcd01',kind:'fix-bug',session:sid,phase:'ready-to-publish',scope:'default',workflowVersion:7,root:p.root,candidate,manifest}
  run.ci={tree:reviewedTree(p,run)}
  save(p,run)
  const settings={hooks:{PreToolUse:[{matcher:'^Bash$',hooks:[{type:'command',command:'sleep 3',timeout:1}]}]}}
  const call=promisify(execFile)('claude',['--session-id',sid,'--plugin-dir',plugin,'--strict-mcp-config',
    '--setting-sources','','--settings',JSON.stringify(settings),'--prompt-suggestions','false','--model','sonnet',
    '--verbose','--include-hook-events','--output-format','stream-json',
    '--tools','Bash','--allowedTools','Bash('+stage+')','--print','Stage the reviewed fixture only.'],
    {cwd,env,timeout:30000})
  call.child.stdin.end()
  const {stdout}=await call
  assert.ok(toolResult && !toolResult.is_error,JSON.stringify(toolResult))
  assert.equal(git('-c','core.fsmonitor=false','show',':probe.cjs').startsWith('const g='),true)
  assert.ok(noticed || stdout.includes('Delivery rechecked the local tree and index'),
    'The CLI did not report an independent check after a hook timeout')
  console.log('Timed-out preflight was followed by a local publication recheck')

  // Resolve paths at a commit that differs from both checkout and index.
  // No broad Git or shell permission in these sessions.
  git('-c','core.fsmonitor=false','-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','fixture')
  const commit=git('rev-parse','HEAD')
  git('-c','core.fsmonitor=false','mv','probe.cjs','unpublished.cjs')
  async function probe(command){
    fileProbe='node "'+join(plugin,'scripts/inspect.mjs')+'" '+command
    round=0
    toolResult=undefined
    const check=promisify(execFile)('claude',['--session-id',randomUUID(),'--plugin-dir',plugin,'--strict-mcp-config',
      '--setting-sources','','--no-session-persistence','--prompt-suggestions','false','--model','sonnet',
      '--permission-mode','dontAsk','--tools','Bash','--allowedTools','Bash(node:*)','--print',
      kind==='review-pr'?'/review-pr https://github.com/example/orders/pull/42':'/'+kind+' --local order'],
      {cwd,env,timeout:25000})
    check.child.stdin.end()
    await check
    assert.ok(toolResult && !toolResult.is_error,JSON.stringify(toolResult))
    const output=typeof toolResult.content==='string'?toolResult.content:toolResult.content.map(b=>b.text).join('')
    return JSON.parse(output)
  }
  for(kind of ['build-feature','fix-bug','review-pr']){
    const paths=await probe('files '+commit)
    assert.equal(paths.commit,commit)
    assert.deepEqual(paths.paths,['probe.cjs'])
    assert.equal(git('-c','core.fsmonitor=false','ls-files'),'unpublished.cjs')
    console.log(kind,'verified committed paths with restricted tool permissions')
    const guides=await probe('docs "pr-facts"')
    assert.ok(guides.matches.some(s=>s.startsWith('skills/review-pr/SKILL.md:')&&s.includes('pr-facts')))
    assert.deepEqual(await probe('search "'+plugin+'" "pr-facts" "*.md"'),guides)
    console.log(kind,'verified isolated documentation search with restricted tool permissions')
  }
}finally{
  server.close()
  rmSync(home,{recursive:true,force:true})
}
