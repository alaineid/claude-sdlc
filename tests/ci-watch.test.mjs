import './github-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {observeCI,watchCI,azureEvidence} from '../plugins/delivery/scripts/ci-watch.mjs'

const head='a'.repeat(40),merge='b'.repeat(40)
const gh={host:'github',url:'https://github.com/sample-user/example/pull/29',base:'main',head}
const az={host:'azure',url:'https://dev.azure.com/acme/Board%20One/_git/example/pullrequest/4',base:'dev',head}
const run=(pr,suites=['Unit'])=>({scope:'default',phase:'ci-pending',kind:'fix-bug',root:'/tmp/sample',ci:{suites},pr})
const githubRemote='git@github.com:sample-user/example.git'
const azureRemote='git@ssh.dev.azure.com-work:v3/acme/Board%20One/example'
const success={name:'Unit',status:'COMPLETED',conclusion:'SUCCESS'}
const item={url:gh.url,state:'OPEN',isDraft:false,baseRefName:'main',headRefOid:head,statusCheckRollup:[success]}
const github=(patch={},suites,remote=githubRemote)=>observeCI(run(gh,suites),'fix-bug',gh.url,remote,()=>({...item,...patch}))

test('CI watches only the linked pending PR with exact checkout, URL and nonempty suite list',()=>{
  const state=run(gh)
  const check=(patch,remote=githubRemote,url=gh.url)=>observeCI({...state,...patch},'fix-bug',url,remote,()=>assert.fail('no provider query expected'))
  for(const patch of [{scope:'local'},{kind:'build-feature'},{phase:'review'},{phase:'complete'},{ci:{suites:[]}},{ci:{suites:['Unit','Unit']}},{pr:null}])
    assert.throws(()=>check(patch),/Cannot verify/)
  assert.throws(()=>check({},githubRemote+'wrong'),/Cannot verify/)
  assert.throws(()=>check({},githubRemote,az.url),/Cannot verify/)
})

test('GitHub uses the correct account wrapper and only the ready PR head rollup',()=>{
  for(const [remote,wrapper] of [[githubRemote,'ghp'],[githubRemote.replace('github.com','github-work'),'ghw']]){
    const result=observeCI(run(gh,['Unit','Lint']),'fix-bug',gh.url,remote,(cmd,args)=>{
      assert.equal(cmd,wrapper)
      assert.deepEqual(args.slice(0,5),['pr','view','29','--repo','github.com/sample-user/example'])
      return {...item,statusCheckRollup:[success,{context:'Lint',state:'SUCCESS'}]}
    })
    assert.equal(result.status,'PASS')
    assert.deepEqual(result.suites.map(c=>c.name),['Unit','Lint'])
    assert.ok(result.suites.every(c=>c.reference.includes(head)))
  }
  for(const patch of [{url:gh.url+'1'},{state:'CLOSED'},{isDraft:true},{baseRefName:'dev'},{headRefOid:merge},{statusCheckRollup:[{...success,headSha:merge}]}])
    assert.throws(()=>github(patch),/Cannot verify/)
  for(const jobs of [[],[success,success],[{...success,conclusion:'SKIPPED'}],[{...success,conclusion:'NEUTRAL'}],[{...success,status:'QUEUED'}],[{...success,name:'unit'}]])
    assert.equal(github({statusCheckRollup:jobs}).status,'PENDING')
  assert.equal(github({},['Unit','Other']).status,'PENDING')
  assert.equal(github({statusCheckRollup:[{...success,conclusion:'FAILURE'}]}).status,'FAIL')
})

function azure({pr={},again={},build={},policy={},remote=azureRemote,policies,infra={}}={}){
  let count=0
  return observeCI(run(az),'fix-bug',az.url,remote,(cmd,args)=>{
    assert.equal(cmd,'az')
    assert.ok(args.includes('https://dev.azure.com/acme'))
    if(args.slice(0,3).join(' ')==='repos pr show'){
      assert.equal(args[4],'4')
      return {pullRequestId:4,status:'active',isDraft:false,targetRefName:'refs/heads/dev',mergeStatus:'succeeded',
        lastMergeSourceCommit:{commitId:head},lastMergeCommit:{commitId:merge},repository:{name:'example',project:{name:'Board One'}},...pr,...(count++?again:{})}
    }
    if(args.slice(0,4).join(' ')==='repos pr policy list'){
      assert.equal(args[5],'4')
      return policies??[{configuration:{isEnabled:true,settings:{buildDefinitionId:7}},context:{buildId:42},status:'approved',...policy}]
    }
    if(args[4]==='43')return {id:43,definition:{id:8,name:'Infra'},repository:{name:'example'},project:{name:'Board One'},
      reason:'pullRequest',sourceBranch:'refs/pull/4/merge',sourceVersion:merge,status:'completed',result:'succeeded',...infra}
    assert.deepEqual(args.slice(0,7),['pipelines','build','show','--id','42','--project','Board One'])
    return {id:42,definition:{id:7,name:'Unit'},repository:{name:'example'},project:{name:'Board One'},reason:'pullRequest',
      sourceBranch:'refs/pull/4/merge',sourceVersion:merge,status:'completed',result:'succeeded',...build}
  })
}

test('Azure follows only the PR policy build of the same live merge and source revision',()=>{
  assert.equal(azure().status,'PASS')
  assert.equal(azure().suites[0].reference,'https://dev.azure.com/acme/Board%20One/_build/results?buildId=42')
  assert.equal(azure({build:{result:'failed'}}).status,'FAIL')
  for(const opts of [{policy:{status:'running'}},{policies:[]},{pr:{mergeStatus:'queued'}},{build:{sourceVersion:head}},
      {build:{triggerInfo:{'pr.sourceSha':merge}}},{build:{status:'inProgress'}},{build:{definition:{id:7,name:'Other'}}}])
    assert.equal(azure(opts).status,'PENDING')
  for(const opts of [{pr:{status:'abandoned'}},{pr:{isDraft:true}},{pr:{lastMergeSourceCommit:{commitId:merge}}},
      {again:{lastMergeSourceCommit:{commitId:merge}}},{again:{lastMergeCommit:{commitId:head}}},
      {remote:azureRemote.replace('acme','other')},{build:{sourceBranch:'refs/pull/40/merge'}},{build:{reason:'manual'}},
      {build:{repository:{name:'other'}}},{build:{definition:{id:17,name:'Unit'}}},{policy:{context:{buildId:'--help'}}}])
    assert.throws(()=>azure(opts),/Cannot verify/)
})

test('Azure includes all applicable blocking build policies, even if the project watcher only named one',()=>{
  const required=(buildDefinitionId,buildId)=>({configuration:{isEnabled:true,isBlocking:true,settings:{buildDefinitionId}},
    context:{buildId},status:'approved'})
  const policies=[required(7,42),required(8,43)]
  const all=azure({policies})
  assert.equal(all.status,'PASS')
  assert.deepEqual(all.additionalRequired,['Infra'])
  assert.deepEqual(all.suites.map(s=>s.buildId),['42','43'])
  assert.equal(azure({policies,infra:{result:'failed'}}).status,'FAIL')
  assert.equal(azure({policies,infra:{sourceVersion:head}}).status,'PENDING')
  assert.equal(azure({policies:[policies[0],required(8)]}).status,'PENDING')
  for(const patch of [{isBlocking:false},{isEnabled:false}]){
    const extra={...policies[1],configuration:{...policies[1].configuration,...patch}}
    assert.equal(azure({policies:[policies[0],extra],infra:{result:'failed'}}).status,'PASS')
  }
  assert.equal(azure({policies:[policies[0],{...required(8),status:'notApplicable'}]}).status,'PASS')
})

test('CI watcher stops at the first failure or pass and times out as pending',async()=>{
  for(const status of ['FAIL','PASS','PENDING']){
    let n=0
    const result=await watchCI(()=>({status:++n===1?'PENDING':status}),ms=>assert.equal(ms,30000))
    assert.equal(result.status,status)
    assert.equal(n,status==='PENDING'?121:2)
  }
})

for(const kind of ['build-feature','fix-bug'])test(kind+' Azure evidence uses existing policy builds and a scoped read of published test runs',()=>{
  const state={...run(az),kind}
  const observed=azure()
  let count=0
  const provider=(cmd,args)=>{
    count++
    assert.equal(cmd,'az')
    assert.deepEqual(args.slice(0,3),['rest','--method','get'])
    const url=new URL(args[args.indexOf('--url')+1])
    assert.equal(url.origin+url.pathname,'https://dev.azure.com/acme/Board%20One/_apis/test/runs')
    assert.equal(url.searchParams.get('buildUri'),'vstfs:///Build/Build/42')
    assert.equal(url.searchParams.get('includeRunDetails'),'true')
    assert.equal(url.searchParams.get('api-version'),'7.1')
    return {count:1,value:[{id:18,build:{id:42},name:'Tests',state:'Completed',totalTests:22,passedTests:22,secret:'never print'}]}
  }
  const info=azureEvidence(state,observed,provider)
  assert.equal(count,1)
  assert.equal(info.suites[0].testRuns[0].id,18)
  assert.ok(!JSON.stringify(info).includes('never print'))
  assert.ok(!observed.suites[0].testRuns)
  for(const bad of [{head:merge},{status:'PENDING'},{url:gh.url},{suites:[{name:'Unit',buildId:'abc',status:'PASS'}]}])
    assert.throws(()=>azureEvidence(state,{...observed,...bad},provider))
  assert.equal(count,1)
  for(const bad of [{count:1,value:[{id:1,build:{id:43}}]},{count:1,value:[{id:1}]},{count:2,value:[]},{}])
    assert.throws(()=>azureEvidence(state,observed,()=>bad))
  const empty=azureEvidence(state,observed,()=>({count:0,value:[]}))
  assert.deepEqual(empty.suites[0].testRuns,[])
})
