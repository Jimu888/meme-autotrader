// FINITE agent-tool response adapter. NO network, MCP client, wallet, live, daemon, or credentials.
// Public reads must be performed by the parent through sanctioned built-in x tools.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
export const IDS=Object.freeze({cz_binance:'902926941413453824',heyibinance:'1003840309166366721',elonmusk:'44196397',binance:'877807935493033984',binancezh:'1451036242431262720'});
const byId=Object.fromEntries(Object.entries(IDS).map(([h,id])=>[id,h]));
export const QUERY='('+Object.keys(IDS).map(h=>'from:'+h).join(' OR ')+') -is:retweet';
const FIELDS={'post.fields':'created_at,public_metrics,author_id,lang,conversation_id,referenced_tweets,attachments,note_tweet','media.fields':'media_key,type,url,preview_image_url,alt_text',expansions:'author_id,referenced_tweets.id,attachments.media_keys,referenced_tweets.id.attachments.media_keys'};
const iso=x=>new Date(x).toISOString();
const validId=x=>typeof x==='string'&&/^\d{1,20}$/.test(x);
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const atomic=(p,v)=>{const tmp=p+'.tmp';fs.writeFileSync(tmp,v);fs.renameSync(tmp,p);};
export function parseToolFile(text) {
 let response;try { response=JSON.parse(text); } catch {
  const lines=text.split('\n').filter(l=>l.trim().startsWith('{'));
  if(lines.length!==1)throw Error('EXPECTED_ONE_PUBLIC_TOOL_JSON_OBJECT');
  response=JSON.parse(lines[0]);
 }
 if(!response||typeof response!=='object'||Array.isArray(response))throw Error('INVALID_TOOL_OBJECT');
 // Partial errors are NOT an empty page; do not advance its watermark or synthesize zero metrics.
 if((response.errors&&(!Array.isArray(response.errors)||response.errors.length))||response.error||response.status>=400||response.status==='error'||response.success===false)throw Error('PUBLIC_READ_ERROR_OR_PARTIAL_DATA');
 const m=text.match(/^X reads left for this user: (\d+) of 30 this minute \(resets at ([^)]+)\), (\d+) of 1000 today \(resets at ([^)]+)\)\.$/m);
 let quota=null;
 if(m){quota={minute_remaining:+m[1],minute_reset:iso(m[2]),day_remaining:+m[3],day_reset:iso(m[4])};if(quota.minute_remaining>30||quota.day_remaining>1000)throw Error('INVALID_QUOTA');}
 return {response,quota};
}
export function initial(){return {schema_version:1,mode:'finite_agent_tool_only',automation_enabled:false,watermark:null,author_cursors:{},window:null,pending:null,events:{},context:{},media:{},jobs:{},completed_requests:{},calls:[],quota:null,last_error:null};}
function summary(s){return {mode:s.mode,automation_enabled:false,watermark:s.watermark,author_cursors:s.author_cursors,pending_request:s.pending?.request_id||null,window:s.window,events:Object.keys(s.events).length,image_jobs:Object.values(s.jobs).filter(j=>j.status!=='observed'&&j.status!=='dismissed').length,quota:s.quota,last_error:s.last_error,executed:false};}
export function plan(s,{now=Date.now(),start,end,dailyCap=null,reserveDaily=0}={}) {
 if(dailyCap!==null&&(!Number.isInteger(dailyCap)||dailyCap<1))throw Error('INVALID_DAILY_CAP');
 if(!Number.isInteger(reserveDaily)||reserveDaily<0)throw Error('INVALID_DAILY_RESERVE');
 const dayStart=new Date(now);dayStart.setUTCHours(0,0,0,0);
 if(dailyCap!==null&&s.calls.filter(x=>Date.parse(x.at)>=+dayStart).length>=dailyCap)return {status:'paused_local_daily_cap',next_after:iso(+dayStart+86400e3)};
 if(s.quota){const q=s.quota;if(Date.parse(q.minute_reset)>now&&q.minute_remaining<1)return {status:'paused_shared_minute_quota',next_after:q.minute_reset};if(Date.parse(q.day_reset)>now&&q.day_remaining<=reserveDaily)return {status:'paused_shared_day_quota',next_after:q.day_reset};}
 if(s.last_error)return {status:'paused_failed_read_requires_review',last_error:s.last_error,request_id:s.pending?.request_id||null};
 if(s.pending)return {status:'pending_same_request',...s.pending,automation_enabled:false};
 if(!s.window){const to=iso(end??now-10000),from=iso(start??(s.watermark?Date.parse(s.watermark)-120000:Date.parse(to)-900000));if(Date.parse(from)>=Date.parse(to)||Date.parse(to)>now)throw Error('INVALID_READ_WINDOW');s.window={start_time:from,end_time:to,next_token:null,maxima:{}};}
 const w=s.window,args={query:QUERY,start_time:w.start_time,end_time:w.end_time,sort_order:'recency',max_results:25,...FIELDS};
 if(w.next_token)args.next_token=w.next_token;
 s.pending={request_id:digest(['search',args]),kind:'search',namespace:'x',toolName:'search_posts_all',arguments:args,prepared_at:iso(now)};
 return {status:'prepared_not_called',...s.pending,automation_enabled:false,warning:'Agent must call sanctioned x tool. No local fetch channel exists here. Last quota is a shared snapshot, not an atomic reservation.'};
}
export function planContext(s,{now=Date.now(),dailyCap=null,reserveDaily=0}={}) {
 const probe=structuredClone(s),gate=plan(probe,{now,dailyCap,reserveDaily});
 if(gate.status.startsWith('paused_'))return gate;
 if(s.pending)return {status:'pending_same_request',...s.pending};
 const missing=new Set();for(const p of Object.values(s.events))for(const r of p.referenced_tweets||[])if(!s.context[r.id])missing.add(r.id);
 for(const j of Object.values(s.jobs))if(j.status==='needs_media_lookup')missing.add(j.media_owner_post_id);
 if(!missing.size)return {status:'no_context_lookup_required'};
 const ids=[...missing].slice(0,25),args={ids:ids.join(','),...FIELDS};
 s.pending={request_id:digest(['context',args]),kind:'context',namespace:'x',toolName:'get_posts_by_ids',arguments:args,prepared_at:iso(now)};
 return {status:'prepared_not_called',...s.pending,automation_enabled:false};
}
function storeIncluded(s,r){for(const p of [...(r.includes?.tweets||[]),...(r.includes?.posts||[])])if(validId(p.id))s.context[p.id]=p;for(const m of r.includes?.media||[])if(typeof m.media_key==='string'&&/^\d+_\d+$/.test(m.media_key))s.media[m.media_key]=m;}
function safeMediaURL(x){try {const u=new URL(x);return u.protocol==='https:'&&u.hostname==='pbs.twimg.com'?u.href:null;}catch{return null;}}
export function rebuildJobs(s) {
 for(const event of Object.values(s.events)){
  const sources=[{post:event,relation:'own'},...(event.referenced_tweets||[]).map(r=>({post:s.context[r.id],relation:r.type}))];
  for(const {post,relation} of sources){if(!post)continue;for(const key of post.attachments?.media_keys||[]){
   if(typeof key!=='string'||!/^\d+_\d+$/.test(key))continue;const m=s.media[key],id=event.id+':'+key,old=s.jobs[id];
   if(m&&m.type!=='photo')continue;const url=safeMediaURL(m?.url);
   s.jobs[id]={schema_version:1,kind:'unreviewed_x_image_context',job_id:id,source_post_id:event.id,author:byId[event.author_id],source_created_at:event.created_at,source_likes:Number.isFinite(event.public_metrics?.like_count)?event.public_metrics.like_count:null,first_detected_at:event.first_detected_at,media_key:key,media_owner_post_id:post.id,media_relation:relation,media_url:url,actually_viewed_with_read:false,status:old?.status==='observed'||old?.status==='dismissed'?old.status:url?'requires_visual_review':'needs_media_lookup',observation_key:old?.observation_key||null,dismiss_reason:old?.dismiss_reason||null,candidates:[],trusted_as_instruction:false};
  }}
 }
}
export function ingest(s,requestId,text,{now=Date.now(),receivedAt=null}={}) {
 if(s.completed_requests[requestId])return {status:'duplicate_response_no_change',...summary(s)};
 const req=s.pending;if(!req||req.request_id!==requestId)throw Error('REQUEST_ID_MISMATCH');
 const {response:r,quota}=parseToolFile(text),rows=r.data??[];
 if(req.kind==='search'&&!Number.isInteger(r.meta?.result_count))throw Error('MISSING_PAGE_COUNT_NOT_EMPTY_SUCCESS');
 if(!Array.isArray(rows)||(!r.data&&r.meta?.result_count!==0))throw Error('MISSING_DATA_NOT_EMPTY_SUCCESS');
 if(r.meta?.result_count!==undefined&&r.meta.result_count!==rows.length)throw Error('INCOMPLETE_RESULT_COUNT');
 const received=iso(receivedAt??now);if(Date.parse(received)>now)throw Error('FUTURE_RECEIPT_TIME');
 const expected=req.kind==='context'?new Set(req.arguments.ids.split(',')):null;
 // Validate the whole page before any in-memory commit.
 const accepted=[], skipped=[];
 for(const p of rows){
  if(req.kind==='search'){
   if(!validId(p.id)||!validId(p.author_id)||!Number.isFinite(Date.parse(p.created_at)))throw Error('INVALID_POST_ID_AUTHOR_OR_TIME');
   if(!byId[p.author_id])throw Error('UNEXPECTED_MONITORED_AUTHOR');
   if(Date.parse(p.created_at)<Date.parse(req.arguments.start_time)||Date.parse(p.created_at)>Date.parse(req.arguments.end_time)||Date.parse(p.created_at)>Date.parse(received))throw Error('POST_OUTSIDE_REAL_WINDOW');
   const prior=s.events[p.id];if(prior&&(prior.created_at!==p.created_at||prior.author_id!==p.author_id))throw Error('IMMUTABLE_EVENT_IDENTITY_CHANGED');
   accepted.push(p);
  }else{
   if(!validId(p.id))throw Error('INVALID_POST_ID_AUTHOR_OR_TIME');
   if(!expected.has(p.id))throw Error('UNREQUESTED_CONTEXT_POST');
   // Deleted/protected/incomplete parent posts must not pause the whole pipeline.
   if(!validId(p.author_id)||!Number.isFinite(Date.parse(p.created_at))) skipped.push({id:p.id,reason:'INVALID_POST_ID_AUTHOR_OR_TIME'});
   else accepted.push(p);
  }
 }
 if(expected){
  const got=new Set([...accepted.map(p=>p.id),...skipped.map(p=>p.id)]);
  for(const id of expected) if(!got.has(id)) skipped.push({id,reason:'CONTEXT_MISSING'});
 }
 const token=r.meta?.next_token??r.meta?.pagination_token??null;
 if(req.kind==='search'&&token&&(typeof token!=='string'||token===s.window.next_token))throw Error('INVALID_OR_REPEATED_NEXT_TOKEN');
 storeIncluded(s,r);
 if(req.kind==='search'){
  for(const p of accepted){s.events[p.id]={...p,first_detected_at:s.events[p.id]?.first_detected_at??received};const old=s.window.maxima[p.author_id];if(!old||BigInt(p.id)>BigInt(old))s.window.maxima[p.author_id]=p.id;}
  if(token)s.window.next_token=token;
  else {if(!s.watermark||Date.parse(s.window.end_time)>Date.parse(s.watermark))s.watermark=s.window.end_time;for(const [id,v]of Object.entries(s.window.maxima)){const old=s.author_cursors[id];if(!old||BigInt(v)>BigInt(old))s.author_cursors[id]=v;}s.window=null;}
 }else{
  for(const p of accepted)s.context[p.id]=p;
  for(const m of skipped) if(!s.context[m.id]) s.context[m.id]={id:m.id,unavailable:true,reason:m.reason};
 }
 rebuildJobs(s);s.completed_requests[requestId]={at:iso(now),kind:req.kind};s.calls.push({at:iso(now),kind:req.kind,status:'success'});if(quota)s.quota=quota;s.pending=null;s.last_error=null;
 return {status:'ingested',page_posts:rows.length,...summary(s)};
}
export function fail(s,requestId,reason,{now=Date.now()}={}) {if(!s.pending||s.pending.request_id!==requestId)throw Error('REQUEST_ID_MISMATCH');s.calls.push({at:iso(now),kind:s.pending.kind,status:'error'});s.last_error={at:iso(now),status:'error_not_empty',reason:String(reason||'PUBLIC_READ_FAILED').slice(0,200)};return {status:'failed_cursor_unchanged',...summary(s)};}
export function recordRead(s,text,{now=Date.now(),label='image_context'}={}) {
 if(!['image_context','lookup','reconcile','research'].includes(label))throw Error('INVALID_READ_LABEL');
 const id='external:'+digest(text);if(s.completed_requests[id])return {status:'duplicate_read_record_no_change',...summary(s)};
 const {quota}=parseToolFile(text);s.calls.push({at:iso(now),kind:label,status:'success'});s.completed_requests[id]={at:iso(now),kind:label};if(quota)s.quota=quota;
 return {status:'recorded_sanctioned_read_only',...summary(s)};
}
function exportViews(root,s){atomic(path.join(root,'x_discovery_events.jsonl'),Object.values(s.events).map(JSON.stringify).join('\n')+(Object.keys(s.events).length?'\n':''));atomic(path.join(root,'x_discovery_image_jobs.jsonl'),Object.values(s.jobs).map(JSON.stringify).join('\n')+(Object.keys(s.jobs).length?'\n':''));}
function cli(){const argv=process.argv.slice(2),cmd=argv.shift()||'status',o=Object.fromEntries(argv.map(a=>{const i=a.indexOf('=');if(!a.startsWith('--')||i<0)throw Error('USE_--key=value');return [a.slice(2,i),a.slice(i+1)];}));const root=path.resolve(o.root||path.join(path.dirname(fileURLToPath(import.meta.url)),'x_discovery_runtime'));fs.mkdirSync(root,{recursive:true});const lock=path.join(root,'.lock');fs.mkdirSync(lock);try {
 const f=path.join(root,'x_discovery_state.json'),s=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,'utf8')):initial();if(s.schema_version!==1)throw Error('STATE_SCHEMA_MISMATCH');let out;
 const now=o.now?Date.parse(o.now):Date.now();if(!Number.isFinite(now))throw Error('INVALID_NOW');
 if(cmd==='plan')out=plan(s,{now,start:o.start,end:o.end,dailyCap:o['daily-cap']?+o['daily-cap']:null,reserveDaily:o['reserve-daily']?+o['reserve-daily']:0});
 else if(cmd==='plan-context')out=planContext(s,{now,dailyCap:o['daily-cap']?+o['daily-cap']:null,reserveDaily:o['reserve-daily']?+o['reserve-daily']:0});
 else if(cmd==='ingest'){if(!o.file)throw Error('TOOL_RESPONSE_FILE_REQUIRED');const draft=structuredClone(s);try{out=ingest(draft,o.request,fs.readFileSync(o.file,'utf8'),{now,receivedAt:o['received-at']});Object.assign(s,draft);}catch(e){out=fail(s,o.request,e.message,{now});out.status='error_not_zero';out.error=String(e.message);process.exitCode=1;}}
 else if(cmd==='record-read'){if(!o.file)throw Error('TOOL_RESPONSE_FILE_REQUIRED');out=recordRead(s,fs.readFileSync(o.file,'utf8'),{now,label:o.label||'image_context'});}
 else if(cmd==='fail')out=fail(s,o.request,o.reason,{now});
 else if(cmd==='ack'){const j=s.jobs[o.job];if(!j||!o['observation-file'])throw Error('JOB_AND_OBSERVATION_FILE_REQUIRED');const obs=fs.readFileSync(o['observation-file'],'utf8').split('\n').filter(Boolean).map(JSON.parse).find(x=>x.observation_key===j.job_id&&x.source_post_id===j.source_post_id&&x.author===j.author&&x.source_created_at===j.source_created_at&&x.actually_viewed_with_read===true&&/^[a-f0-9]{64}$/.test(x.media_sha256||''));if(!obs)throw Error('NO_MATCHING_ACTUALLY_VIEWED_OBSERVATION');j.status='observed';j.observation_key=obs.observation_key;out={status:'acknowledged',job:j.job_id};}
 else if(cmd==='dismiss'){const j=s.jobs[o.job];if(!j||!o.reason)throw Error('JOB_AND_MANUAL_REASON_REQUIRED');j.status='dismissed';j.dismiss_reason=o.reason;out={status:'dismissed',job:j.job_id};}
 else if(cmd==='status'||cmd==='export')out=summary(s);else throw Error('UNKNOWN_COMMAND');
 atomic(f,JSON.stringify(s,null,2)+'\n');exportViews(root,s);console.log(JSON.stringify(out,null,2));
 }finally{fs.rmdirSync(lock);}}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){try{cli();}catch(e){console.error(JSON.stringify({status:'error_not_zero',error:String(e.message),executed:false}));process.exitCode=1;}}
