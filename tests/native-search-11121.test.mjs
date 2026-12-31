import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdirSync} from 'node:fs'
import {fixture,session} from './delivery-fixture.mjs'

const cases=[
  ['ui-reviewer','src/{app/tasks/**/*.tsx,components/ui/{Tabs,Section,Dialog}.tsx}',
    '{src/app/tasks/**/*.tsx,src/components/ui/Tabs.tsx,src/components/ui/Section.tsx,src/components/ui/Dialog.tsx}'],
  ['data-reviewer','outputs/managed/{apis/*Send*/**,entities/Task/**,options/{state,type}.xml}',
    '{outputs/managed/apis/*Send*/**,outputs/managed/entities/Task/**,outputs/managed/options/state.xml,outputs/managed/options/type.xml}']
]

for(const kind of ['build-feature','fix-bug','review-pr']){
  test(kind+' flattens nested native filters on the first call and preserves Claude permissions',t=>{
    const review=kind==='review-pr'
    const {cwd,hook}=fixture(t,review?'fix-bug':kind)
    const session_id=review?'standalone':session
    if(review)hook('approval','',{}, {session_id,hook_event_name:'UserPromptSubmit',prompt:'/review-pr 4'})
    const path=join(cwd,'module')
    mkdirSync(path)
    for(const [role,nested,flat] of cases){
      const extra={session_id,agent_type:'delivery:'+role,agent_id:role}
      for(const permission_mode of ['auto','default']){
        const probe=(tool,input)=>hook('preflight',tool,input,{...extra,permission_mode})
        const glob=probe('Glob',{path,pattern:nested})
        assert.deepEqual(glob,{hookEventName:'PreToolUse',updatedInput:{path,pattern:flat}})
        const query={path,pattern:'example',output_mode:'content',head_limit:12,glob:nested}
        assert.deepEqual(probe('Grep',query),{hookEventName:'PreToolUse',updatedInput:{...query,glob:flat}})
        assert.deepEqual(probe('Glob',glob.updatedInput),{})
      }
    }
    const probe=(pattern,other={})=>hook('preflight','Glob',{path,pattern,...other},{session_id})
    assert.match(probe(cases[0][1],{path:join(path,'absent')}).permissionDecisionReason,/missing/)
    for(const pattern of ['{x,../{y,z}}','{x,/{y,z}}','{x,{y,}}','{x,{y,!z}}','{a,b}'.repeat(6)]){
      const denied=probe(pattern)
      assert.equal(denied.permissionDecision,'deny')
      assert.equal(denied.updatedInput,undefined)
    }
    assert.deepEqual(hook('preflight','Glob',{pattern:cases[0][1]},{session_id:'outside'}),{})
  })
}
