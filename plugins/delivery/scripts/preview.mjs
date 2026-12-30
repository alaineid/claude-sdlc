// Reserve a loopback port among Delivery sessions. Never start project code,
// connect to a site, stop a server or remove a user's browser data.
import {randomBytes} from 'node:crypto'
import {createServer} from 'node:net'
import {homedir,tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {mkdirSync,mkdtempSync,lstatSync,readFileSync,writeFileSync,unlinkSync} from 'node:fs'
import {project,load,hash} from './store.mjs'
import {ready} from './lifecycle.mjs'

const leases=join(homedir(),'.claude','delivery-v1','preview-ports')
const lock=port=>join(leases,String(port))
const marker=(p,r)=>join(p.dir,r.id+'.preview')
function saved(p,r){
  const file=marker(p,r)
  const s=lstatSync(file,{throwIfNoEntry:false})
  if(!s)return
  if(!s.isFile())throw Error('Invalid preview marker.')
  const state=JSON.parse(readFileSync(file,'utf8'))
  if(state.session!==r.session || !Number.isInteger(state.port) || state.port<1024 || state.port>65535 ||
     !lstatSync(lock(state.port)).isFile() || !state.lease || readFileSync(lock(state.port),'utf8')!==hash(state.lease))
    throw Error('Preview owner differs. Never use or stop another session’s server.')
  return state
}
async function probe(port,host){
  const server=createServer(socket=>socket.destroy())
  try{
    await new Promise((ok,fail)=>server.once('error',fail).listen({host,port,exclusive:true},ok))
    return server.address().port
  }finally{
    if(server.listening)await new Promise(resolve=>server.close(resolve))
  }
}

export function browserBrief(p,r){
  const state=saved(p,r)
  if(!state?.smoke || state.round!==(r.round??0) || state.candidate!==r.candidate?.token)
    throw Error('First confirm one rendered smoke check for this round and exact origin. No parallel browser scenarios yet.')
  return 'Use only the smoke-checked origin '+state.origin+'. Use a separate clean browser context. Never reuse a live profile, change ports or stop another session.'
}

async function main(id,session,op,...args){
  const p=project(process.cwd()),r=load(p,id)
  if(session!==r.session || !['build-feature','fix-bug'].includes(r.kind))throw Error('Use the owning implementation session.')
  const file=marker(p,r),state=saved(p,r)
  if(op==='release' && state && args.length===1 && args[0]===state.origin){
    unlinkSync(file)
    unlinkSync(lock(state.port))
    return {released:state.origin,profile:state.profile,notice:'Only the reservation was released. Clean up your own temporary profile after closing it.'}
  }
  if(r.phase==='complete' || r.verification?.hold)throw Error('Preview unavailable on a completed or held run.')
  ready(r)
  if(op==='plan'){
    if(state)throw Error('A preview is already reserved at '+state.origin+'. Reuse it or release your own reservation first.')
    const [value='auto',host='127.0.0.1',mode='local']=args
    if(args.length>3 || !['127.0.0.1','localhost'].includes(host) || !['local','mock'].includes(mode) ||
       !(value==='auto'||(/^\d{4,5}$/.test(value) && +value>=1024 && +value<=65535)))
      throw Error('Use plan [auto|fixed-port] [127.0.0.1|localhost] [local|mock].')
    mkdirSync(leases,{recursive:true,mode:0o700})
    for(let attempt=0;attempt<6;attempt++){
      let port
      try{
        port=await probe(value==='auto'?0:+value,'127.0.0.1')
        if(host==='localhost'){
          try{await probe(port,'::1')}catch(e){if(!['EADDRNOTAVAIL','EAFNOSUPPORT'].includes(e.code))throw e}
        }
        const lease=randomBytes(16).toString('hex')
        writeFileSync(lock(port),hash(lease),{flag:'wx',mode:0o600})
        let next
        try{
          const profile=mkdtempSync(join(tmpdir(),'delivery-'+id+'-'))
          next={port,origin:'http://'+host+':'+port,profile,mode,session}
          writeFileSync(file,JSON.stringify({...next,lease}),{flag:'wx',mode:0o600})
        }catch(e){unlinkSync(lock(port));throw e}
        return {...next,smoke:false,notice:'Bind this exact port in strict mode. Verify the origin, page marker and any mock fixture before parallel scenarios.'}
      }catch(e){
        if(!['EADDRINUSE','EEXIST'].includes(e.code))throw e
        if(value!=='auto')break
      }
    }
    throw Error('Preview port busy. Do not stop another server. Wait for this origin if fixed, otherwise use auto.')
  }
  if(op==='smoke' && state){
    const [origin,mode,evidence]=args
    if(args.length!==3 || origin!==state.origin || mode!==(state.mode==='mock'?'mock-ready':'rendered') ||
       !evidence?.trim() || evidence.length>400)throw Error('Confirm the exact origin, rendered page and required mock response with a short observation.')
    const next={...state,smoke:hash(evidence),round:r.round??0,candidate:r.candidate?.token}
    writeFileSync(file,JSON.stringify(next),{mode:0o600})
    return {origin,smoke:true,notice:'Coordinator observation only. Required checks and tester signoff still apply.'}
  }
  throw Error('Use plan, smoke or release with the matching origin.')
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  try{console.log(JSON.stringify(await main(...process.argv.slice(2))))}
  catch(e){console.error(e.message);process.exitCode=1}
}
