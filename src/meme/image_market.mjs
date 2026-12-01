// Read-only BSC/Pancake V2 adapter. No wallet, signer, lib.mjs, env or private endpoint imports.
// Unsupported AMMs / missing archive data / ambiguous beneficiaries throw, NEVER become zero risk.
import { ethers } from 'ethers';
import {verifyOrigin} from './image_platform.mjs';
export const A = {
  factory: '0xca143ce32fe78f1f7019d7d551a6402fc5350c73',
  router: '0x10ed43c718714eb63d5aa57b78b54704e256024e',
  wbnb: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
  usdt: '0x55d398326f99059ff775485246999027b3197955',
  portal: '0xe2ce6ab80874fa9fa2aae65d277dd6b8e65c9de0'
};
const lc = x => String(x).toLowerCase(), qty = ethers.toQuantity;
export const EI = new ethers.Interface(['function name() view returns(string)','function symbol() view returns(string)',
  'function balanceOf(address) view returns(uint256)','function allowance(address,address) view returns(uint256)',
  'function decimals() view returns(uint8)','function totalSupply() view returns(uint256)',
  'event Transfer(address indexed from,address indexed to,uint256 value)']);
export const FI = new ethers.Interface(['function getPair(address,address) view returns(address)']);
export const RI = new ethers.Interface(['function getAmountsOut(uint256,address[]) view returns(uint256[])']);
export const VI = new ethers.Interface(['function factory() view returns(address)','function token0() view returns(address)',
  'function token1() view returns(address)','function getReserves() view returns(uint112,uint112,uint32)',
  'event Swap(address indexed sender,uint256 amount0In,uint256 amount1In,uint256 amount0Out,uint256 amount1Out,address indexed to)']);
export function publicRPC(endpoint = 'https://bsc.publicnode.com') {
  // Explicit public-only default; never consume process.env or discover credentials.
  if (endpoint !== 'https://bsc.publicnode.com') throw Error('PUBLIC_ENDPOINT_ONLY');
  let id = 0;
  return async (method, params = []) => {
    if ((method==='eth_call'||method==='eth_getCode')&&params[1]!=='latest')throw Error('PUBLIC_ARCHIVE_ACCESS_NOT_AVAILABLE_NO_RETRY');
    if (!['eth_chainId','eth_blockNumber','eth_getBlockByNumber','eth_getCode','eth_getLogs','eth_call','eth_getTransactionReceipt','eth_getTransactionByHash'].includes(method)) throw Error('READ_ONLY_RPC');
    const r = await fetch(endpoint, { method:'POST', headers:{'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:++id,method,params}), signal:AbortSignal.timeout(15000) });
    const j = await r.json(); if (!r.ok || j.error || j.result == null) { const e=new Error('PUBLIC_RPC_READ_FAILED:'+method); e.method=method;e.httpStatus=r.status;e.rpcCode=j.error?.code;e.reason=j.error?.message||'empty result'; throw e; }
    return j.result;
  };
}
export class Market {
  constructor(rpc = publicRPC(), discover = null, options = {}) { this.rpc = rpc; this.discover = discover; this.options=options; this.blocks = new Map(); this.rc = new Map(); this.readCache=new Map(); }
  async read(to, i, fn, args = [], block = 'latest') {
    if(block==='latest'&&this.options.asOf)block=await this.evaluationHead();
    const tag=typeof block==='number'?qty(block):block,data=i.encodeFunctionData(fn,args),key=tag+':'+to.toLowerCase()+':'+data;
    const job=async()=>{const raw=await this.rpc('eth_call',[{to,data},tag]);const v=i.decodeFunctionResult(fn,raw);return v.length===1?v[0]:v;};
    if(tag==='latest')return job();
    if(!this.readCache.has(key))this.readCache.set(key,job().catch(e=>{this.readCache.delete(key);throw e;}));
    return this.readCache.get(key);
  }
  async block(n) { if (!this.blocks.has(n)) {const b=await this.rpc('eth_getBlockByNumber',[qty(n),false]);if(!b?.timestamp)throw Error('BLOCK_TIMESTAMP_UNAVAILABLE');this.blocks.set(n,b);} return this.blocks.get(n); }
  async head() { if (Number(await this.rpc('eth_chainId',[])) !== 56) throw Error('UNSUPPORTED_CHAIN'); return Number(await this.rpc('eth_blockNumber',[])); }
  // Exact first block at/after event; no "now minus age" shortcuts or creation-time substitution.
  async eventBlock(at, head) {
    const time = Date.parse(at) / 1000;
    if (!Number.isFinite(time) || Number((await this.block(head)).timestamp) < time) throw Error('EVENT_AFTER_CHAIN_HEAD');
    let lo = 1, hi = head;
    while (lo < hi) { const mid = Math.floor((lo+hi)/2); if (Number((await this.block(mid)).timestamp) < time) lo = mid+1; else hi=mid; }
    return lo;
  }
  async evaluationHead() {
    const head=await this.head();if(!this.options.asOf)return head;
    if(this.asOfBlock!=null)return this.asOfBlock;
    const boundary=await this.eventBlock(this.options.asOf,head);
    this.asOfBlock=Number((await this.block(boundary)).timestamp)>Date.parse(this.options.asOf)/1000?boundary-1:boundary;return this.asOfBlock;
  }
  async created(token, head) {
    if (await this.rpc('eth_getCode',[token,'latest']) === '0x') throw Error('NO_TOKEN_CODE');
    if(this.options.creation==='unknown')return {block:null,blockTime:null,creationStatus:'unknown',creationReason:'ARCHIVE_CODE_UNAVAILABLE_NOT_PAIR_AGE'};
    let lo=1, hi=head;
    while (lo < hi) { const mid=Math.floor((lo+hi)/2), code=await this.rpc('eth_getCode',[token,qty(mid)]); if (code==='0x') lo=mid+1; else hi=mid; }
    return { block:lo, blockTime:Number((await this.block(lo)).timestamp),creationStatus:'verified-archive-code' };
  }
  async verifyPair(address, token) {
    const [factory,t0,t1] = await Promise.all(['factory','token0','token1'].map(f=>this.read(address,VI,f)));
    const token0=lc(t0), token1=lc(t1);
    if (lc(factory)!==A.factory || ![token0,token1].includes(lc(token)) || lc(await this.read(A.factory,FI,'getPair',[token0,token1]))!==lc(address)) throw Error('UNVERIFIED_OR_UNSUPPORTED_AMM');
    return { address:lc(address), token0, token1, quote: token0===lc(token)?token1:token0 };
  }
  async pairs(token) {
    const hints = new Set();
    for (const q of [A.wbnb,A.usdt]) { const p=lc(await this.read(A.factory,FI,'getPair',[token,q])); if (p!==ethers.ZeroAddress) hints.add(p); }
    // External API supplies hints ONLY. Every pair must prove canonical factory membership.
    if (this.discover) for (const p of await this.discover(token)) hints.add(lc(p));
    const pairs=[];
    for (const p of hints) pairs.push(await this.verifyPair(p,token));
    if (!pairs.length) throw Error('NO_VERIFIED_V2_POOLS');
    return pairs;
  }
  async resolve(c, q) {
    if (c.chain !== 'bsc' || !/^0x[0-9a-fA-F]{40}$/.test(c.address)) throw Error('UNSUPPORTED_CHAIN_OR_ADDRESS');
    const token=lc(c.address), head=await this.evaluationHead();
    const [name,symbol,decimals,supply,created] = await Promise.all([
      this.read(token,EI,'name'),this.read(token,EI,'symbol'),this.read(token,EI,'decimals'),this.read(token,EI,'totalSupply'),this.created(token,head)]);
    let origin=null,originError=null;try{origin=await verifyOrigin(this,this.options.originLookup?.(token),token,head);}catch(e){originError=String(e.message).slice(0,140);}
    let pairs=[],poolError=null;try{pairs=await this.pairs(token);}catch(e){poolError=e.message;}
    if(!pairs.length&&!origin) { /* metadata still enters E scoring; market error stays explicit */ }
    const born=origin||created;
    const from=Math.max(born.block||0,await this.eventBlock(q.event_at,head));
    return { token,name,symbol,decimals:Number(decimals),supply:supply.toString(),...born,pairs,poolError,originError,
      // Origin is NOT guessed from address suffix or token marketing. Unknown origin cannot execute.
      platform:origin?.platform||'dex',modeClass:origin?.modeClass||'image-pancake-v2-unverified-origin',mode:origin?.mode||'image-pancake-v2',
      ...(origin||{}),
      imageContext:{id:q.event_id,key:q.event_id+':bsc:'+token,eventAt:q.event_at,eventBlock:from,replay:q.replay},
      imageRoute:{ok:false,why:'IMAGE_ROUTE_NOT_YET_CHECKED'} };
  }
  async reserves(p, block) { const [a,b]=await this.read(p.address,VI,'getReserves',[],block); if (!(a>0n && b>0n)) throw Error('NO_LIQUIDITY'); return [a,b]; }
  // Mark quote flow in BNB using historical, verified conversion reserves at the Swap block.
  // Raw atomic units cancel correctly even for non-18-decimal quote assets. No native tx.value heuristic.
  async toBNB(quote, amount, block) {
    if (quote===A.wbnb) return Number(ethers.formatEther(amount));
    const bridge=async (x,y,amt)=>{
      const addr=lc(await this.read(A.factory,FI,'getPair',[x,y],block));
      if (addr===ethers.ZeroAddress) throw Error('QUOTE_ASSET_NO_BNB_CONVERSION');
      const p=await this.verifyPair(addr,x), [r0,r1]=await this.reserves(p,block);
      const [rin,rout]=p.token0===x?[r0,r1]:[r1,r0]; return amt*rout/rin;
    };
    let out;
    // Use one canonical path, not a marketing USD price or a best-of historical lookahead.
    const direct=lc(await this.read(A.factory,FI,'getPair',[quote,A.wbnb],block));
    if (direct!==ethers.ZeroAddress) out=await bridge(quote,A.wbnb,amount);
    else if (quote!==A.usdt) out=await bridge(A.usdt,A.wbnb,await bridge(quote,A.usdt,amount));
    else throw Error('QUOTE_ASSET_NO_BNB_CONVERSION');
    return Number(ethers.formatEther(out));
  }
  async logs(address, from, to, topic) {
    const logs=[];
    // operational RPC chunking only, not a trading threshold
    for (let b=from;b<=to;b+=200) logs.push(...await this.rpc('eth_getLogs',[{address,topics:[topic],fromBlock:qty(b),toBlock:qty(Math.min(to,b+199))}]));
    return logs;
  }
  async receipt(hash) { if (!this.rc.has(hash)) this.rc.set(hash,await this.rpc('eth_getTransactionReceipt',[hash])); return this.rc.get(hash); }
  async snapshot(t, now=Date.now()) {
    const head=await this.evaluationHead();
    const headAt=Number((await this.block(head)).timestamp);
    if(!t.pairs?.length)throw Error(t.poolError||'NO_VERIFIED_SWAP_POOL');
    // No partial scans: if any pool, receipt, conversion, or log is unreadable the snapshot fails closed.
    const rows=[]; const known=new Set(t.pairs.map(p=>p.address));
    const poolLogCounts=new Map(t.pairs.map(p=>[p.address,0]));
    const groups=new Map();
    for (const p of t.pairs) for (const l of await this.logs(p.address,t.imageContext.eventBlock,head,VI.getEvent('Swap').topicHash)) {
      if (l.removed) throw Error('REORG_LOG');
      if (lc(l.address)!==p.address || Number(l.blockNumber)<t.imageContext.eventBlock || Number(l.blockNumber)>head) throw Error('INVALID_SWAP_LOG');
      poolLogCounts.set(p.address,poolLogCounts.get(p.address)+1);
      const e=VI.parseLog(l).args, zero=p.token0===t.token;
      const tokenIn=zero?e.amount0In:e.amount1In,tokenOut=zero?e.amount0Out:e.amount1Out;
      const quoteIn=zero?e.amount1In:e.amount0In,quoteOut=zero?e.amount1Out:e.amount0Out;
      if ((tokenOut>0n && quoteIn>0n && tokenIn===0n && quoteOut===0n) || (tokenIn>0n && quoteOut>0n && tokenOut===0n && quoteIn===0n)) {
        const x=groups.get(l.transactionHash)||{logs:[],inflow:0,gross:0,block:Number(l.blockNumber)};
        const buy=tokenOut>0n, v=await this.toBNB(p.quote,buy?quoteIn:quoteOut,Number(l.blockNumber));
        x.inflow+=buy?v:-v; x.gross+=v; x.logs.push(l); groups.set(l.transactionHash,x);
      } else throw Error('AMBIGUOUS_SWAP_DIRECTION');
    }
    const hashes=[...groups.keys()];let cursor=0;
    await Promise.all(Array.from({length:Math.min(4,hashes.length)},async()=>{while(cursor<hashes.length)await this.receipt(hashes[cursor++]);}));
    for (const [hash,x] of groups) {
      const rc=await this.receipt(hash); if (Number(rc.status)!==1 || rc.blockHash!==x.logs[0].blockHash || (await this.block(x.block)).hash!==rc.blockHash) throw Error('INVALID_SWAP_RECEIPT');
      const net=new Map();
      for (const l of rc.logs) if (lc(l.address)===t.token && l.topics[0]===EI.getEvent('Transfer').topicHash) {
        const e=EI.parseLog(l).args; const f=lc(e.from),to=lc(e.to);
        net.set(f,(net.get(f)||0n)-e.value); net.set(to,(net.get(to)||0n)+e.value);
      }
      const exclude=new Set([...known,A.router,A.portal,ethers.ZeroAddress,t.token]);
      const positive=[...net].filter(([a,v])=>!exclude.has(a)&&v>0n), negative=[...net].filter(([a,v])=>!exclude.has(a)&&v<0n);
      // No router-as-buyer counting; no guessing among split outputs, fee recipients, or bundled wallets.
      const options=x.inflow>0?positive:negative;
      const sender=lc(rc.from), item=options.find(([a])=>a===sender);
      if (!item) throw Error('AMBIGUOUS_SWAP_BENEFICIARY');
      const amount=Number(ethers.formatUnits(item[1]>0n?item[1]:-item[1],t.decimals));
      rows.push({wallet:item[0],tok:amount,buy:x.inflow>0,inflow:x.inflow,gross:x.gross,block:x.block,hash});
    }
    rows.sort((a,b)=>a.block-b.block || a.hash.localeCompare(b.hash));
    const m=swapMetrics(rows,t.creator), prices=[];
    for (const p of t.pairs) { const [r0,r1]=await this.reserves(p,head), tr=p.token0===t.token?r0:r1,qr=p.token0===t.token?r1:r0;
      const reserveBNB=await this.toBNB(p.quote,qr,head); prices.push({price:reserveBNB/Number(ethers.formatUnits(tr,t.decimals)),liquidityBNB:2*reserveBNB}); }
    // No weighting by lifetime turnover: current verified pool liquidity only.
    const liq=prices.reduce((s,p)=>s+p.liquidityBNB,0);
    const price=prices.reduce((s,p)=>s+p.price*p.liquidityBNB,0)/liq;
    if (!(price>0 && liq>0)) throw Error('NO_PRICE_OR_LIQUIDITY');
    const eventPrices=[];
    for (const p of t.pairs) { const [r0,r1]=await this.reserves(p,t.imageContext.eventBlock), tr=p.token0===t.token?r0:r1, qr=p.token0===t.token?r1:r0;
      const endRes=await this.reserves(p,head);
      if(!poolLogCounts.get(p.address)&&(r0!==endRes[0]||r1!==endRes[1]))throw Error('EVENT_LOG_INDEX_INCONSISTENT_RESERVES_CHANGED');
      const reserveBNB=await this.toBNB(p.quote,qr,t.imageContext.eventBlock);
      eventPrices.push({price:reserveBNB/Number(ethers.formatUnits(tr,t.decimals)),weight:2*reserveBNB}); }
    const eventPrice=eventPrices.reduce((s,p)=>s+p.price*p.weight,0)/eventPrices.reduce((s,p)=>s+p.weight,0);
    if(!(eventPrice>0))throw Error('NO_EVENT_BASELINE_PRICE');
    const s={...m,price,eventPrice,mcap:price*Number(ethers.formatUnits(t.supply,t.decimals)),liquidityBNB:liq,
      ageS:Math.max(0,headAt-Date.parse(t.imageContext.eventAt)/1000), tokenAgeS:t.blockTime==null?null:headAt-t.blockTime,
      fromBlock:t.imageContext.eventBlock,toBlock:head,eventAt:t.imageContext.eventAt,blockTime:t.blockTime,
      // Taxes / sellability must not silently default to zero.
      bt:null,st:null,slip:null,grad:true,progress:100,asOf:now};
    return s;
  }
  async checkRoute(t, amount) {
    const paths=[[A.wbnb,t.token],[A.wbnb,A.usdt,t.token],...(t.pairs||[]).filter(p=>![A.wbnb,A.usdt].includes(p.quote)).flatMap(p=>[[A.wbnb,p.quote,t.token],[A.wbnb,A.usdt,p.quote,t.token]])];
    const quotes=[];
    for (const path of paths) { try {
      const a=ethers.parseEther(String(amount)),b=await this.read(A.router,RI,'getAmountsOut',[a,path]);
      const out=b[b.length-1]; if (!(out>0n)) continue;
      const back=await this.read(A.router,RI,'getAmountsOut',[out,[...path].reverse()]);
      if (!(back[back.length-1]>0n)) continue;
      const tiny=await this.read(A.router,RI,'getAmountsOut',[ethers.parseEther('0.001'),path]);
      const slip=Math.max(0,1-Number(out)/(Number(tiny[tiny.length-1])*amount/0.001));
      quotes.push({path,buyTokens:out.toString(),sellBackBNB:Number(ethers.formatEther(back[back.length-1])),slip});
    } catch { /* failed route is not a successful zero-cost route */ } }
    if (!quotes.length) return {ok:false,why:'NO_ROUNDTRIP_QUOTE'};
    const best=quotes.sort((a,b)=>b.sellBackBNB-a.sellBackBNB)[0];
    // getAmountsOut alone does NOT test transfer tax, blacklist, honeypot, or executable sell.
    // Original ft generic DEX entry is outside normal E/W/X (fastgrad is a DIFFERENT strategy).
    // Until origin + effective-tax/sell simulation + approved liquidity policy exist, reject normally.
    return {ok:false,why:'DEX_ORIGIN_SELL_SIMULATION_LIQUIDITY_POLICY_UNVERIFIED',quote:best,
      effectiveBuyTax:null,effectiveSellTax:null,sellSimulation:'not_verified',liquidityRisk:'policy_missing'};
  }
}
export function swapMetrics(rows, creator='') {
  const buys=new Map(), sold=new Map(), order=[], blocks={}; let inflow=0,gross=0;
  for (const r of rows) { inflow+=r.inflow;gross+=r.gross;
    if (r.buy) { const b=buys.get(r.wallet)||{tok:0,block:r.block}; b.tok+=r.tok;buys.set(r.wallet,b);if(!order.includes(r.wallet))order.push(r.wallet); }
    else sold.set(r.wallet,(sold.get(r.wallet)||0)+r.tok); }
  let buyers=0,total=0,top=0;
  for(const [a,b] of buys) { if(b.tok-(sold.get(a)||0)>b.tok*0.05)buyers++;total+=b.tok;top=Math.max(top,b.tok);(blocks[b.block]||=[]).push(b.tok); }
  let bot=0;for(const arr of Object.values(blocks)){arr.sort((a,b)=>a-b);for(let i=0;i+2<arr.length;i++)if(arr[i]>0&&arr[i+2]/arr[i]<1.02){bot+=arr.length;break;}}
  const early=order.slice(0,10);
  return {buyers,sellers:sold.size,inflow,gross,top1Share:total?top/total:0,botShare:buys.size?bot/buys.size:0,
    creatorBuy:buys.has(lc(creator)),earlyExit:early.length?early.filter(a=>(sold.get(a)||0)>0.5*buys.get(a).tok).length/early.length:0,
    walletFlows:[...buys].map(([address,b])=>({address,bought:b.tok,sold:sold.get(address)||0}))};
}
export async function discoverDexPairs(token) {
  const r=await fetch('https://api.dexscreener.com/tokens/v1/bsc/'+token,{signal:AbortSignal.timeout(15000)});
  if(!r.ok)throw Error('PAIR_DISCOVERY_FAILED');const j=await r.json();
  return j.filter(p=>p.chainId==='bsc'&&p.dexId==='pancakeswap'&&(!p.labels?.length||p.labels.includes('v2'))).map(p=>p.pairAddress);
}
