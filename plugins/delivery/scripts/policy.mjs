// Classification belongs to the coordinator, never to untrusted ticket text.
export const specialists = {
  security: 'security-reviewer',
  data: 'data-reviewer',
  api: 'compatibility-reviewer',
  concurrency: 'correctness-reviewer',
  ui: 'ui-reviewer',
  performance: 'performance-reviewer'
}
export function plan(tier, domains) {
  if (!['simple','standard','complex'].includes(tier)) throw Error('Invalid tier')
  const keys = domains === 'none' ? [] : [...new Set(domains.split(','))]
  if (keys.some(key => !Object.hasOwn(specialists, key))) throw Error('Invalid domain')
  if (keys.length && tier === 'simple') tier = 'standard'
  return {
    tier, domains: keys.join(',') || 'none',
    required: ['reviewer','tester',...keys.map(key => specialists[key])]
  }
}

// Each discovery worker owns one question. Timing remains advisory and shared.
export const discoveryRoles=['analyst','architect','diagnostician']
export function discoveryLimits(tier){
  const handBackAfter={simple:16,standard:24,complex:32}[tier]
  if(handBackAfter)return {promptChars:2400,coordinatorSearches:handBackAfter/2,focusAfter:handBackAfter/2,handBackAfter}
}

// Positive, bounded signals from the coordinator's sanitized requirements.
// They can add review coverage only. File exports and existing callers alone
// do not imply a new programming contract.
export function newPublicAPI(criteria){
  return criteria.some(item=>item.split(/[.!?\n]\s+/).some(part=>{
    const action=/\b(?:add|create|introduce|expose|implement|new)\b.{0,96}?\b(?:public (?:api|endpoint|interface|function|method|class)|library export|exported (?:function|method|class))\b/i.exec(part)
    const signature=/\b(?:export(?:ed)? (?:function |class |const )?[\w$]+\s*\(|[\w$]+\([^()]{0,140}\)\s+(?:is )?exported from\b)/i.exec(part)
    const hit=action??signature
    return !!hit && !/\b(?:no|without|avoid|never|not|unchanged|existing)\b/i.test(part.slice(0,hit.index+hit[0].length))
  }))
}

export function classify(run,criteria,design=false){
  const areas=run.domains==='none'?[]:run.domains.split(',')
  const api=run.kind==='build-feature' && newPublicAPI(criteria)
  if(api && !areas.includes('api'))areas.push('api')
  Object.assign(run,plan(design && run.tier==='simple'?'standard':run.tier,areas.join(',')||'none'))
  return design || api
}

// An advisory hint before the coordinator commits to a tier. Never remove a
// selected specialist or override design, contract or risk decisions.
export function complexityAdvice(criteria){
  const text=criteria.join('\n')
  if(!/\bO\(\s*(?:1|log\s+n|n(?:\s*log\s+n)?)\s*\)/i.test(text) || newPublicAPI(criteria))return
  if(/\b(?:latency|p\d{2,3}|throughput|SLA|SLO|hot[- ]?path|capacity|scal\w*|unbounded|quadratic|regressions? in (?:time|speed)|benchmark\w*|optim[izs]\w*|performance|slow\w*|memory|allocations?|timeouts?|milliseconds?|concurren\w*|million\w*|requests per|load test|speed[- ]?up)\b|\d\s*(?:ms|ns|ops\/s|GB|MB)\b/i.test(text))return
  return 'For a bounded internal change with a settled approach and no material risk, use simple / none for implementation. Check a routine Big O bound in general review. Escalate real performance risks and retain explicit review requests.'
}
