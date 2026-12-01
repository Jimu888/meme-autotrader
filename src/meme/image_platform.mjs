// Reuse only EXISTING supported new-token origins. Read-only proof; no wallet imports.
import { MEME_DIR, CODE_MEME_DIR } from '../core/paths.mjs';
import fs from 'node:fs'; import {ethers} from 'ethers'; import {isStockQuote} from '../stock_quotes.mjs';
const D=MEME_DIR;
const lc=x=>String(x||'').toLowerCase();
// tokenized-stock quote pools (NVDAB/ANTB …) = same as BNB (mirrors live.mjs OKMODE + nvTradeable; kill switch NVDAB_AUTOBUY.off)
const stockQ=t=>{const q=lc(t.quote);if(/^0x[0-9a-f]{40}$/.test(q))return q;const mm=String(t.mode||'').match(/0x[0-9a-fA-F]{40}/);return mm?lc(mm[0]):null;};
export const originalMode=t=>{const m=t.modeClass||'';if(isStockQuote(stockQ(t))&&((t.platform==='flap'&&/^flap-v\d+-open-quote/.test(m))||(t.platform==='four'&&m==='four-classic-quote')))return fs.existsSync(D+'NVDAB_AUTOBUY.off')?'股票计价池：自动买已关闭（NVDAB_AUTOBUY.off）':null;if(t.platform==='flap')return /^flap-v\d+-open-bnb/.test(m)?null:'Flap 非 BNB 开放池（报价币 / NFT / agent）';if(t.platform==='four')return /four-classic-bnb|openfour/.test(m)?null:'four 报价币池';if(t.platform==='gang')return /^gang-v[123]/.test(m)?null:'GANG 未知模式';if(t.platform==='genius')return 'Genius 无买入路径';return '未知平台';};
export function existingNewImage(t,now=Date.now()) {return t?.imageContext?.path==='existing-new-token'&&t.originVerified===true&&Number.isFinite(t.blockTime)&&now/1000-t.blockTime>=0&&now/1000-t.blockTime<=120&&!originalMode(t);}
export function originLookup(file=D+'new_tokens.jsonl') {
 const map=new Map();if(fs.existsSync(file))for(const line of fs.readFileSync(file,'utf8').split('\n')){try{const r=JSON.parse(line);if(r.token)map.set(lc(r.token),r);}catch{}}
 return token=>map.get(lc(token));
}
const PORTAL='0xe2ce6ab80874fa9fa2aae65d277dd6b8e65c9de0',TM2='0x5c952063c7fc8610ffdb798152d69f0b9550762b';
const flapI=new ethers.Interface(JSON.parse(fs.readFileSync(CODE_MEME_DIR+'flap_portal_abi.json')).abi);
const fourI=new ethers.Interface(['event TokenCreate(address creator,address token,uint256 requestId,string name,string symbol,uint256 totalSupply,uint256 launchTime,uint256 launchFee)']);
const OPENFOUR='0xebe7b6c1089d9f72ad07f34e36d898e44e5e27f3',ofI=new ethers.Interface(['event TokenCreated(uint256 requestId, uint256 indexed presetId, address indexed creator, address indexed token, string name, string symbol, uint256 maxSupply, uint256 saleAmount, uint256 raiseAmount, uint256 initialPrice, address quoteAsset, address vault, address curveModule, address tradeModule, address migrateModule, address customData, address tokenModule, string tokenMetaUri, uint256 flags, bytes encodedTags)']);
const helper='0xf251f83e40a78868fcfa3fa4599dad6494e46034',helperI=new ethers.Interface(['function getTokenInfo(address) view returns(uint256 version,address tokenManager,address quote,uint256 lastPrice,uint256 tradingFeeRate,uint256 minTradingFee,uint256 launchTime,uint256 offers,uint256 maxOffers,uint256 funds,uint256 maxFunds,bool liquidityAdded)']);
const gang=new Map([
 ['0x315ba2e8952d06094cc636b2b84229fa32fb23a7',1],['0x1b8f3f69dfa0a7f63d308c7eb0fd38d8b099966e',2],
 ['0xf81c4e51c48466c6025b0165b1ea0f6978c712cb',2],['0x60aee38576035e757ded30ff8db8a8da476430c1',2],
 ['0x15cfd2dc8278fb87a1783ef42111618e20874365',3],['0x770331a9accdb53acb4a45b6c5b7d151fadce557',3],['0xe90851a90c6278e3d6e4c24320101f8b13d90a11',3]]);
const gangTopics={1:'0xe57a519fe6a031fac5d360f4b8ce246c86dd280b40dc37b68c0a7cc7394ef9c0',2:'0xd23a447045c377a966a79f59983bae21db7b92fead61df8ace4aea5628043791',3:'0x416fe98c8f1ea2977674a1a4ee6252eb72597a8392fc2d7d0599a2bf5d8fdb63'};
export async function verifyOrigin(m,meta,token,head) {
 if(!meta)return null;const block=Number(meta.block);if(!Number.isInteger(block)||block<=0||block>head)throw Error('INVALID_ORIGIN_BLOCK');
 const bt=Number((await m.block(block)).timestamp);let out;
 if(meta.platform==='flap'){
  const logs=await m.logs(PORTAL,block,block,flapI.getEvent('TokenCreated').topicHash);
  const found=logs.map(l=>{try{return flapI.parseLog(l);}catch{return null;}}).find(e=>e&&lc(e.args.token)===token);
  if(!found)throw Error('FLAP_CREATION_NOT_PROVEN');
  const st=await m.read(PORTAL,flapI,'getTokenV8Safe',[token]);
  if(lc(st.quoteTokenAddress)!==ethers.ZeroAddress)throw Error('ORIGINAL_MODE_REJECTS_QUOTE_POOL');
  // Detector's NFT gate is checked against the actual gate event in the creation block.
  const gates=await m.logs(PORTAL,block,block,flapI.getEvent('FlapNFTGated').topicHash);
  const gated=gates.some(l=>{try{return lc(flapI.parseLog(l).args[0])===token;}catch{return true;}});
  if(gated)throw Error('ORIGINAL_MODE_REJECTS_NFT_POOL');
  out={platform:'flap',modeClass:`flap-v${Number(st.tokenVersion)}-open-bnb-${Number(st.buyTaxRate)||Number(st.sellTaxRate)?'tax':'notax'}`,
    mode:`v${Number(st.tokenVersion)}:open:bnb:tax${Number(st.buyTaxRate)}/${Number(st.sellTaxRate)}`,creator:lc(found.args.creator),originStatus:Number(st.status)};
 }else if(meta.platform==='four'&&/four-classic-bnb/.test(meta.modeClass||'')){
  const logs=await m.logs(TM2,block,block,fourI.getEvent('TokenCreate').topicHash);
  const found=logs.map(l=>{try{return fourI.parseLog(l);}catch{return null;}}).find(e=>e&&lc(e.args.token)===token);
  if(!found)throw Error('FOUR_CREATION_NOT_PROVEN');const st=await m.read(helper,helperI,'getTokenInfo',[token]);
  if(lc(st.quote)!==ethers.ZeroAddress)throw Error('ORIGINAL_MODE_REJECTS_QUOTE_POOL');
  out={platform:'four',modeClass:'four-classic-bnb',mode:'tm2-bnb',creator:lc(found.args.creator),originStatus:st.liquidityAdded?'graduated':'internal'};
 }else if(meta.platform==='four'&&/openfour/.test(meta.modeClass||'')){
  const logs=await m.logs(OPENFOUR,block,block,ofI.getEvent('TokenCreated').topicHash);
  const found=logs.map(l=>{try{return ofI.parseLog(l);}catch{return null;}}).find(e=>e&&lc(e.args.token)===token);
  if(!found)throw Error('OPENFOUR_CREATION_NOT_PROVEN');
  const preset=String(found.args.presetId);if(!['1778027615723','1778027615735'].includes(preset)||!['0x0000000000000000000000000000000000000000','0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c'].includes(lc(found.args.quoteAsset)))throw Error('ORIGINAL_OPENFOUR_PRESET_OR_QUOTE_UNSUPPORTED');
  out={platform:'four',modeClass:preset==='1778027615735'?'openfour-agent-tax':'openfour-tax',mode:'openfour:'+preset,creator:lc(found.args.creator)};
 }else if(meta.platform==='gang'){
  let found;
  for(const [pad,v]of gang){const logs=await m.logs(pad,block,block,gangTopics[v]);const l=logs.find(l=>l.topics[1]&&'0x'+l.topics[1].slice(-40)===token);if(l){found={pad,v,l};break;}}
  if(!found)throw Error('GANG_CREATION_NOT_PROVEN');out={platform:'gang',modeClass:`gang-v${found.v}`,mode:`v${found.v}-${found.pad.slice(2,6)}`,creator:found.l.topics[2]?'0x'+found.l.topics[2].slice(-40):null};
 }else throw Error('ORIGIN_ADAPTER_NOT_IMPLEMENTED_OR_ORIGINAL_MODE_REJECTED');
 return {...out,block,blockTime:bt,creationStatus:'verified-creation-event',originVerified:true};
}
