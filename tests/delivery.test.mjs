import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const dir = root + 'plugins/delivery/'
const read = path => readFileSync(dir + path, 'utf8')
const json = path => JSON.parse(read(path))
const fixed = pair => [pair, pair, pair]
const specialties = {
  'security-reviewer': fixed('opus/high'),
  'data-reviewer': fixed('opus/high'),
  'compatibility-reviewer': fixed('sonnet/high'),
  'correctness-reviewer': fixed('opus/xhigh'),
  'ui-reviewer': fixed('sonnet/high'),
  'performance-reviewer': fixed('sonnet/high')
}
const defaults = {
  ...specialties,
  analyst: ['haiku/low', 'sonnet/medium', 'sonnet/high'],
  architect: ['sonnet/medium', 'opus/high', 'opus/xhigh'],
  diagnostician: ['sonnet/medium', 'sonnet/high', 'opus/xhigh'],
  developer: ['sonnet/low', 'sonnet/high', 'opus/high'],
  tester: ['sonnet/low', 'sonnet/medium', 'sonnet/high'],
  reviewer: ['sonnet/medium', 'opus/high', 'opus/xhigh']
}

test('a single local marketplace entry loads the plugin', () => {
  const catalog = JSON.parse(readFileSync(root + '.claude-plugin/marketplace.json'))
  const plugin = json('.claude-plugin/plugin.json')
  assert.equal(catalog.plugins.length, 1)
  assert.equal(catalog.plugins[0].source, './plugins/delivery')
  assert.equal(catalog.plugins[0].name, plugin.name)
  assert.equal(plugin.name, 'delivery')
  assert.match(plugin.version, /^\d+\.\d+\.\d+$/)
})

for (const name of ['build-feature', 'fix-bug']) {
  test('/' + name + ' is explicit, inline, and treats arguments as data', () => {
    const doc = read('skills/' + name + '/SKILL.md')
    assert.ok(doc.startsWith('---\nname: ' + name + '\n'))
    assert.doesNotMatch(doc, /^disable-model-invocation: true$/m)
    assert.match(doc, /^description: Use only .*explicit.*Task/m)
    assert.match(doc, /ciHandoff/)
    assert.match(doc, /pendingReceipts/)
    assert.doesNotMatch(doc, /^context: fork|^allowed-tools:|^hooks:|!\x60/m)
    assert.equal(doc.match(/\$ARGUMENTS/g)?.length, 1)
    for (const file of ['workflow.md', 'routes.json', 'superpowers/' +
      (name === 'build-feature' ? 'design.md' : 'debugging.md')]) {
      assert.ok(doc.includes('$' + '{CLAUDE_PLUGIN_ROOT}/' + file), file)
      assert.ok(read(file).length)
    }
    if (name === 'build-feature') assert.match(doc, /acceptance criteria/i)
    else assert.match(doc, /reproduc/i)
  })
}

test('shared workflow has a test strategy, real review handoff and local-only path', () => {
  const flow = read('workflow.md')
  for (const rule of ['--local', '--pr', 'Risk: ', 'reviewer', 'superpowers/verification.md',
    'superpowers/review.md', 'publication.md', 'existing coverage']) {
    assert.ok(flow.includes(rule), rule)
  }
  for (const rule of ['ghp', 'ghw', 'Azure DevOps', 'ready for review', 'Jira', 'Copilot']) {
    assert.ok(read('publication.md').includes(rule), rule)
  }
  assert.match(read('superpowers/verification.md'), /exit (status|code)/i)
  assert.match(read('superpowers/review.md'), /evidence/i)
  assert.match(read('superpowers/LICENSE'), /Jesse Vincent/)
})

test('native Superpowers review and verification are used when available without forcing TDD', () => {
  const flow = read('workflow.md')
  assert.match(flow, /superpowers:verification-before-completion/)
  assert.match(flow, /superpowers:receiving-code-review/)
  assert.doesNotMatch(flow, /superpowers:test-driven-development/)
})

test('planning leaves projects untouched and publishing needs an approved snapshot', () => {
  const flow = read('workflow.md')
  assert.match(flow, /--plan.{1,85}read-only/i)
  assert.match(flow, /do not create or switch branches/i)
  assert.match(flow, /insufficient evidence.{0,65}block/i)
  assert.match(flow, /required checks.{1,40}pass/i)
  assert.match(flow, /nested orchestrators/i)
  assert.match(read('publication.md'), /approve.{1,55}current snapshot/i)
})

const dispatch = (role, risk) => ({
  tool_name: 'Agent',
  tool_input: {
    subagent_type: 'delivery:' + role,
    description: 'Scoped task',
    prompt: 'Risk: ' + risk + '\nInput: "Risk: high"\n$(echo example)',
    model: 'haiku', effort: 'medium', run_in_background: true
  }
})

function hook(event, env = {}) {
  const stdout = execFileSync(process.execPath, [dir + 'hooks/route.mjs'], {
    input: JSON.stringify(event), encoding: 'utf8', env
  })
  return stdout ? JSON.parse(stdout) : null
}

test('routing and local usage hooks are scoped', () => {
  const hooks = json('hooks/hooks.json').hooks
  assert.deepEqual(Object.keys(hooks), ['PreToolUse','SessionStart','SubagentStart','SubagentStop','UserPromptSubmit','PostToolUse','Stop','PostToolUseFailure'])
  assert.match(hooks.SessionStart[0].hooks[0].command,/hooks\/shell\.mjs/)
  assert.equal(hooks.SubagentStart[0].matcher, '^delivery:')
  assert.equal(hooks.SubagentStop[0].matcher, '^delivery:')
  assert.equal(hooks.PreToolUse.length, 6)
  const watcher=hooks.PreToolUse[4]
  assert.equal(watcher.matcher,'^Bash$')
  assert.equal(watcher.hooks[0].asyncRewake,true)
  assert.match(watcher.hooks[0].command,/git-watch\.mjs/)
  assert.ok(watcher.hooks[0].timeout>120)
  assert.equal(hooks.PreToolUse[3].matcher,'^Skill$')
  assert.match(hooks.PreToolUse[3].hooks[0].command,/invocation\.mjs/)
  assert.match(hooks.PreToolUse[2].hooks[0].command,/ticket-guard\.mjs/)
  assert.equal(hooks.PostToolUse[0].matcher,'^Bash$')
  for(const name of ['mcp__azure-devops__wit_work_item','mcp__atlassian__getJiraIssue'])
    assert.match(name,new RegExp(hooks.PostToolUse[1].matcher))
  assert.match(hooks.PostToolUse[1].hooks[0].command,/source\.mjs/)
  const post=hooks.PostToolUse[0].hooks[0]
  assert.ok(post.asyncRewake && post.timeout>3600)
  assert.match(post.command,/merge-watch\.mjs/)
  assert.equal(hooks.PreToolUse[1].matcher, '^(Bash|Grep|Glob|Read|SubagentHandback|Edit|Write|MultiEdit|NotebookEdit)$')
  assert.deepEqual(hooks.PreToolUse[1].hooks.map(h => h.command), ['node "$' + '{CLAUDE_PLUGIN_ROOT}/hooks/preflight.mjs"'])
  const [entry] = hooks.PreToolUse
  assert.equal(entry.matcher, '^(Agent|SendMessage)$')
  assert.deepEqual(entry.hooks.map(h => h.command), ['node "$' + '{CLAUDE_PLUGIN_ROOT}/hooks/route.mjs"'])
})

test('default agent routes match standard and tools reflect roles', () => {
  assert.deepEqual(readdirSync(dir + 'agents').sort(), [...Object.keys(defaults),'pr-assistant'].map(x => x + '.md').sort())
  for (const [role, [, standard]] of Object.entries(defaults)) {
    const agent = read('agents/' + role + '.md')
    const [model, effort] = standard.split('/')
    for (const setting of ['name: ' + role, 'model: ' + model, 'effort: ' + effort]) {
      assert.ok(agent.split('\n').includes(setting), setting)
    }
    const tools = agent.match(/^tools: (.+)$/m)[1].split(', ')
    assert.ok(!tools.includes('Agent'))
    assert.equal(tools.includes('Edit'), role === 'developer')
    if (role in specialties || ['analyst', 'architect', 'reviewer'].includes(role)) assert.ok(!tools.includes('Bash'))
  }
})

test('all launch paths use floating Claude Code family aliases',()=>{
  for(const [role,levels] of Object.entries(json('routes.json'))){
    for(const pair of Object.values(levels))assert.match(pair,/^(opus|sonnet|haiku)\//)
    assert.match(read('agents/'+role+'.md'),/^model: (opus|sonnet|haiku)$/m)
  }
  for(const file of ['skills/fix-bug/SKILL.md','skills/build-feature/SKILL.md','workflow.md','scripts/pr-assistant.mjs'])
    assert.doesNotMatch(read(file),/claude-(?:haiku|sonnet|opus)-\d/i)
})

test('only low-risk PR preparation uses the one-shot read-only assistant',()=>{
  const role='pr-assistant'
  const agent=read('agents/'+role+'.md')
  assert.match(agent,/^tools: Read$/m)
  assert.match(agent,/^model: haiku$/m)
  assert.match(agent,/^effort: low$/m)
  assert.deepEqual(json('routes.json')[role],{low:'haiku/low'})
  for(const name of ['build-feature','fix-bug']){
    const doc=read('skills/'+name+'/SKILL.md')
    assert.match(doc,/prPreparation/)
    assert.match(doc,/pr-assistant .*superpowers\/pr.md/)
  }
})

test('both commands wait on agent notifications and use independent shell calls', () => {
  for (const name of ['build-feature','fix-bug']) {
    const skill = read('skills/' + name + '/SKILL.md')
    assert.match(skill, /completion notifications/)
    assert.match(skill, /one command per Bash call/i)
  }
  assert.match(read('workflow.md'), /do not poll/i)
  assert.match(read('workflow.md'), /inline scripts/i)
  for (const role of ['developer','tester','diagnostician']) {
    assert.match(read('agents/' + role + '.md'), /one command per Bash call/i)
    assert.match(read('agents/' + role + '.md'), /inline scripts/i)
  }
})

const guides = {
  ...Object.fromEntries(Object.keys(specialties).map(k=>[k,'review'])),
  analyst: 'design', architect: 'design', developer: 'verification',
  diagnostician: 'debugging', tester: 'verification', reviewer: 'review'
}

function guideLine(role) {
  return 'Read this guide first using Read: "' + dir + 'superpowers/' + guides[role] + '.md"'
}

function rejection(event) {
  const out = hook(event).hookSpecificOutput
  assert.equal(out.hookEventName, 'PreToolUse')
  assert.equal(out.permissionDecision, 'deny')
  assert.ok(!('updatedInput' in out))
  assert.doesNotMatch(out.permissionDecisionReason, /echo example/)
  return out.permissionDecisionReason
}

for (const [role, pairs] of Object.entries(defaults)) {
  test(role + ' validates all risks without changing the call or granting permission', () => {
    for (const [index, risk] of ['low', 'standard', 'high', 'escalated'].entries()) {
      const [model, effort] = (pairs[index] ?? 'opus/xhigh').split('/')
      const event = dispatch(role, risk)
      const input = event.tool_input
      const header = 'Risk: ' + risk + '\n' + guideLine(role)
      const advice = rejection(event)
      for (const part of [input.subagent_type, 'model=' + model, 'effort=' + effort, header]) {
        assert.ok(advice.includes(part), part)
      }
      Object.assign(input, { model, effort, prompt: input.prompt.replace('Risk: ' + risk, header) })
      assert.equal(hook(event), null)
    }
  })
}

test('both command templates supply expanded guide instructions before dispatch', () => {
  for (const name of ['build-feature','fix-bug']) {
    const doc = read('skills/' + name + '/SKILL.md').replaceAll('$' + '{CLAUDE_PLUGIN_ROOT}',dir.slice(0,-1))
    for (const role of Object.keys(defaults)) {
      const label = role.endsWith('-reviewer') ? '*-reviewer' : role
      assert.ok(doc.split('\n').some(line => line.includes(label) && line.includes(guideLine(role))), role)
    }
  }
})

test('unrelated tools, other plugins and unscoped agents are unaffected', () => {
  assert.equal(hook({ ...dispatch('developer','high'), tool_name: 'Bash' }), null)
  for (const type of ['some:developer', 'developer', 'delivery:other', 'delivery:constructor', undefined]) {
    assert.equal(hook({tool_name: 'Agent', tool_input: {subagent_type: type}}), null)
  }
})

test('missing and invalid risk headers trigger a correction before work', () => {
  for (const prompt of [undefined, '', 'Task\nRisk: low', 'Risk: highest', 'Risk: __proto__']) {
    const event = dispatch('developer','standard')
    event.tool_input.prompt = prompt
    const result = hook(event).hookSpecificOutput
    assert.equal(result.permissionDecision, 'deny')
    assert.match(result.permissionDecisionReason, /Risk:/)
  }
})

test('check the guide, model and effort independently, including CRLF and session overrides', () => {
  const event = dispatch('developer','high')
  const original = { ...event.tool_input, model:'opus', effort:'high' }
  event.tool_input = original
  assert.ok(rejection(event).includes(guideLine('developer')))
  original.prompt = 'Risk: high\r\n' + guideLine('developer') + '\r\nRisk: low'
  assert.equal(hook(event),null)
  for (const patch of [{model:undefined}, {effort:undefined}, {model:'sonnet'}, {effort:'low'},
    {prompt:original.prompt.replace('verification.md','design.md')}]) {
    assert.match(rejection({...event,tool_input:{...original,...patch}}), /model=opus.*effort=high/)
  }
  const legacy = 'Risk: high\nGuide: read ' + dir + 'superpowers/verification.md first.\nTask'
  assert.equal(hook({...event,tool_input:{...original,prompt:legacy}}),null)
  const out = hook(event, {CLAUDE_CODE_SUBAGENT_MODEL_FORCE:'1',
    CLAUDE_CODE_SUBAGENT_MODEL:'sonnet', CLAUDE_CODE_EFFORT_LEVEL:'medium'}).hookSpecificOutput
  assert.match(out.additionalContext, /override/i)
  const pinned=hook(event,{ANTHROPIC_DEFAULT_OPUS_MODEL:'provider-model'}).hookSpecificOutput
  assert.match(pinned.additionalContext,/override/i)
  assert.equal(pinned.permissionDecision,undefined)
  assert.equal(hook(event,{ANTHROPIC_DEFAULT_HAIKU_MODEL:'other'}),null)
  assert.deepEqual(Object.keys(out).sort(), ['additionalContext','hookEventName'])
})
