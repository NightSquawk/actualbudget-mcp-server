import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import http from 'node:http';
import Database from 'better-sqlite3';
import {unzipSync} from 'fflate';
import {merkle,Timestamp,create,toBinary,fromBinary,SyncResponseSchema,SyncRequestSchema,MessageSchema,MessageEnvelopeSchema} from '@actual-app/crdt';
import {historyProof,rebuildSnapshotClock,pullTransport,isolatedReader,STALE} from './freshness.mjs';
import {createGateway,readSync} from './gateway.mjs';
const cfg={gateway:'http://fixture.invalid/private',syncId:'fixture-group'};
const fileId='fixture-file';
const request=toBinary(SyncRequestSchema,create(SyncRequestSchema,{fileId,groupId:cfg.syncId,since:'1970-01-01T00:00:00.000Z-0000-0000000000000000'}));
function dbFixture(){const db=new Database(':memory:');db.exec('CREATE TABLE messages_crdt(timestamp TEXT,dataset TEXT,row TEXT,column TEXT,value TEXT);CREATE TABLE messages_clock(id INTEGER,clock TEXT)');db.prepare('INSERT INTO messages_clock VALUES(1,?)').run(JSON.stringify({timestamp:'2026-11-13T00:00:00.000Z-0000-0000000000000001',merkle:{hash:123}}));return db}
test('rebuild snapshot clock from real history, not supplied server hash',()=>{const db=dbFixture();try{const p=rebuildSnapshotClock(db);assert.equal(p.trie.hash,0);assert.equal(JSON.parse(db.prepare('SELECT clock FROM messages_clock').get().clock).merkle.hash,0)}finally{db.close()}});
test('freshness missing, inconsistent clock/history, lost delta, malformed and failed responses fail closed',async()=>{
 const db=dbFixture();rebuildSnapshotClock(db);
 const make=tree=>pullTransport(cfg,fileId,async()=>new Response(toBinary(SyncResponseSchema,create(SyncResponseSchema,{merkle:JSON.stringify(tree)}))));
 try{
  const missing=make({hash:0});assert.throws(()=>missing.verify(db),/missing/);await assert.rejects(missing.fetch(cfg.gateway+'/sync/sync',{method:'POST',body:request}),/automatic/);
  missing.enable();await missing.fetch(cfg.gateway+'/sync/sync',{method:'POST',body:request});missing.disable();assert.equal(missing.verify(db).status,'verified');
  const deltaEnvelope=create(MessageEnvelopeSchema,{timestamp:'2026-11-13T00:00:00.000Z-0001-0000000000000001',content:toBinary(MessageSchema,create(MessageSchema,{dataset:'accounts',row:'fixture',column:'name',value:'S:new'}))});
  const lost=pullTransport(cfg,fileId,async()=>new Response(toBinary(SyncResponseSchema,create(SyncResponseSchema,{merkle:JSON.stringify({hash:0}),messages:[deltaEnvelope]}))));lost.enable();await lost.fetch(cfg.gateway+'/sync/sync',{method:'POST',body:request});assert.throws(()=>lost.verify(db),/delta_not_applied/);
  const stale=make({hash:999});stale.enable();await stale.fetch(cfg.gateway+'/sync/sync',{method:'POST',body:request});assert.throws(()=>stale.verify(db),/stale/);
  for(const response of [new Response('bad'),new Response('failure',{status:500})]){const p=pullTransport(cfg,fileId,async()=>response);p.enable();await assert.rejects(p.fetch(cfg.gateway+'/sync/sync',{method:'POST',body:request}))}
  const cross=pullTransport({...cfg,syncId:'another'},fileId);cross.enable();await assert.rejects(cross.fetch(cfg.gateway+'/sync/sync',{method:'POST',body:request}),/scope/);
 }finally{db.close()}
});
test('read lock serializes concurrency and kills timed-out work before next read',async()=>{
 let active=0,max=0,killed=0;const children=[];
 const spawn=()=>{active++;max=Math.max(max,active);const c=new EventEmitter();c.kill=()=>{active--;killed++;queueMicrotask(()=>c.emit('exit'));return true};c.send=()=>{children.push(c);if(children.length!==1)setTimeout(()=>c.emit('message',{ok:true,result:'fresh'}),2)};return c};
 const read=isolatedReader({timeoutMs:25,spawn});const a=read({},'a',{});const rejected=assert.rejects(a,new RegExp(STALE.split(':')[0]));await new Promise(r=>setTimeout(r,12));const b=read({},'b',{});await rejected;assert.equal(await b,'fresh');assert.equal(max,1);assert.equal(killed,2);
});
test('real SDK: external server delta updates repeat reads, independent accounts, stale and schedule guard',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'actual-freshness-test-'));
 let server,gate;let forwardedMutations=0,pulls=0;const requests=[];
 try{
  const zipPath=join(dir,'fixture.zip');const seeded=spawnSync(process.execPath,['hosted/fixture-seed.mjs',zipPath],{timeout:20000,stdio:'pipe'});assert.equal(seeded.status,0,'synthetic fixture setup failed');
  const zip=await readFile(zipPath),entries=unzipSync(zip),dbPath=join(dir,'fixture.sqlite');await writeFile(dbPath,entries['db.sqlite']);
  const db=new Database(dbPath);const baseline=historyProof(db);const account=db.prepare('SELECT id FROM accounts LIMIT 1').get().id;db.close();
  let externalValue='server-delta-one',bad=false;
  let timestamp=new Timestamp(Date.now()+1000,0,'fixtureserver').toString();
  const delta=()=>({timestamp,dataset:'accounts',row:account,column:'name',value:'S:'+externalValue});
  const file={fileId,groupId:cfg.syncId,name:'fixture',encryptKeyId:null};
  server=http.createServer(async(req,res)=>{
   const body=[];for await(const b of req)body.push(b);const buf=Buffer.concat(body);
   const json=data=>{res.setHeader('content-type','application/json');res.end(JSON.stringify(data))};
   if(req.url==='/account/login')return json({status:'ok',data:{token:'fixture-token'}});
   if(req.url==='/info')return json({build:{version:'26.11.0'}});
   if(req.url==='/sync/list-user-files')return json({status:'ok',data:[file]});
   if(req.url==='/sync/get-user-file-info')return json({status:'ok',data:file});
   if(req.url==='/sync/download-user-file'){res.end(zip);return}
   if(req.url==='/sync/sync'){
    pulls++;const decoded=fromBinary(SyncRequestSchema,buf);requests.push(decoded);if(decoded.messages.length)forwardedMutations++;
    const messages=[...baseline.rows,delta()];let tree=merkle.emptyTrie();for(const m of messages)tree=merkle.insert(tree,Timestamp.parse(m.timestamp));
    const response=create(SyncResponseSchema,{merkle:JSON.stringify(bad?{hash:987654321}:tree),messages:messages.filter(m=>m.timestamp>decoded.since).map(m=>create(MessageEnvelopeSchema,{timestamp:m.timestamp,content:toBinary(MessageSchema,create(MessageSchema,m))}))});
    res.setHeader('content-type','application/actual-sync');res.end(Buffer.from(toBinary(SyncResponseSchema,response)));return;
   }
   res.writeHead(403);res.end();
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const gcfg={...cfg,pathToken:'private',upstream:'http://127.0.0.1:'+server.address().port,password:'fixture-password'};
  gate=createGateway(gcfg);await new Promise(r=>gate.listen(0,'127.0.0.1',r));
  const localCfg={...gcfg,gateway:'http://127.0.0.1:'+gate.address().port+'/private'};
  const read=isolatedReader({timeoutMs:20000});
  const query={table:'accounts',select:['name'],limit:1};
  const one=await read(localCfg,'actual_query',query).catch(e=>{console.error('fixture failure stage',e.stage);throw e});assert.equal(one.structuredContent.data[0].name,'server-delta-one');assert.equal(one.structuredContent.freshness.status,'verified');assert.ok(one.structuredContent.freshness.server_delta_messages_applied>0);
  // Independently supplied newer delta, without editing the downloaded snapshot.
  externalValue='server-delta-two';timestamp=new Timestamp(Date.now()+1000,1,'fixtureserver').toString();
  const two=await read(localCfg,'actual_query',query);assert.equal(two.structuredContent.data[0].name,'server-delta-two');
  const unchanged=await read(localCfg,'actual_query',{table:'transactions',select:['id'],limit:10});assert.equal(unchanged.structuredContent.data.length,0,'automatic due schedule must not post');
  await assert.rejects(read({...localCfg,syncId:'another-account'},'actual_query',query),/stale\/unavailable/);
  await assert.rejects(read({...localCfg,password:'wrong-account-password'},'actual_query',query),/stale\/unavailable/);
  bad=true;await assert.rejects(read(localCfg,'actual_query',query),/stale\/unavailable/);
  assert.equal(forwardedMutations,0);assert.ok(pulls>=3);assert.ok(requests.every(r=>r.messages.length===0));
  const sdk=await readFile('node_modules/@actual-app/api/dist/index.js','utf8');assert.ok(sdk.includes('hosted read-only: disable schedule mutation service'));
 }finally{if(gate)await new Promise(r=>gate.close(r));if(server)await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true})}
});
