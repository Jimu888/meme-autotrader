// Shared image batch -> original E/W/X/K/ranking pipeline. No execution, signing, or wallet APIs.
import { MEME_DIR, CODE_MEME_DIR } from '../core/paths.mjs';
import fs from 'node:fs';
import * as EX from './ewx.mjs';
import * as EL from './ewx_live.mjs';
import * as KS from './kscore.mjs';
import { validateBatch, scoreImage, eventKey, executionGate } from './image_context.mjs';
import {existingNewImage,originalMode,originLookup} from './image_platform.mjs';
export {existingNewImage,originalMode};
import { Market, discoverDexPairs } from './image_market.mjs';
export { executionGate };
const D = MEME_DIR;
export function enabled() { try { return JSON.parse(fs.readFileSync(D+'image_context_config.json')).enabled === true; } catch { return false; } }
let origins=null;
const defaultMarket = new Market(undefined,discoverDexPairs,{creation:'unknown',originLookup:token=>(origins||=originLookup())(token)});
const trackers=new Map();
export function tracker(event,token) { const key=event+':bsc:'+token.toLowerCase();if(!trackers.has(key))trackers.set(key,{token:token.toLowerCase(),snaps:[],price0:null});return trackers.get(key); }
export function existingPosition(pos, token) { return Object.values(pos||{}).find(p=>String(p.token).toLowerCase()===token.toLowerCase()&&!p.closed); }
export async function prepare(q, observations, options={}) {
  const now=options.now??Date.now(), C=options.config??JSON.parse(fs.readFileSync(D+'scoring_config.json')),
    J=options.judgments??JSON.parse(fs.readFileSync(D+'meme_judgments.json')), market=options.market??defaultMarket;
  const v=validateBatch(q,observations,options.validationNow??now), entries=[];
  for(const c of v.candidates) {
    const base={id:eventKey(v,c),chain:c.chain,address:c.address,association:c,executionEligible:false};
    try {
      const t=await market.resolve(c,v);
      const sc=scoreImage(t,v,c,C,J,now);
      if(t.originVerified&&Number.isFinite(t.blockTime)&&now/1000-t.blockTime>=0&&now/1000-t.blockTime<=120&&!originalMode(t)){t.imageContext.path='existing-new-token';t.imageRoute={ok:true,why:'REUSE_ORIGINAL_NEW_TOKEN_EXECUTION_GUARDS'};}
      entries.push({...base,t:{...t,kw:sc.kw,ewxRow:sc},score:sc,E:EX.bnCap(EX.scoreE(sc,now).E,EX.scoreE(sc,now),0)});
    } catch(e) { entries.push({...base,error:String(e.message).slice(0,180),decision:{act:'skip',why:String(e.message).slice(0,180)}}); }
  }
  return {schema_version:1,eventId:v.event_id,queue:v,entries,preparedAt:now};
}
function walletSets() {
  const smart=new Set(),kol=new Set();
  try { for(const a of JSON.parse(fs.readFileSync(D+'smart_wallets.json')).smart)smart.add(a.address.toLowerCase()); } catch{}
  try { for(const a of JSON.parse(fs.readFileSync(D+'kol_wallets.json')).kols)kol.add(a.address.toLowerCase()); } catch{}
  return {smart,kol};
}
export function eventK(t,s,sets=walletSets()) {
  const supply=Number(t.supply)/10**t.decimals;
  if(!(supply>0)) return null;
  const det=(s.walletFlows||[]).map(f=>[f.address,100*f.bought/supply,f.bought>0?f.sold/f.bought:0]);
  return {...KS.kCalc(det,sets.smart,sets.kol),eventId:t.imageContext.id,score:null,source:'event-window-swaps',det};
}
export async function refreshGroup(batch,options={}) {
  const now=options.now??Date.now(), market=options.market??defaultMarket, pos=options.pos??{}, measurable=[];
  for(const entry of batch.entries) {
    if(!entry.t)continue;
    if(options.respectT0){const stage=EX.stageT0(entry.score,now);entry.t0=stage;if(stage.act==='skip'){entry.decision={act:'skip',why:stage.why||`E ${stage.E}<${EX.CFG.eGate}`,stage:'T0'};entry.marketNotRequired='ORIGINAL_T0_SKIP';continue;}if(!Number.isFinite(entry.t.blockTime)){entry.decision={act:'skip',why:'TOKEN_AGE_UNKNOWN'};entry.marketNotRequired='TOKEN_AGE_UNKNOWN';continue;}}
    if(existingNewImage(entry.t,now)){entry.decision={act:'wait',why:'EXISTING_NEW_TOKEN_INTAKE_REQUIRED',E:entry.E};continue;}
    const t=entry.t,tr=tracker(batch.eventId,t.token);
    try {
      const s=await market.snapshot(t,now);
      // Quote at the unchanged tier amount. Taxes and actual sell execution must be known too.
      const e=EX.scoreE(entry.score,now),E=EX.bnCap(e.E,e,s.buyers);
      const route=await market.checkRoute(t,EX.tierE(E)||EX.tierE(EX.CFG.eGate));
      t.imageRoute=route;
      tr.price0=s.eventPrice; // immutable chain-derived event baseline, survives process restarts
      const p=tr.snaps.at(-1);
      // Do not manufacture growth by taking two snapshots of the same block or by restarting time.
      if(!p || p.toBlock!==s.toBlock)tr.snaps.push(s);
      const prev=tr.snaps.length>1?tr.snaps.at(-2):null;
      const costsKnown=[s.bt,s.st,s.slip].every(x=>Number.isFinite(x)&&x>=0);
      const x=costsKnown?EX.scoreX({runUp:s.price/tr.price0,buyTax:s.bt,sellTax:s.st,slip:s.slip,
        delayS:s.ageS,progress:s.progress}):{X:null,parts:{unknownCosts:true}};
      const held=existingPosition(pos,t.token);
      const k=eventK(t,s,options.walletSets), gate=executionGate(t,now); tr.k=k;
      const r={token:t.token,platform:t.platform,E,Ek:KS.eForTier(E,k),K:k?.K,k,
        ageS:s.ageS,buyers:s.buyers,inflow:s.inflow,gross:s.gross,mcap:s.mcap,
        prev:prev&&{ageS:prev.ageS,buyers:prev.buyers,inflow:prev.inflow,gross:prev.gross,mcap:prev.mcap},
        enrich:{top1Share:s.top1Share,botShare:s.botShare,creatorBuy:s.creatorBuy},
        X:x.X,xParts:x.parts,held:held?.cost||0,globalHeld:!!held,s,entry,executionBlock:gate};
      delete entry.error; measurable.push(r);entry.latest={E,X:x.X,k,s,route,executionBlock:gate};
    } catch(e) { entry.error=String(e.message).slice(0,180);entry.decision={act:'skip',why:entry.error}; }
  }
  const w=EX.scoreW(measurable,{});
  const rows=w.rows.map(wr=>({...measurable.find(r=>r.token===wr.token),...wr}));
  const per={};for(const r of rows)if(r.globalHeld)per[r.platform]=(per[r.platform]||0)+1;
  // Original sizing/ranking first, then stricter execution gates. A held token is never initial-bought again.
  const picks=EL.pickT1(rows,per);
  for(const r of rows) {
    r.proposed={...r.d};
    if(r.executionBlock)r.d={act:'skip',size:0,why:r.executionBlock};
    else if(r.globalHeld)r.d={act:'hold',size:0,why:'GLOBAL_POSITION_EXISTS_USE_ORIGINAL_REVIEW'};
    r.entry.decision=r.d;
  }
  return {w,rows,picks:picks.filter(p=>!rows.find(r=>r.token===p.token)?.executionBlock&&!p.globalHeld),batch};
}
// Dry-run execution boundary: unconditionally incapable of submitting a transaction, including fake "fresh" fixtures.
export function simulateExecution(t,proposal,{now=Date.now(),spent=0,pos={},enabled:enable=false}={}) {
  const why=executionGate(t,now);
  if(why)return {act:'skip',why};
  if(!enable)return {act:'skip',why:'IMAGE_CONTEXT_DISABLED'};
  if(existingPosition(pos,t.token))return {act:'skip',why:'GLOBAL_POSITION_EXISTS'};
  if(!EX.capOk(spent,proposal.size||0,proposal.E||0))return {act:'skip',why:'GLOBAL_CAP'};
  return {act:'simulation_only',size:proposal.size||0,executed:false};
}

export function lastK(event,token) { return tracker(event,token).k ?? null; }
export async function beforeExecute(t,amount) {
  // Always enforce immutable replay flag, even for callers outside the new intake.
  if(t._replay || t.imageContext?.replay) return 'HISTORICAL_REPLAY_EXECUTION_FORBIDDEN';
  if(!t.imageContext)return null;
  if(!enabled())return 'IMAGE_CONTEXT_DISABLED';
  const gate=executionGate({...t,imageRoute:{ok:true}});if(gate)return gate;
  if(t.imageContext.path==='existing-new-token')return existingNewImage(t)?null:'ORIGINAL_NEW_TOKEN_120S_OR_MODE_REJECTED';
  // Never trust a queued route verdict; recheck the real amount immediately at the execution boundary.
  t.imageRoute=await defaultMarket.checkRoute(t,amount).catch(()=>({ok:false,why:'IMAGE_ROUTE_READ_FAILED'}));
  return executionGate(t);
}
