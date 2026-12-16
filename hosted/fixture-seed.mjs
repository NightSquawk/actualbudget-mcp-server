// Synthetic, offline fixture only. No production credentials or server URL.
import * as api from '@actual-app/api';
import {writeFile,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
console.log=console.warn=console.error=()=>{};
const dir=await mkdtemp(join(tmpdir(),'actual-fixture-'));
try{
 await api.init({dataDir:dir});
 await api.runImport('Fixture',async()=>{const account=await api.createAccount({name:'initial-fixture-account',type:'checking'},0);await api.createSchedule({name:'due-fixture-schedule',account,amount:-100,amountOp:'is',date:'2026-01-01',posts_transaction:true})});
 await writeFile(process.argv[2],await api.exportBudget());
}finally{await api.shutdown();await rm(dir,{recursive:true,force:true})}
