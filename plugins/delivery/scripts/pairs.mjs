// Optional helper for unordered, symmetric comparisons in an approved local harness.
// Keys must represent every per-row input that can change. Never infer the proof.
export function planPairs(before,after,proof={}) {
  if(!Array.isArray(before)||!Array.isArray(after))throw Error('Expected arrays of comparison keys')
  if(before.length!==after.length){
    return {mode:'full',reason:'Row counts differ. Compare each entire dataset separately.',
      total:null,selected:null,pairs(){throw Error('Unaligned datasets require separate full scans')}}
  }
  const n=before.length
  const total=n*(n-1)/2
  if(!Number.isSafeInteger(total))throw Error('Too many pairs for an exact count')
  let focused=proof.independent===true && proof.unchangedScoring===true &&
    proof.stableRows===true && !proof.requiredFull
  const changed=new Set()
  for(let i=0;focused && i<n;i++){
    if(typeof before[i]!=='string'||typeof after[i]!=='string')focused=false
    else if(before[i]!==after[i])changed.add(i)
  }
  const same=n-changed.size
  const selected=focused?total-same*(same-1)/2:total
  function* pairs(){
    if(!focused){
      for(let i=0;i<n;i++)for(let j=i+1;j<n;j++)yield [i,j]
      return
    }
    // Visit only rows with a changed key. Emit changed/changed pairs once.
    for(const i of changed)for(let j=0;j<n;j++){
      if(i<j)yield [i,j]
      else if(j<i && !changed.has(j))yield [j,i]
    }
  }
  return {mode:focused?'focused':'full',total,selected,pairs}
}
