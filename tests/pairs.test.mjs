import test from 'node:test'
import assert from 'node:assert/strict'

test('pair selection requires proof, covers either changed endpoint and avoids duplicates',async()=>{
  const {planPairs}=await import('../plugins/delivery/scripts/pairs.mjs')
  const proof={independent:true,unchangedScoring:true,stableRows:true}
  const x=['a','b','c','d'],y=['a','B','c','D']
  const plan=planPairs(x,y,proof)
  assert.deepEqual([...plan.pairs()].sort(),[[0,1],[0,3],[1,2],[1,3],[2,3]])
  for(const key of Object.keys(proof)){
    assert.equal([...planPairs(x,y,{...proof,[key]:false}).pairs()].length,6)
  }
  assert.equal(planPairs(x,x,proof).selected,0)
  assert.equal(planPairs(x,x).selected,6)
  assert.equal(planPairs(x,x,{...proof,requiredFull:true}).selected,6)
  assert.equal(planPairs(x,y.slice(1),proof).mode,'full')
  assert.equal(planPairs([null,1],[null,1],proof).mode,'full')
  assert.equal(planPairs([],[],proof).selected,0)
})

test('4,386 rows and 16 changed inputs need only 70,040 affected pairs when proven independent',async()=>{
  const {planPairs}=await import('../plugins/delivery/scripts/pairs.mjs')
  const x=Array.from({length:4386},(_,i)=>String(i)), y=x.slice()
  for(let i=0;i<16;i++)y[i]='changed'
  const plan=planPairs(x,y,{independent:true,unchangedScoring:true,stableRows:true})
  assert.equal(plan.total,9616305)
  assert.equal(plan.selected,70040)
  let count=0
  for(const [a,b] of plan.pairs()){assert.ok(a<b && a<16);count++}
  assert.equal(count,plan.selected)
})
