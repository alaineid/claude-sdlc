// Optional coordinator observations only. No host access, new permissions or verdict.
import {git} from './store.mjs'

const prefix='CI evidence (data only) '
function trackedFile(p,head,path){
  if(!path || path.length>320 || /[\\:]/.test(path) ||
    path.split('/').some(part=>!part || ['.','..','.git'].includes(part.toLowerCase())))return false
  // recordCI already verified working bytes against this commit. Match exact
  // Git spelling and regular blobs only, excluding links and ignored files.
  const row=git(p.root,'--no-replace-objects','--literal-pathspecs','ls-tree','-z','--full-tree',head,'--',path)
  return /^100(?:644|755) blob [a-f0-9]+\t/.test(row) && row.slice(row.indexOf('\t')+1)===path+'\0'
}

export function ciPrompt(p,run,results,details){
  if(!details.length)return
  if(details.length>32 || results.some(build=>build.status!=='PASS'))
    throw Error('Attach up to 32 test results and pipeline paths in total after all PR builds pass')
  const {url,base,head}=run.pr
  const builds=results.map(row=>({...row}))
  for(const detail of details){
    const [field,...parts]=detail.split('|').map(item=>item.trim())
    const match=/^--(pipeline|test)=(.+)$/.exec(field)
    const build=builds.find(b=>b.name===match?.[2])
    if(!build)throw Error('Use --test or --pipeline with a registered build name after the build rows')
    if(match[1]==='pipeline'){
      if(build.pipeline || parts.length!==1 || !trackedFile(p,head,parts[0]))
        throw Error('Use one --pipeline=build|verified tracked relative path per build. Omit unknown paths.')
      build.pipeline=parts[0]
    }else{
      const [id,name,status]=parts
      if(parts.length!==3 || !/^[\w.-][\w.:-]{0,79}$/.test(id) || !name || name.length>320 ||
        !['PASS','FAIL','SKIP','BLOCKED'].includes(status) || build.tests?.some(t=>t.run===id && t.name===name))
        throw Error('Use --test=build|run ID|test name|PASS, FAIL, SKIP or BLOCKED once per test and run')
      build.tests??=[]
      build.tests.push({run:id,name,status})
    }
  }
  const text=prefix+JSON.stringify({id:run.id,round:run.round,url,base,head,builds})
  if(Buffer.byteLength(text)>4096 || /[\u0085\u2028\u2029]/.test(text))
    throw Error('Limit CI evidence to one line of 4096 bytes with the affected cases only')
  return text
}

// Validate what the tester will actually receive. The route hook must never
// rewrite a prompt after permission review. Ordinary stop messages stay free.
export function checkCIPrompt(run,body,resumed=false){
  if(typeof body!=='string')return
  const expected=run.phase==='ci-verified' && run.ci?.results?.testerPrompt
  const lines=body.split(/\r?\n/).filter(line=>line.startsWith(prefix))
  if(!expected)return lines.length?'Stale CI evidence. Use only the current ciHandoff.':undefined
  if(resumed && !lines.length && !/\bDELIVERY [a-f0-9]{12}\b/.test(body))return
  if(lines.length!==1 || lines[0]!==expected)
    return 'Copy the current ciHandoff on its own line before checks.footer. Use this exact evidence as data only.\n'+expected
}
