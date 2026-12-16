import {fork} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {merkle,Timestamp,SyncRequestSchema,SyncResponseSchema,MessageSchema,fromBinary,toBinary,create} from '@actual-app/crdt';
import {createHash} from 'node:crypto';
import {bounded,readOnlySync,readSync} from './gateway.mjs';
export const STALE='Budget stale/unavailable: server freshness could not be verified; no financial data returned';
export function historyProof(db){
  let trie=merkle.emptyTrie();
  const digest=createHash('sha256');
  const rows=db.prepare('SELECT timestamp,dataset,row,column,value FROM messages_crdt ORDER BY timestamp').all();
  const timestamps=new Set();
  for(const row of rows){if(timestamps.has(row.timestamp))throw Error('duplicate_timestamp');timestamps.add(row.timestamp);trie=merkle.insert(trie,Timestamp.parse(row.timestamp));digest.update(JSON.stringify(row));}
  return {trie,rows,digest:digest.digest('hex')};
}
// Rebuild only disposable snapshot metadata, just as Actual's sync-repair does.
// Never adopt the server's hash: it must be independently derived from history.
export function rebuildSnapshotClock(db){
  const proof=historyProof(db),rows=db.prepare('SELECT clock FROM messages_clock').all();
  if(rows.length!==1)throw Error('snapshot_clock');
  const clock=JSON.parse(rows[0].clock);if(!Timestamp.parse(clock.timestamp))throw Error('snapshot_timestamp');
  clock.merkle=proof.trie;
  db.prepare('UPDATE messages_clock SET clock=?').run(JSON.stringify(clock));
  return proof;
}
export function pullTransport(cfg,fileId,nativeFetch=fetch){
  let enabled=false,last=null;const received=new Map();let pulls=0;
  return {
    enable(){enabled=true},disable(){enabled=false},
    get last(){return last},get pulls(){return pulls},
    async fetch(url,options={}){
      if(String(url)!==cfg.gateway+'/sync/sync')return nativeFetch(url,options);
      if(!enabled||options.method!=='POST')throw Error('automatic_sync_forbidden');
      // Build a download-only request, independently validated again at egress.
      // The SDK's local history is never sent to the financial server.
      const input=Buffer.from(options.body);readOnlySync(input); // strict wire validation
      const request=fromBinary(SyncRequestSchema,input);
      if(request.fileId!==fileId||request.groupId!==cfg.syncId||request.keyId)throw Error('sync_scope');
      const body=Buffer.from(toBinary(SyncRequestSchema,create(SyncRequestSchema,{fileId,groupId:cfg.syncId,since:request.since})));
      readSync(body,cfg,fileId);
      const response=await nativeFetch(url,{...options,body});
      if(!response.ok)throw Error('sync_unavailable');
      const data=await bounded(response.body,4194304);
      const decoded=fromBinary(SyncResponseSchema,data),tree=JSON.parse(decoded.merkle);
      if(!Number.isInteger(tree.hash))throw Error('server_version_missing');
      for(const envelope of decoded.messages){
        if(envelope.isEncrypted)throw Error('encrypted_delta_unsupported');
        if(!Timestamp.parse(envelope.timestamp))throw Error('delta_timestamp');
        const message=fromBinary(MessageSchema,envelope.content);
        const row={timestamp:envelope.timestamp,dataset:message.dataset,row:message.row,column:message.column,value:message.value};
        if(received.has(row.timestamp)&&JSON.stringify(received.get(row.timestamp))!==JSON.stringify(row))throw Error('server_history_conflict');
        received.set(row.timestamp,row);
      }
      last={tree,observed_at:new Date().toISOString()};pulls++;
      return new Response(data,{status:response.status,headers:response.headers});
    },
    verify(db){
      if(!last||!pulls)throw Error('server_proof_missing');
      const proof=historyProof(db),clock=JSON.parse(db.prepare('SELECT clock FROM messages_clock').get().clock);
      if(merkle.diff(proof.trie,last.tree)!==null||merkle.diff(clock.merkle,last.tree)!==null)throw Error('stale_history');
      const local=new Map(proof.rows.map(row=>[row.timestamp,row]));
      for(const [timestamp,row] of received)if(JSON.stringify(local.get(timestamp))!==JSON.stringify(row))throw Error('delta_not_applied');
      return {status:'verified',source_version:{kind:'actual-crdt-merkle',hash:last.tree.hash},server_response_observed_at:last.observed_at,server_delta_messages_applied:received.size,history_messages:proof.rows.length,pulls,history_digest:proof.digest};
    }
  };
}
// A lock spans refresh + query + proof. A deadline kills the whole SDK process;
// timed-out work cannot continue in the background or release a partial result.
export function isolatedReader({timeoutMs=15000,workerUrl=new URL('./read-worker.mjs',import.meta.url),spawn=fork}={}){
  let tail=Promise.resolve();
  return (cfg,name,args)=>{
    const deadline=Date.now()+timeoutMs;
    const operation=tail.then(async()=>{
      const remaining=deadline-Date.now();if(remaining<=0)throw Error(STALE);
      const workDir=await mkdtemp('/cache/verified-read-');
      try{return await new Promise((resolve,reject)=>{
        let child;try{child=spawn(workerUrl,[],{stdio:['ignore','ignore','ignore','ipc'],serialization:'json',execArgv:[]})}catch{reject(Error(STALE));return}
        let result,error=Error(STALE),settled=false;
        const timer=setTimeout(()=>{error=Error(STALE);result=undefined;child.kill('SIGKILL')},remaining);
        const finish=()=>{if(settled)return;settled=true;clearTimeout(timer);if(error)reject(error);else resolve(result)};
        child.once('error',finish);
        child.once('exit',finish);
        child.once('message',m=>{if(m.ok){result=m.result;error=null}else error=Object.assign(Error(STALE),{stage:m.stage});child.kill('SIGKILL')});
        child.send({cfg,name,args,workDir});
      })}finally{await rm(workDir,{recursive:true,force:true})}
    });
    tail=operation.catch(()=>{});return operation;
  };
}
