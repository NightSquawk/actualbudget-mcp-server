import {z} from 'zod';
import {registerTools} from '../dist/tools/index.js';
export function createTools(engine){
  const tools=new Map();
  const allowed=new Set(['actual_query','actual_get_note','actual_get_server_version','actual_get_accounts','actual_get_budget_months','actual_get_budget_month','actual_get_categories','actual_get_common_payees','actual_get_payee_rules','actual_get_payees','actual_get_rules','actual_get_schedules','actual_get_tags','actual_get_transactions','actual_search_transactions']);
  registerTools({registerTool(name,def,fn){if(allowed.has(name)&&def.annotations?.readOnlyHint===true)tools.set(name,{def,fn,schema:z.object(def.inputSchema).strict()})}},engine,{enableWrite:false,dataDir:'/cache'});
  return tools;
}
