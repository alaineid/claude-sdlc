// Repository text can signal a restriction. It never authorizes a remote action.
import {lstatSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {liveKeys} from './acceptance.mjs'

export function detectTests(root){
  const hints=[]
  for(const file of ['CLAUDE.md','AGENTS.md']){
    const path=join(root,file)
    try {
      const stat=lstatSync(path)
      if(!stat.isFile() || stat.size>512*1024)continue
      for(const [i,line] of readFileSync(path,'utf8').split(/\r?\n/).entries()){
        const only=/(?:never|do not|don't) run (?:the |any )?(?:test suites?|tests) locally|tests? (?:run |runs )?(?:(?:only )?in ci,? not locally|only in ci|in ci only)|ci[- ]only test/i.test(line)
        const hybrid=/\bhybrid test(?:ing|s)?\b|\b(?:unit|focused|smoke) tests?\b.*\blocally\b.*\b(?:integration|full|e2e)\b.*\bCI\b/i.test(line)
        if(only || hybrid)hints.push({mode:only?'ci-only':'hybrid',source:file+':'+(i+1)})
      }
    }catch(error){if(error.code!=='ENOENT')throw error}
  }
  return hints.find(h=>h.mode==='ci-only')??hints[0]??{mode:'local'}
}

// Scope this guard to recognizable test launchers. Builds and static checks
// remain available. Never execute shell text or parse commands out of a prompt.
export function testInvocation(command){
  return command.split(/&&|\|\||[;\n]/).some(part=>{
    const s=part.trim().replace(/^(?:[A-Za-z_]\w*=\S+\s+)*/,'').replace(/^(?:\S*\/)/,'')
    return /^(?:dotnet\s+(?:test|vstest)|(?:npm|pnpm|yarn)\s+(?:(?:--prefix|--cwd)(?:=|\s+)(?:'[^']+'|"[^"]+"|\S+)\s+)?(?:run\s+)?(?:test(?::[\w-]+)?|t)|(?:npx\s+)?(?:jest|vitest|playwright\s+test)|pytest|python[\d.]*\s+(?:-[BEsIuO]+\s+)*(?:-m\s+(?:pytest|unittest)|(?:\.\/)?tests\/\S+\.py)|terraform\s+(?:-chdir=\S+\s+)?test|node\s+--test|go\s+test|cargo\s+test|mono\s+\S*(?:xunit|nunit)\S*)(?:\s|$)/i.test(s)
  })
}

export function configure(run,mode,source,suites){
  if(run.workflowVersion<5 || !['ci-only','hybrid'].includes(mode) || run.scope==='local')
    throw Error('Use a publishable v1.8+ run and ci-only or hybrid policy')
  if(run.ci || run.verification?.hold || run.repairs?.some(item=>!item.evidence))
    throw Error('Keep the existing policy and resolve any active hold or repair first')
  if(run.testPolicy?.mode==='ci-only' && mode!=='ci-only')throw Error('Project forbids local test suites')
  if(!suites.length || suites.some(s=>s.includes('|')) || new Set(suites).size!==suites.length)
    throw Error('Name each required PR build once')
  run.workflowVersion=Math.max(7,run.workflowVersion)
  run.testPolicy={mode,source}
  run.ci={suites}
}

// A specifically named external live check is separate from local suites.
// This only classifies the call. No hook grants permission to run a service.
export function liveTarget(run,event){
  const {description,command}=event.tool_input
  const key=/^Live check (R[1-9]\d*)\s+on\s+\S+/.exec(description??'')?.[1]
  if(event.agent_id || event.agent_type || !key || !run.criteria[Number(key.slice(1))-1] ||
     run.verification?.hold || !run.ci || !['ci-verified','deployment-pending','working','review'].includes(run.phase))return false
  if(!/^[A-Za-z0-9_./:= -]+$/.test(command))return false
  const flags=command.split(/ +/).filter(arg=>/^(?:[A-Z0-9_]+_)?LIVE=/.test(arg))
  if(flags.length!==1 || !/=(?:1|true)$/.test(flags[0]))return false
  const target=/^(?:[A-Za-z_]\w*=[\w./:-]+ +)+(?:[\w./-]+\/)?python[\d.]* +(?:-[BEIsuO]+ +)*-m +unittest +(?:-v +)?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)$/i.exec(command)?.[1]
  if(!target)return false
  // A module-only invocation must name one dedicated live module and a
  // mapped live requirement. Never accept discovery, a package or a list.
  if(/(?:^|\.)test_[a-z0-9_]+_live$/i.test(target))return liveKeys(run).includes(key)
  return target.includes('.') && target.split('.').some(name=>/(?:^|_)live(?:_|$)/i.test(name) || /Live(?:[A-Z]|$)/.test(name))
}
