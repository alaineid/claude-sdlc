import test from 'node:test'
import assert from 'node:assert/strict'
import * as acceptance from '../plugins/delivery/scripts/acceptance.mjs'

const {recordAcceptance,recordReceipt,pendingReceipts,requireReceipts,liveKeys}=acceptance
const ticket='https://dev.azure.com/example/Project/_workitems/edit/42'
const issue='https://example.atlassian.net/browse/EX-10'
const pr='https://github.com/example/repo/pull/5'
const linked={url:pr,head:'a'.repeat(40)}
const match='The engine matches the workbook, recorded on this story.'
const observed='The approved exception excludes the obsolete window.'
const run=()=>({workflowVersion:7,scope:'default',criteria:['engine','checks'],ticketScope:[ticket,issue],
  candidate:{token:'candidate'},round:1,tickets:[{url:ticket,access:'read-only'}]})

test('a PR description cannot replace an observation required on this story',()=>{
  const r=run()
  r.pr=linked
  const row='R1|check|'+match
  assert.equal(recordAcceptance(r,ticket,[row]),true)
  assert.equal(recordAcceptance(r,ticket,[row]),false)
  assert.deepEqual(pendingReceipts(r),[{key:'R1',destination:'ticket',url:ticket,condition:match}])
  for(const [key,url] of [['R1',pr],['R1',issue],['R2',ticket],['R1',ticket+'1'],['R1',ticket+'?a=b']])
    assert.throws(()=>recordReceipt(r,key,url,'description',observed))
  assert.throws(()=>requireReceipts(r),/R1.*ticket/i)
  const proof=recordReceipt(r,'R1',ticket,'comment 123',observed)
  assert.equal(proof.reference,'comment 123')
  assert.equal(proof.url,ticket)
  assert.equal(r.tickets[0].access,'read-only')
  assert.deepEqual(pendingReceipts(JSON.parse(JSON.stringify(r))),[])
  requireReceipts(r)
  r.candidate.token='changed'
  assert.throws(()=>requireReceipts(r))
})

test('a negative outcome can still require documentation, without requiring a second or forbidden destination',()=>{
  const r=run()
  recordAcceptance(r,ticket,['R1|check|No deadline applies, recorded on this story, not in the PR.',
    'R2|check|This must not be posted to this issue.'])
  assert.deepEqual(pendingReceipts(r).map(({key,destination})=>[key,destination]),[['R1','ticket']])
})

test('mixed conditions remain independent by key, destination and live proof',()=>{
  const r=run()
  r.pr=linked
  recordAcceptance(r,issue,['R1,R2|live|Record the results on the issue and in the pull request.'])
  recordAcceptance(r,ticket,['R2|ticket|Confirm the comparison'])
  assert.deepEqual(liveKeys(r),['R1','R2'])
  assert.equal(pendingReceipts(r).length,5)
  recordReceipt(r,'R2',issue,'field Acceptance Criteria',observed)
  recordReceipt(r,'R2',pr,'description',observed)
  assert.throws(()=>requireReceipts(r),/R2.*ticket/i)
  recordReceipt(r,'R2',ticket,'revision 18',observed)
  assert.throws(()=>requireReceipts(r),/R1/)
  r.deferrals={R1:{status:'approved'}}
  requireReceipts(r)
  r.pr={...linked,head:'b'.repeat(40)}
  assert.throws(()=>requireReceipts(r),/R2.*pr/i)
})

test('a non-CI workflow can finish before link, then requires the linked PR receipt',()=>{
  const r=run()
  recordAcceptance(r,'request',['R1|pr|Document the comparison'])
  assert.equal(pendingReceipts(r)[0].destination,'pr')
  assert.throws(()=>recordReceipt(r,'R1',pr,'description',observed))
  requireReceipts(r)
  r.pr=linked
  assert.throws(()=>requireReceipts(r),/R1.*pr/i)
  recordReceipt(r,'R1',pr,'description',observed)
  requireReceipts(r)
  recordAcceptance(r,'request',['R1|check|Include the test results in the PR description'])
  assert.throws(()=>requireReceipts(r))
  recordReceipt(r,'R1',pr,'thread 14','The comparison and test results were listed together.')
  requireReceipts(r)
  r.round++
  assert.throws(()=>requireReceipts(r))
})

test('receipt evidence must be concrete, bounded and current',()=>{
  const r=run()
  recordAcceptance(r,ticket,['R1|ticket|Confirm the comparison'])
  for(const [ref,summary] of [['comment',observed],['PR description',observed],[pr,observed],
    ['thread 7',observed],['comment 1','PASS'],['comment 1',pr],['comment 1','not posted'],['comment 1','pending'],
    ['comment 1','x'.repeat(600)],['revision 5','outcome\nother data'],['description','']])
    assert.throws(()=>recordReceipt(r,'R1',ticket,ref,summary))
  delete r.candidate
  assert.throws(()=>recordReceipt(r,'R1',ticket,'description',observed))
  assert.throws(()=>requireReceipts(r))
})

test('only clear destinations create obligations and a request must identify a single ticket',()=>{
  const r=run()
  recordAcceptance(r,issue,['R1|check|The new record appears in the issue list.',
    'R1|check|The decision was recorded in README.', 'R1|check|Do not post to this ticket.',
    'R2|check|The issue is linked to the PR.'])
  assert.deepEqual(pendingReceipts(r),[])
  assert.throws(()=>recordAcceptance(r,'request',['R1|ticket|Comparison']))
  r.ticketScope=[issue]
  recordAcceptance(r,'request',['R2|check|Attach the results to this work item.'])
  assert.equal(pendingReceipts(r)[0].url,issue)
  r.scope='local'
  recordAcceptance(r,'request',['R1|pr|Document outcome'])
  assert.deepEqual(pendingReceipts(r),[])
  assert.throws(()=>recordReceipt(r,'R2',issue,'comment 5',observed))
  requireReceipts(r)
})
