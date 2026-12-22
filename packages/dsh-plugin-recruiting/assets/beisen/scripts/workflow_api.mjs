import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {BeisenClient,capabilities} from './recruitment_api.mjs';
const fail=m=>{throw new Error(m);};
function validate(s,v,label,components={}){
 if(s?.$ref||s?.ref){const ref=s.$ref??s.ref;return validate(components[ref.split('/').pop()]??{},v,label,components);}
 if(v===null){if(s.nullable)return;fail('NULL:'+label);}
 const t=s.type?.toLowerCase();
 if(t==='object'){
  if(!v||typeof v!=='object'||Array.isArray(v))fail('OBJECT:'+label);
  for(const k of s.required??[])if(v[k]===undefined||v[k]===null||v[k]==='')fail('REQUIRED:'+label+'.'+k);
  for(const [k,x]of Object.entries(v)){if(s.properties?.[k])validate(s.properties[k],x,label+'.'+k,components);else if(s.additionalProperties&&typeof s.additionalProperties==='object')validate(s.additionalProperties,x,label+'.'+k,components);else if(s.properties&&s.additionalProperties!==true)fail('UNKNOWN_FIELD:'+label+'.'+k);}
 }else if(t==='array'){
  if(!Array.isArray(v))fail('ARRAY:'+label);if(s.minItems&&v.length<s.minItems)fail('MIN_ITEMS:'+label);if(s.maxItems&&v.length>s.maxItems)fail('MAX_ITEMS:'+label);
  for(const x of v)validate(s.items??{},x,label+'[]',components);
 }else if(t==='integer'&&!Number.isSafeInteger(v))fail('INTEGER:'+label);
 else if(t==='number'&&(typeof v!=='number'||!Number.isFinite(v)))fail('NUMBER:'+label);
 else if(t==='boolean'&&typeof v!=='boolean')fail('BOOLEAN:'+label);
 else if(['string','guid'].includes(t)&&typeof v!=='string')fail('STRING:'+label);
 if((t==='guid'||s.format?.toLowerCase()==='guid')&&!/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(v))fail('GUID:'+label);
 if(s.format==='date-time'&&!Number.isFinite(Date.parse(v)))fail('DATE:'+label);
 if(s.enum&&!s.enum.includes(v))fail('ENUM:'+label);
}
export function buildRequest(e,params,{executeWrite=false,purpose='',query={}}={}){
 const url=new URL(e.url);if(url.origin!=='https://openapi.italent.cn'||url.username||url.password)fail('OFFICIAL_HOST_REQUIRED');
 if(e.write&&!executeWrite)fail('WRITE_NOT_AUTHORIZED');
 if(e.write&&!purpose.trim())fail('PURPOSE_REQUIRED');
 const qs=e.parameters.filter(p=>p.in==='query'),body=e.parameters.find(p=>p.in==='body');
 const values=Array.isArray(params)?query:{...params,...query};
 for(const p of qs){const v=values[p.name];if(p.required&&(v===undefined||v===null||v===''))fail('REQUIRED:'+p.name);if(v!==undefined){validate(p,v,p.name,e.components);url.searchParams.set(p.name,String(v));}}
 for(const k of Object.keys(query))if(!qs.some(p=>p.name===k))fail('UNKNOWN_QUERY:'+k);
 const out={url:String(url),method:e.method};
 if(body){const value=Array.isArray(params)?params:Object.fromEntries(Object.entries(params).filter(([k])=>!qs.some(p=>p.name===k)));validate(body.schema,value,'body',e.components);out.body=JSON.stringify(value);}
 else for(const k of Object.keys(params))if(!qs.some(p=>p.name===k))fail('UNKNOWN_FIELD:'+k);
 return out;
}
export function classifyResult(e,http,payload){
 const rawMsg=typeof payload?.message==='string'?payload.message.trim():typeof payload?.Message==='string'?payload.Message.trim():'';
 const safeMsg=rawMsg?rawMsg.replace(/https?:\/\/\S+/g,'[URL]').replace(/[\r\n]+/g,' ').slice(0,240):'';
 const s={action:e.action,interfaceId:e.interfaceId,http,code:payload?.code};const c=Number(payload?.code),d=payload?.data;
 if([401,403].includes(http)||[401,403].includes(c))return {...s,status:'AUTHORIZATION_REQUIRED',...( /ip|白名单|受信|whitelist/i.test(safeMsg)?{reason:'CHECK_TRUSTED_IP'}:{}),...(safeMsg?{message:safeMsg}:{})};
 if(http===429||c===429)return {...s,status:'RATE_LIMITED',...(safeMsg?{message:safeMsg}:{})};
 if(http<200||http>=300||c!==200)return {...s,status:'BUSINESS_ERROR',...(safeMsg?{message:safeMsg}:{})};
 if(e.write)return {...s,status:'ACCEPTED_NEEDS_READBACK'};
 if(d===undefined)return {...s,status:'RESPONSE_SHAPE_ERROR'};
 if(e.action==='GetInterviewers'&&!(Number(d?.beisenUserId)>0))return {...s,status:'SEMANTIC_INVALID'};
 let rows=Array.isArray(d)?d:Array.isArray(d?.items)?d.items:d===null?[]:[d];
 if(e.action==='GetInterviewTranscription')rows=d?.downloadUrls??[];
 if(e.action==='GetPointRecord')rows=rows.flatMap(x=>x.pointRecords??[]);
 if(e.action==='GetReferrerListByApplyId')rows=rows.filter(x=>x.referrerId&&x.referrerId!=='00000000-0000-0000-0000-000000000000');
 const complete=d?.isLastBatch??true;
 return {...s,status:!complete?'PARTIAL':rows.length?'DATA_RETURNED':'EMPTY_SCOPE',count:rows.length,complete,fieldNames:[...new Set(rows.filter(x=>x&&typeof x==='object').flatMap(Object.keys))]};
}
export async function invoke(entry,params,options={}){
 const request=buildRequest(entry,params,options);const client=options.client??new BeisenClient();
 const mapped=Object.values(capabilities).find(x=>x.interface_id===entry.interfaceId);
 if(mapped&&!entry.write){const r=await client.query(mapped.capability,params,{maxBatches:options.maxBatches??1});if(!['OK','EMPTY','PARTIAL'].includes(r.summary.status))return {summary:{action:entry.action,...r.summary},data:null};return {summary:classifyResult(entry,r.summary.http,{code:r.summary.businessCode,data:r.data}),data:r.data,rows:r.rows};}
 const {url,...init}=request;const headers={authorization:'Bearer '+await client.token()};if(init.body)headers['content-type']='application/json';
 // Never retry a write automatically; an interrupted request may already have committed.
 const r=await (options.fetchImpl??fetch)(url,{...init,headers,redirect:'error',signal:AbortSignal.timeout(25000)});
 const rawText=await r.text();let payload;try{payload=rawText?JSON.parse(rawText):{};}catch{payload={code:r.status,message:rawText.replace(/<[^>]+>/g,' ').trim().slice(0,240)};}
 return {summary:classifyResult(entry,r.status,payload),data:payload?.data};
}
export function loadRegistry(){return JSON.parse(fs.readFileSync(new URL('../assets/data/recruitment_workflows.json',import.meta.url),'utf8'));}
async function main(){
 const args=process.argv.slice(2),command=args.shift()??'list',action=args.shift();const opts={};
 while(args.length){const k=args.shift();if(k==='--execute-write')opts[k]=true;else if(k.startsWith('--')&&args.length)opts[k]=args.shift();else fail('ARGUMENT_ERROR');}
 const registry=loadRegistry();
 if(command==='list'){console.log(JSON.stringify(registry.endpoints.filter(e=>!action||e.workflow===action).map(({action,name,workflow,write,evidenceStatus})=>({action,name,workflow,write,evidenceStatus})),null,2));return;}
 const e=registry.endpoints.find(x=>x.action===action);if(!e)fail('UNKNOWN_ACTION');
 if(command==='describe'){console.log(JSON.stringify(e,null,2));return;}
 if(command!=='call')fail('COMMAND:list|describe|call');
 const params=opts['--params-file']?JSON.parse(fs.readFileSync(opts['--params-file'],'utf8')):{};
 const options={executeWrite:!!opts['--execute-write'],purpose:opts['--purpose']??'',query:opts['--query-file']?JSON.parse(fs.readFileSync(opts['--query-file'],'utf8')):{},maxBatches:Number(opts['--max-batches']??1)};
 buildRequest(e,params,options);
 // Reserve protected output before any request to avoid an overwrite or path failure after a write.
 let fd;try{
  if(opts['--response-file'])fd=fs.openSync(opts['--response-file'],'wx',0o600);
  const result=await invoke(e,params,options);
  if(fd!==undefined)fs.writeFileSync(fd,JSON.stringify(result));
  console.log(JSON.stringify({...result.summary,checkedAt:new Date().toISOString()}));
  if(['BUSINESS_ERROR','AUTHORIZATION_REQUIRED','RATE_LIMITED','SEMANTIC_INVALID','RESPONSE_SHAPE_ERROR'].includes(result.summary.status))process.exitCode=2;
 }finally{if(fd!==undefined)fs.closeSync(fd);}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(e=>{console.error(JSON.stringify({status:'LOCAL_OR_TRANSPORT_ERROR',reason:String(e.message).split(/[\r\n]/)[0].replace(/https?:\/\/\S+/g,'[URL]').slice(0,180),writeOutcome:'If a write was sent, read back before retrying.'}));process.exitCode=1;});
