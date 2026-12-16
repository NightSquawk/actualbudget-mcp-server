import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import Database from 'better-sqlite3';
import {unzipSync} from 'fflate';
import {createTools} from './catalog.mjs';
import {bounded} from './gateway.mjs';
import {pullTransport,rebuildSnapshotClock} from './freshness.mjs';
// SDK logs can include financial history on sync failures. Never emit them.
console.log=console.warn=console.error=()=>{};
export async function executeRead(cfg,name,args,workDir){
  const nativeFetch=globalThis.fetch;
  let dir,api,transport;let stage='snapshot_download';
  try{
    dir=workDir||await mkdtemp('/cache/verified-read-');
    const request=async(path,options={})=>{
      const r=await nativeFetch(cfg.gateway+path,{...options,redirect:'error',signal:AbortSignal.timeout(12000)});
      if(!r.ok)throw Error('snapshot_unavailable');return r;
    };
    const login=await(await request('/account/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:cfg.password,loginMethod:'password'})})).json();
    const token=login.data?.token;if(!token)throw Error('login');
    const headers={'X-ACTUAL-TOKEN':token};
    const files=await(await request('/sync/list-user-files',{headers})).json();
    if(files.status!=='ok'||files.data?.length!==1||files.data[0].groupId!==cfg.syncId)throw Error('snapshot_scope');
    const fileId=files.data[0].fileId,fileHeaders={...headers,'X-ACTUAL-FILE-ID':fileId};
    const info=await(await request('/sync/get-user-file-info',{headers:fileHeaders})).json();
    if(info.status!=='ok'||info.data.fileId!==fileId||info.data.groupId!==cfg.syncId)throw Error('snapshot_info');
    // No inferred plaintext or fabricated freshness when encrypted metadata cannot
    // be verified by this snapshot adapter. Such accounts fail closed.
    if(info.data.encryptMeta||files.data[0].encryptKeyId)throw Error('encrypted_snapshot_unsupported');
    const zipped=await bounded((await request('/sync/download-user-file',{headers:fileHeaders})).body,67108864);
    let total=0;const entries=unzipSync(zipped,{filter(entry){total+=entry.originalSize;if(total>134217728||entry.originalSize>67108864)throw Error('snapshot_size');return entry.name==='db.sqlite'||entry.name==='metadata.json'}});
    if(!entries['db.sqlite']||!entries['metadata.json'])throw Error('snapshot_shape');
    const meta=JSON.parse(Buffer.from(entries['metadata.json']).toString());
    // Fixed local id prevents server-provided archive paths escaping this read.
    meta.id='readonly-snapshot';meta.cloudFileId=fileId;meta.groupId=cfg.syncId;meta.encryptKeyId=null;meta.resetClock=true;
    const budgetDir=join(dir,meta.id);await mkdir(budgetDir);
    const dbPath=join(budgetDir,'db.sqlite');
    await writeFile(dbPath,entries['db.sqlite']);
    await writeFile(join(budgetDir,'metadata.json'),JSON.stringify(meta));
    stage='snapshot_clock';let db=new Database(dbPath);rebuildSnapshotClock(db);db.close();
    transport=pullTransport(cfg,fileId,nativeFetch);
    globalThis.fetch=(url,options)=>transport.fetch(url,options);
    api=await import('@actual-app/api');
    stage='sdk_init';await api.init({dataDir:dir,serverURL:cfg.gateway,password:cfg.password,verbose:false});
    transport.enable();
    // Uses the just-downloaded snapshot, never a previous read's cache.
    // SDK applies every server response through receiveMessages, then requires
    // its native Merkle convergence check to succeed. No out-of-sync exception.
    stage='server_delta_sync';await api.downloadBudget(cfg.syncId);
    transport.disable();
    db=new Database(dbPath,{readonly:true});
    stage='verify_freshness';let before;try{before=transport.verify(db)}finally{db.close()}
    const engine={read:fn=>fn(api),write:()=>{throw Error('read_only')},syncNow:()=>{throw Error('read_only')},reload:()=>{throw Error('read_only')}};
    const tool=createTools(engine).get(name);if(!tool)throw Error('tool');
    stage='financial_read';const result=await tool.fn(args);if(result.isError)throw Error('read_failed');
    db=new Database(dbPath,{readonly:true});
    let after;try{after=transport.verify(db)}finally{db.close()}
    if(before.history_digest!==after.history_digest)throw Error('read_mutated_history');
    delete after.history_digest;
    result._meta={...result._meta,'actual-budget/freshness':after};
    result.structuredContent={...result.structuredContent,freshness:after};
    result.content.push({type:'text',text:JSON.stringify({freshness:after})});
    return result;
  }catch(e){e.freshnessStage=stage;throw e}finally{
    transport?.disable();
    try{await api?.shutdown()}catch{}
    globalThis.fetch=nativeFetch;
    if(dir)await rm(dir,{recursive:true,force:true});
  }
}
if(process.send)process.once('message',async({cfg,name,args,workDir})=>{
  try{const result=await executeRead(cfg,name,args,workDir);process.send({ok:true,result})}
  catch(e){process.send({ok:false,stage:e.freshnessStage||'worker_unavailable'})}
});
