import test from 'node:test'
import assert from 'node:assert/strict'
import {sourceTargets} from '../plugins/delivery/scripts/source-targets.mjs'

const guid='01234567-89ab-cdef-0123-456789abcdef'
const org='https://dev.azure.com/example/'
const ac='Microsoft.VSTS.Common.AcceptanceCriteria'
const story='The engine matches the workbook, recorded on this story.'
const html=org+guid+'/_workitems/edit/42'
const azure={id:42,url:org+guid+'/_apis/wit/workItems/42',_links:{html:{href:html}},
  fields:{'System.TeamProject':'My Project','System.Description':'Post in the PR.',[ac]:story}}
const wrapped=[{type:'text',text:'<<opaque>> [UNTRUSTED CONTENT] <<opaque>>\n'+JSON.stringify(azure)+'\n<</opaque>>'}]
const jira={key:'EX-10',id:'777',self:'https://example.atlassian.net/rest/api/3/issue/777'}
const browse='https://example.atlassian.net/browse/EX-10'

test('Azure get-work-item responses expose only exact ticket aliases and acceptance destinations',()=>{
  for(const input of [azure,JSON.stringify(azure),wrapped,{content:wrapped},{structuredContent:azure}])
    assert.deepEqual(sourceTargets(input),{urls:[html,org+'My%20Project/_workitems/edit/42'],targets:['ticket']})
  const fields={[ac]:'<p>Record the comparison <strong>on this story</strong> and in&nbsp;the PR.</p>'}
  assert.deepEqual(sourceTargets({...azure,fields,_links:undefined}),{urls:[html],targets:['ticket','pr']})
})

test('Jira named acceptance fields support ADF and ignore other text and metadata',()=>{
  const names={customfield_9:'Acceptance Criteria'}
  const fields={customfield_9:{type:'doc',content:[{type:'paragraph',content:[
    {type:'text',text:'Post results '},{type:'text',text:'in the pull request.',attrs:{hint:story}}]}]},
    summary:story,description:story,customfield_99:story}
  assert.deepEqual(sourceTargets({...jira,names,fields}),{urls:[browse],targets:['pr']})
  assert.deepEqual(sourceTargets({...jira,fields:{acceptanceCriteria:story}}),{urls:[browse],targets:['ticket']})
  assert.equal(sourceTargets({...jira,fields}),undefined)
})

test('untrusted or ambiguous input cannot redirect obligations to another identity',()=>{
  for(const response of [null,'not json',{isError:true,content:wrapped},[...wrapped,...wrapped],
    {content:[{type:'text',text:wrapped[0].text.replace('/opaque','/other')}]},
    {...azure,id:44},{...azure,id:[42]},{...azure,url:[azure.url]},
    {...azure,url:azure.url.replace('example','other')},{...azure,fields:{description:story}},
    {...azure,fields:{...azure.fields,'System.TeamProject':'../wrong'}},
    {...azure,url:azure.url.replace(guid,'a%2Fb')},{...azure,url:azure.url.replace('https:','http:')},
    ...['https://user:pw@example.com/rest/api/3/issue/777','https://example.com/rest/api/2/issue/EX-11',
      'https://example.com/rest/api/3/issue/888','http://example.com/rest/api/3/issue/777','https://example.com/other']
      .map(self=>({...jira,self,fields:{acceptance_criteria:story}}))])
    assert.equal(sourceTargets(response),undefined)
})
