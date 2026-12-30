// The tester and final sign-off must see the same reviewed revision.
// An empty policy list is valid only for an explicit deployment handoff.
export function verifiedResults({pr,ci,postChecks},head=pr?.head){
  if(!head || pr?.head!==head || ci?.results?.head!==head || !Array.isArray(ci.suites) ||
    !Array.isArray(ci.results.builds) || ci.results.builds.length!==ci.suites.length)return false
  if(!ci.suites.length)return ci.deploymentOnly===true && ci.results.deploymentOnly===true && !!ci.results.noRequiredBuilds && !!postChecks?.length
  return !ci.deploymentOnly && !ci.results.deploymentOnly &&
    ci.results.builds.every((b,i)=>b.name===ci.suites[i] && b.status==='PASS')
}
