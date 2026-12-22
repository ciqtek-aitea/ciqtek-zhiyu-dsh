import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const registry=JSON.parse(fs.readFileSync(new URL('../assets/data/recruitment_readonly.json',import.meta.url),'utf8'));
export const capabilities=Object.fromEntries(registry.endpoints.map(e=>[e.capability,e]));
const guid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const modules=new Set(['ApplicantObjective','ApplicantEducation','ApplicantWorkExperience','ApplicantProject','ApplicantInternship','Train','SchoolCadre','SchoolPractice','Skill','Awards','Lang','TeamManager','Certificate']);
const blockedField=/token|secret|password|cookie|authorization|certificateNumber|bankAccount|payCard/i;
const fail=(s)=>{throw new Error(s);};

function validate(schema,value,label='body') {
  if(value===null && schema.nullable) return;
  const t=schema.type?.toLowerCase();
  if(t==='object') {
    if(!value || typeof value!=='object' || Array.isArray(value)) fail('OBJECT:'+label);
    for(const name of schema.required||[]) if(value[name]===undefined || value[name]===null || value[name]==='') fail('REQUIRED:'+name);
    for(const [name,v] of Object.entries(value)) {
      if(!Object.hasOwn(schema.properties||{},name)) fail('UNKNOWN_FIELD:'+name);
      validate(schema.properties[name],v,name);
    }
  } else if(t==='array') {
    if(!Array.isArray(value) || !value.length) fail('ARRAY_REQUIRED:'+label);
    const limit=label==='ownerIds'?50:100;
    if(value.length>limit) fail('ARRAY_LIMIT:'+label);
    for(const v of value) validate(schema.items||{},v,label+'[]');
  } else if(t==='integer' && !Number.isSafeInteger(value)) fail('INTEGER:'+label);
  else if(t==='boolean' && typeof value!=='boolean') fail('BOOLEAN:'+label);
  else if((t==='string' || t==='guid') && typeof value!=='string') fail('STRING:'+label);
  if((schema.format?.toLowerCase()==='guid' || t==='guid') && !guid.test(value)) fail('GUID:'+label);
  if(schema.format==='date-time' && !Number.isFinite(Date.parse(value))) fail('DATE:'+label);
}

export function validateQuery(capability,params) {
  const e=capabilities[capability];
  if(!e?.readonlyReviewed || !['GET','POST'].includes(e.http_method)) fail('UNKNOWN_CAPABILITY');
  const body=e.parameters.find(p=>p.in==='body');
  const schema=body?body.schema:{type:'object',required:e.parameters.filter(p=>p.required).map(p=>p.name),properties:Object.fromEntries(e.parameters.map(p=>[p.name,{type:p.type,format:p.format}]))};
  validate(schema,params);
  for(const [start,end] of [['startTime','endTime'],['createdTimeBegin','createdTimeEnd'],['start','end']]) {
    if(params[start]!==undefined || params[end]!==undefined) {
      const a=Date.parse(params[start]),b=Date.parse(params[end]);
      if(!Number.isFinite(a) || !Number.isFinite(b) || b<a || b-a>30*86400000 || (capability==='calendar.search' && b-a>=30*86400000)) fail('TIME_RANGE');
    }
  }
  if(['applicants.profile','applicants.modules'].includes(capability) && !params.fieldNames?.length) fail('FIELD_SELECTION_REQUIRED');
  if(params.fieldNames?.some(n=>blockedField.test(n))) fail('FIELD_SCOPE');
  if(capability==='applicants.modules' && !modules.has(params.moduleCode)) fail('MODULE_SCOPE');
  if(capability==='applicants.search' && !['candidateId','email','mobile','certificateNumber'].some(n=>params[n])) fail('SEARCH_IDENTIFIER_REQUIRED');
  if(capability.startsWith('hunters.') && params.userId===10000) fail('USER_SCOPE:use_verified_user_not_superuser');
  return e;
}

export function rowsOf(data) {
  if(Array.isArray(data)) return data;
  if(data && Array.isArray(data.items)) return data.items;
  return data===null?[]:data===undefined?null:[data];
}
function normalizeRow(row) {
  if(!row || typeof row!=='object' || Array.isArray(row))return row;
  const result={...row};
  if(Array.isArray(row.fieldValues))for(const f of row.fieldValues)if(typeof f.name==='string' && !blockedField.test(f.name))result[f.name]=f.value ?? f.text;
  if(Array.isArray(row.moduleInfo))result.modules=row.moduleInfo.map(fields=>Array.isArray(fields)?Object.fromEntries(fields.filter(f=>typeof f.name==='string' && !blockedField.test(f.name)).map(f=>[f.name,f.value ?? f.text])):fields);
  return result;
}
export function safeSummary(capability,http,payload) {
  const e=capabilities[capability];
  const s={capability,interfaceId:e?.interface_id,endpoint:e?.path,http,businessCode:payload?.code,checkedAt:new Date().toISOString()};
  const code=Number(payload?.code);
  if(http===401 || code===401 || http===403 || code===403) {
    const rawMsg=String(payload?.message||payload?.Message||'');
    s.status='AUTHORIZATION_REQUIRED';
    s.reason=/ip|白名单|受信|whitelist/i.test(rawMsg)?'CHECK_TRUSTED_IP':'CHECK_EXACT_INTERFACE_ENTITY_FIELDS_AND_TOKEN'; return s;
  }
  if(http===429 || code===429){s.status='RATE_LIMITED';return s;}
  if(http<200 || http>=300 || code!==200){s.status=code===400?'PARAMETER_ERROR':'BUSINESS_ERROR';return s;}
  const batched=e?.parameters.some(p=>p.name==='batchId' || p.schema?.properties?.batchId);
  if(batched && (!payload.data || !Array.isArray(payload.data.items) || typeof payload.data.isLastBatch!=='boolean')) {
    s.status='RESPONSE_SHAPE_ERROR';return s;
  }
  const rows=rowsOf(payload.data);
  if(rows===null){s.status='RESPONSE_SHAPE_ERROR';return s;}
  s.count=rows.length;
  s.fieldNames=[...new Set(rows.map(normalizeRow).filter(v=>v && typeof v==='object').flatMap(v=>Object.keys(v)))];
  s.complete=payload.data?.isLastBatch ?? true;
  if(typeof payload.data?.total==='number') s.total=payload.data.total;
  s.status=!s.complete?'PARTIAL':rows.length?'OK':'EMPTY';
  return s;
}

export class BeisenClient {
  constructor({env=process.env,fetchImpl=fetch,cachePath=path.join(os.homedir(),'.cache','beisen-api','token.json')}={}) {
    this.env=env; this.fetch=fetchImpl; this.cachePath=cachePath;
    this.base=(env.BEISEN_BASE_URL||'https://openapi.italent.cn').replace(/\/$/,'');
    if(this.base!=='https://openapi.italent.cn') fail('BASE_URL:official_HTTPS_host_required');
    this.fingerprint=crypto.createHash('sha256').update((env.BEISEN_APP_KEY||'')+'\0'+(env.BEISEN_APP_SECRET||'')).digest('hex');
  }
  readCache() {
    if(!this.cachePath) return null;
    try {
      const stat=fs.lstatSync(this.cachePath);
      if(!stat.isFile() || stat.isSymbolicLink() || (stat.mode&0o077)) return null;
      const c=JSON.parse(fs.readFileSync(this.cachePath,'utf8'));
      return c.fingerprint===this.fingerprint && c.expiresAt>Date.now()+120000?c:null;
    } catch{return null;}
  }
  async token() {
    if(this.cached?.expiresAt>Date.now()+120000) return this.cached.token;
    let c=this.readCache(); if(c){this.cached=c;return c.token;}
    if(!this.env.BEISEN_APP_KEY || !this.env.BEISEN_APP_SECRET) fail('CREDENTIALS_MISSING');
    const dir=this.cachePath?path.dirname(this.cachePath):null;
    const lock=this.cachePath?this.cachePath+'.lock':null;
    let acquired=false;
    if(dir){fs.mkdirSync(dir,{recursive:true,mode:0o700});}
    if(lock) {
      for(let i=0;i<100;i++) {
        try {fs.mkdirSync(lock,{mode:0o700});acquired=true;break;}
        catch(err){if(err.code!=='EEXIST')throw err;await new Promise(r=>setTimeout(r,300)); c=this.readCache();if(c){this.cached=c;return c.token;}}
      }
      if(!acquired) fail('TOKEN_CACHE_BUSY');
    }
    try {
      c=this.readCache(); if(c){this.cached=c;return c.token;}
      const response=await this.fetch(this.base+'/token',{
        method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},redirect:'error',
        body:new URLSearchParams({grant_type:'client_credentials',app_key:this.env.BEISEN_APP_KEY,app_secret:this.env.BEISEN_APP_SECRET}),signal:AbortSignal.timeout(25000)
      });
      let data={};try{data=await response.json();}catch{}
      if(!response.ok || !data.access_token){
        const rawDetail=typeof data?.message==='string'?data.message:typeof data?.error_description==='string'?data.error_description:typeof data?.error==='string'?data.error:'';
        const ipHint=/ip|白名单|受信|whitelist|forbidden/i.test(rawDetail)?':trusted_ip':'';
        fail('TOKEN_AUTH_FAILED:http='+response.status+ipHint);
      }
      c={fingerprint:this.fingerprint,token:data.access_token,expiresAt:Date.now()+Math.min(Number(data.expires_in)||3600,7200)*1000};
      if(this.cachePath){const temp=this.cachePath+'.'+process.pid+'.tmp';fs.writeFileSync(temp,JSON.stringify(c),{mode:0o600,flag:'wx'});fs.renameSync(temp,this.cachePath);}
      this.cached=c;return c.token;
    } finally {if(acquired)fs.rmdirSync(lock);}
  }
  async query(capability,params={}, {maxBatches=1}={}) {
    const e=validateQuery(capability,params);
    if(!Number.isInteger(maxBatches) || maxBatches<1 || maxBatches>20) fail('BATCH_LIMIT:1_to_20');
    const token=await this.token(); let current=structuredClone(params); const rows=[];const seen=new Set();let summary;let data;
    for(let batch=1;batch<=maxBatches;batch++) {
      const url=new URL(this.base+e.path);
      const options={method:e.http_method,headers:{authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(25000)};
      if(e.http_method==='GET'){for(const [k,v] of Object.entries(current))url.searchParams.set(k,String(v));}
      else {options.headers['content-type']='application/json';options.body=JSON.stringify(current);}
      const response=await this.fetch(url,options);
      let payload;try{payload=await response.json();}catch{fail('NON_JSON_RESPONSE:http='+response.status);}
      summary=safeSummary(capability,response.status,payload); summary.batches=batch;
      data=payload.data;
      if(!['OK','EMPTY','PARTIAL'].includes(summary.status))return {summary,rows:[],data:null};
      rows.push(...rowsOf(data).map(normalizeRow));
      summary.count=rows.length;
      summary.status=summary.complete?(rows.length?'OK':'EMPTY'):'PARTIAL';
      summary.fieldNames=[...new Set(rows.filter(v=>v && typeof v==='object').flatMap(v=>Object.keys(v)))];
      if(summary.complete)break;
      const next=data.nextBatchId;
      if(!next || seen.has(next)){summary.status='PAGINATION_ERROR';summary.complete=false;break;}
      seen.add(next);current={...current,batchId:next};
      if(batch===maxBatches)summary.nextBatchId=next;
      if(batch<maxBatches)await new Promise(r=>setTimeout(r,350));
    }
    return {summary,rows,data};
  }
}

function clean(value) {
  if(value && typeof value==='object' && typeof value.name==='string' && blockedField.test(value.name))return null;
  if(Array.isArray(value))return value.filter(v=>!(v && typeof v==='object' && typeof v.name==='string' && blockedField.test(v.name))).map(clean);
  if(value && typeof value==='object')return Object.fromEntries(Object.entries(value).filter(([k])=>!blockedField.test(k)).map(([k,v])=>[k,clean(v)]));
  if(typeof value==='string' && /^https?:\/\//i.test(value))return '[FILE_LINK_REDACTED]';
  return value;
}
export function selectRecords(rows,select,limit) {
  const fields=select.split(',').map(s=>s.trim()).filter(Boolean);
  if(!fields.length || fields.some(n=>blockedField.test(n)))fail('SELECT_SCOPE');
  return rows.slice(0,limit).map(clean).map(row=>Object.fromEntries(fields.map(f=>[f,f==='$value'?row:f.split('.').reduce((v,k)=>v?.[k],row)])));
}
function args(argv) {
  const result={_:[]};for(let i=0;i<argv.length;i++){const a=argv[i];if(a.startsWith('--')){if(i+1>=argv.length || argv[i+1].startsWith('--'))fail('ARG_VALUE:'+a);result[a.slice(2)]=argv[++i];}else result._.push(a);}return result;
}
async function main() {
  const a=args(process.argv.slice(2)); const [command,capability]=a._;
  if(command==='list'){console.log(JSON.stringify({reviewedAt:registry.reviewedAt,capabilities:registry.endpoints.map(e=>({capability:e.capability,name:e.interface_name,interfaceId:e.interface_id,method:e.http_method,path:e.path}))}));return;}
  if(command==='describe'){const e=capabilities[capability];if(!e)fail('UNKNOWN_CAPABILITY');console.log(JSON.stringify(e));return;}
  if(command!=='query')fail('USAGE:list | describe CAPABILITY | query CAPABILITY --params JSON [--max-batches N] [--select field1,field2] [--limit N]');
  const envPath=a['env-file']||path.join(os.homedir(),'.hermes','.env');
  if(fs.existsSync(envPath)) {const stat=fs.lstatSync(envPath);if(!stat.isFile() || stat.isSymbolicLink() || (stat.mode&0o077))fail('CREDENTIAL_FILE_PERMISSIONS');process.loadEnvFile(envPath);}
  const result=await new BeisenClient().query(capability,JSON.parse(a.params||'{}'),{maxBatches:Number(a['max-batches']||1)});
  const output={...result.summary};
  if(a.select){const limit=Number(a.limit||10);if(!Number.isInteger(limit)||limit<1||limit>100)fail('RECORD_LIMIT');output.records=selectRecords(result.rows,a.select,limit);output.outputTruncated=result.rows.length>limit;}
  console.log(JSON.stringify(output));
  if(!['OK','EMPTY','PARTIAL'].includes(output.status))process.exitCode=2;
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(err=>{
  const message=String(err.message||'ERROR');
  const safe=/^[A-Z_]+(?::[A-Za-z0-9_.= ,\[\]-]+)?$/.test(message)?message:'REQUEST_FAILED';
  console.log(JSON.stringify({status:'ERROR',reason:safe}));process.exitCode=2;
});
