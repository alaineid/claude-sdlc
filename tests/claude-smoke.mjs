// Run explicitly with node tests/claude-smoke.mjs. Only the CLI and loopback are needed.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const plugin = fileURLToPath(new URL('../plugins/delivery', import.meta.url))
const argument = 'Treat "a | b" and $HOME & %s as literal text'
const key = 'sk-ant-local-only'
const task = { description: 'Smoke test', subagent_type: 'delivery:developer',
  prompt: 'Risk: high\nReturn ok.', model: 'sonnet', effort: 'low' }
const guide = 'Read this guide first using Read: "' + join(plugin,'superpowers/verification.md') + '"'
const valid = { ...task, prompt: 'Risk: high\n' + guide + '\nReturn ok.', model: 'opus', effort: 'high' }
const calls = []
let gate,capturedPath
const ordinaryPrompt = valid.prompt
let start, simulateRetry, testerVerdict

// Simulate a coordinator that follows a correction once and a worker that replies ok.
const server = createServer(async (req, res) => {
  if (req.url.split('?')[0] !== '/v1/messages' || req.headers['x-api-key'] !== key) {
    res.writeHead(404).end()
    return
  }
  const { messages, model, output_config, tools } = await json(req)
  const first = calls.length === start && tools?.some(t => t.name === 'Agent')
  const correction = messages.flatMap(m => Array.isArray(m.content) ? m.content : [])
    .some(b => b.type === 'tool_result' && b.is_error && /model=opus and effort=high|Assign only F1\.1/.test(JSON.stringify(b.content)))
  const agent = first || (simulateRetry && calls.length === start + 1 && correction)
  const request = testerVerdict ? {...valid,subagent_type:'delivery:tester',model:'sonnet'} : first && simulateRetry ? (simulateRetry==='repair' ? {...valid,prompt:ordinaryPrompt} : task) : valid
  const texts = messages.filter(m => m.role === 'user').flatMap(m =>
    typeof m.content === 'string' ? [m.content] : m.content.map(b => b.text).filter(Boolean))
  const worker = texts.includes(valid.prompt)
  const step = calls.slice(start).filter(c => c.worker).length
  if(worker && step===2 && gate==='node --test test.js'){
    // A fast task notification may have been appended after the launch result.
    // Find this Bash call by its tool ID instead of relying on message order.
    const blocks=messages.flatMap(m=>Array.isArray(m.content)?m.content:[])
    const launch=blocks.find(b=>b.type==='tool_use' && b.name==='Bash' && b.input?.command===gate && b.input.run_in_background)
    const result=blocks.find(b=>b.type==='tool_result' && b.tool_use_id===launch?.id)
    const text=Array.isArray(result?.content)?result.content.map(b=>b.text).join('\n'):result?.content
    const path=text?.match(/Output is being written to: (.+?\.output)\./)?.[1]
    if(path){
      for(let i=0;i<60;i++){
        try{if(/pass 1/.test(await readFile(path,'utf8'))){capturedPath=path;break}}catch{}
        await new Promise(resolve=>setTimeout(resolve,50))
      }
    }
  }
  const readLimit=simulateRetry==='repair' && !testerVerdict
  const inspect=worker && readLimit && step>=2 && step<19
  const probe = worker && step < (testerVerdict ? 2 : readLimit ? 19 : 2)
  const mismatch=worker && messages.some(m => Array.isArray(m.content) &&
    m.content.some(b => b.type === 'tool_result' && b.is_error && JSON.stringify(b.content).includes('registered final check')))
  const limited=worker && messages.some(m => Array.isArray(m.content) &&
    m.content.some(b => b.type === 'tool_result' && b.is_error && JSON.stringify(b.content).includes('16 inspections without a target change')))
  const blocked = worker && messages.some(m => Array.isArray(m.content) &&
    m.content.some(b => b.type === 'tool_result' && b.is_error && JSON.stringify(b.content).includes('Use Glob')))
  const reserved = worker && messages.some(m => Array.isArray(m.content) &&
    m.content.some(b => b.type === 'tool_result' && b.is_error && JSON.stringify(b.content).includes('independent tester')))
  calls.push({ texts, model, correction, worker, blocked, reserved, limited, mismatch, effort: output_config?.effort })
  const block = agent || probe ? { type: 'tool_use', id: 'toolu_test' + calls.length, name: inspect ? 'Read' : probe ? 'Bash' : 'Agent', input: {} }
    : { type: 'text', text: '' }
  const delta = agent || probe ? { type: 'input_json_delta', partial_json: JSON.stringify(inspect ?
    {file_path:join(home,'save.js'),offset:step-1,limit:1} : probe ?
    {run_in_background:gate==='node --test test.js' && step===1,command:step === 0 ? (testerVerdict ? 'grep --version' : 'grep -rn sample missing-input.cs') : gate,description:'Search local fixture'} : request) }
    : { type: 'text_delta', text: worker && testerVerdict ? testerVerdict : 'ok' }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const emit = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  emit('message_start', { message: { type: 'message', id: 'msg_' + calls.length, role: 'assistant',
    model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })
  emit('content_block_start', { index: 0, content_block: block })
  emit('content_block_delta', { index: 0, delta })
  emit('content_block_stop', { index: 0 })
  emit('message_delta', { delta: { stop_reason: agent || probe ? 'tool_use' : 'end_turn', stop_sequence: null },
    usage: { output_tokens: 4 } })
  emit('message_stop')
  res.end()
})

await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
const home = await mkdtemp(join(tmpdir(), 'delivery-test-'))
try {
  await writeFile(join(home,'save.js'),Array.from({length:20},(_,i)=>'// fixture '+i).join('\n'))
  for (const [name,retry,result] of [['build-feature',false], ['build-feature',true], ['fix-bug',false], ['fix-bug',true], ['build-feature','repair'], ['fix-bug','repair'], ['build-feature',false,'PASS'], ['fix-bug',false,'PARTIAL'],['build-feature',false,'CI'],['fix-bug',false,'CI'],['build-feature',false,'LIVE-PASS'],['fix-bug',false,'LIVE-PASS'],['build-feature',false,'LIVE'],['fix-bug',false,'LIVE']]) {
    start = calls.length
    simulateRetry = retry
    const sid = randomUUID()
    const ci=result==='CI'
    const live=result==='LIVE-PASS'
    const deployed=result==='LIVE'
    gate=deployed?'node --test test.js':'grep -V'
    capturedPath=undefined
    const cwd=ci||deployed?await mkdtemp(join(home,'fixture-')):home
    if(ci||deployed){
      execFileSync('git',['init','-q','-b','topic'],{cwd})
      if(ci)await writeFile(join(cwd,'CLAUDE.md'),'Tests run in CI, not locally')
      await writeFile(join(cwd,'test.js'),'// fixture')
    }
    const checkpoint = (...args) => JSON.parse(execFileSync(process.execPath,
      [join(plugin,'scripts/run.mjs'),...args],{cwd,stdio:['ignore','pipe','pipe'],env:{HOME:home,PATH:process.env.PATH,TMPDIR:home}}))
    const delegated=!retry && !result
    const {id} = checkpoint('start',name,sid,'simple',ci||deployed?'default':'local','none',...(delegated?['--delegate']:[]),'smoke','R1')
    if(live||deployed)checkpoint('acceptance',id,'request','R1|live|Verify records in the test environment')
    if(ci)checkpoint('policy',id,'ci-only','CLAUDE.md','example-build')
    checkpoint('implement',id,'Use fixture only',gate)
    let frozen
    valid.prompt = delegated?checkpoint('dispatch',id,'developer','high','Return ok.').prompt:ordinaryPrompt
    if(retry==='repair'){
      const {candidate}=checkpoint('verify',id,'none')
      const {repair}=checkpoint('revise',id,candidate.token,'blocker','two findings',
        'save.js|submit|keep validated name|test stale saves','other.js|submit|fix retry|test retry')
      valid.prompt='Risk: high\n'+guide+'\n'+repair.prompt+'\nReturn ok.'
    }
    if(result){
      frozen=checkpoint('verify',id,'none')
      const final=checkpoint('final',id,frozen.candidate.token,'reviewer',gate)
      testerVerdict=(live?'HANDOFF Fixture evidence verified\nLIVE R1|Test environment receipt 4|one record created, 22 tests OK, none skipped\n':'')+
        'DELIVERY '+final.verification.checkId+' R1='+(live?'PASS':result)+' G1=PASS SCOPE=PASS'
    }
    const invoke=async (prompt,tools)=>{
      const run = promisify(execFile)('claude', [
        '--session-id',sid,
        '--plugin-dir', plugin, '--strict-mcp-config', '--setting-sources', '',
        '--no-session-persistence', '--prompt-suggestions', 'false', '--model', 'sonnet',
        '--tools', tools, '--allowedTools', deployed?'Agent,Bash(node --test test.js),Read':'Agent,Bash(grep *),Read', '--print', prompt
      ], { cwd, timeout: 20000, env: {
        PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
        ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
        HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1'
      } })
      run.child.stdin.end()
      await run
    }
    await invoke(`/${name} ${argument}`,'Agent,Bash,Read')
    const texts = calls.slice(start).flatMap(call => call.texts)
    assert.ok(texts.some(t => t.includes(`<command-name>/delivery:${name}</command-name>`)), name)
    assert.ok(texts.some(t => t.includes(join(plugin, 'workflow.md')) && t.includes(argument)), 'Missing workflow path or task text')
    const batch = calls.slice(start)
    assert.ok(batch[0].texts.some(t => t.includes(join(plugin,'publication.md')) && t.includes('open or update one ready-for-review PR')), 'Missing default PR handoff')
    assert.ok(batch[0].texts.some(t => t.includes('one tester for full suites') && t.includes('use revise before editing')),
      'Missing verification handoff instructions')
    assert.ok(batch[0].texts.some(t => t.includes(guide)), 'Missing expanded guide in command')
    assert.ok(batch[0].texts.some(t => t.includes(join(plugin,'lifecycle.md')) && t.includes('/'+name+' --sync <id>')),
      'Missing ticket lifecycle or sync command')
    assert.equal(batch.some(c => c.correction), !!simulateRetry)
    if(result){
      assert.ok(batch.some(c=>c.mismatch),'Expected unregistered tester command to be denied')
      const {checks}=checkpoint('report',id)
      assert.equal(checks.rows[0].status,live?'PASS':result,JSON.stringify(checks))
      assert.equal(checks.gates[0].status,'PASS',JSON.stringify({checks,capturedPath}))
      const finish=()=>checkpoint('finish',id,frozen.candidate.token,'reviewer,tester','PASS|fixture|checked')
      if(ci){
        assert.ok(batch[0].texts.some(t=>t.includes('prepublish') && t.includes('ci-only')))
        const publish=()=>checkpoint('prepublish',id,frozen.candidate.token,'reviewer,tester','CI|test.js|example-build required')
        await invoke('push the test fixes once the tester passes R1','')
        assert.ok(checkpoint('handoff',id).run.pushConditions.R1)
        let line
        assert.throws(publish,error=>{
          line=error.stderr.toString().match(/allow push for CI [a-f0-9]{10} R1 [a-f0-9]{16}/)?.[0]
          return !!line
        })
        await invoke(line,'')
        const released=publish()
        assert.equal(released.phase,'ready-to-publish')
        assert.throws(finish,/Await all PR checks/)
        console.log('/'+name+' blocked conditional push until explicit CI permission and kept acceptance pending')
        continue
      }
      if(deployed){
        assert.ok(capturedPath)
        assert.equal(checks.output.G1.path,capturedPath)
        assert.equal(checks.gates[0].attempts,1)
        const publish=()=>checkpoint('prepublish',id,frozen.candidate.token,'reviewer,tester','LIVE|test.js|deployment required')
        assert.throws(publish,/postcheck/)
        checkpoint('postcheck',id,name,'deployed','R1','Verify the released behavior')
        assert.equal(publish().next,'publish-ready-pr-await-deployment')
        assert.equal(checkpoint('report',id).checks.gates[0].attempts,1)
        console.log('/'+name+' retained the single local pass while waiting for deployment')
        continue
      }
      if(live){
        assert.equal(checks.handoff,'Fixture evidence verified')
        assert.equal(checks.live.R1.reference,'Test environment receipt 4')
        assert.equal(checks.live.R1.result,'one record created, 22 tests OK, none skipped')
        assert.equal(finish().phase,'complete')
        console.log('/'+name+' recorded independent live evidence and compact handoff')
        continue
      }
      if(result==='PASS')assert.equal(finish().phase,'complete')
      else assert.throws(finish,/R1=PARTIAL/)
      console.log('/'+name+' recorded tester '+result+' and enforced the completion decision')
      if(result==='PARTIAL'){
        checkpoint('add',id,'Additional outcome')
        const {approval}=checkpoint('defer',id,'R2','requires separate permissions')
        await invoke(approval,'')
        assert.equal(checkpoint('report',id).run.deferrals.R2.status,'approved')
        console.log('/'+name+' recorded exact user approval through UserPromptSubmit')
      }
      continue
    }
    if(delegated)assert.ok(checkpoint('verify',id,'none').candidate,'Missing developer handback')
    const workers = batch.filter(c => c.texts.some(t => t.startsWith('Risk: high\n')))
    assert.equal(workers.length, retry==='repair'?20:3, 'Expected one developer with probes and a final response')
    if(retry==='repair'){
      assert.equal(workers.findIndex(c=>c.limited),19,'Expected the guard to intercept the 17th read')
      console.log('/'+name+' stopped repeated inspection on read 17')
    }
    assert.ok(batch[0].texts.some(t => t.includes('Call implement') && t.includes('optional suggestions leaves the candidate frozen')))
    assert.ok(workers[2].reserved,'Expected the tester-only gate to be denied in a developer')
    assert.ok(workers[1].blocked,'Expected a missing-path preflight correction inside the developer')
    assert.ok(workers[0].texts.includes(valid.prompt), 'Worker prompt changed')
    assert.match(workers[0].model, /opus/i)
    assert.equal(workers[0].effort, 'high')
    console.log(`/${name} expanded literally, ${simulateRetry==='repair' ? 'corrected repair scope' : simulateRetry ? 'corrected once' : 'accepted first try'}, blocked missing path and tester-only gate in ${workers[0].model} high request`)
  }
} finally {
  server.close()
  await rm(home, { recursive: true, force: true })
}
