'use strict';
// 仅由 test_je_math08.py 在独立临时目录启动。只运行复制的浏览器模块或完整的服务端复算程序。
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
if (process.cwd() !== __dirname || path.basename(path.dirname(__dirname)) !== 'je-math08') {
  throw Error('请用 test_je_math08.py 创建合成测试副本');
}
const read = name => fs.readFileSync(name, 'utf8');
const ctx = vm.createContext({TextEncoder}, {codeGeneration: {strings:false, wasm:false}});
const server = process.argv[2] === 'replay';
function load(file, start, end=start) {
  const lines = read(file).split('\n');
  const exported = name => lines.findIndex(l => new RegExp('^\\s*(g|global)\\.'+name+'\\s*=').test(l));
  const a = start ? exported(start) : 0, b = exported(end);
  const i = start ? lines.findLastIndex((l,n) => n<a && /^\(function\s*\(/.test(l)) : 0;
  const j = lines.findIndex((l,n) => n>b && /^}\)\(typeof window/.test(l));
  if (i<0 || b<a || j<b) throw Error('无法定位 '+end);
  new vm.Script(lines.slice(i,j+1).join('\n'), {filename:file,lineOffset:i}).runInContext(ctx,{timeout:6000});
}
if (server) {
  new vm.Script(read('replay.js'), {filename:'replay.js'}).runInContext(ctx,{timeout:6000});
} else {
  load('engine.js',null,'JEDividendBridge');
  load('engine.js','JEValidate','JEBookOps');
  load('engine.js','JEPeriods');
  load('desk.js','JEInvestmentEngine','JEInvestmentData');
  for (const name of ['JECashPreprocess','JEPeriodImport','JEPeriodGeneration']) load('desk.js', name);
}

const {JEInvestmentEngine:I, JEInvestmentData:D} = ctx;
const prev = '2026-11-30', day = '2026-12-21', end = '2026-12-31', start = '2026-12-01';
const asset = {key:'USD|M08', name:'合成持仓', category:'secondary', ccy:'USD', ticker:'M08', market:'US'};
const bank = 'QA-M08', book = {id:'a', name:'QA-M08', period_kind:'month'};
const active = {...book, operating_start:'2026-07-01'};
const coa = ['1101','1211000','5100055','6100001','6100003','1299001','6199001']
  .map((code,i)=>({id:i+1,book_id:'a',code,entity:book.name,name:'QA'+code}));
const cash = ['USD','HKD'].map((currency,i)=>({id:10+i,book_id:'a',currency,entity:book.name,bank,
  cash_code:'1101',cash_name:'QA1101'}));
const policy = {fvAsset:'1299001',fvPnl:'6199001'};
const trade = (kind,key,date,qty,gross,fee,order)=>({kind,key,date,qty,gross,fee,order,asset:asset.key,
  ccy:'USD',bank,brokerAccount:'008',source_id:'a'.repeat(64),source_row:order+1,sheet_name:'Trades',
  tradeId:key,raw:{Exec_ID:key,Broker_Account:'008'}});
const buy = {...trade('BUY','BUY08',day,10,102.45,.11,1),price:10.245,sourceLocal:102.56,settleDate:'2026-12-22'};
const prior = {...buy,date:prev,settleDate:start};
const sale = {...trade('SELL','SELL08',end,7,84,.07,2),price:12,sourceLocal:83.93,settleDate:'2027-01-04'};
const exit = trade('SELL','EXIT08','2027-01-04',3,39,.03,3);
const opening = trade('OPENING','OPEN08','2026-10-01',10,102.45,0,1);
const calc = (events,opts={})=>I.replay({book:active,coa,cash,policy,assets:[asset],events,...opts});
const drafts = rows => rows.map(j=>[j.key,j.date,j.source_row,j.wac??null,
  j.lines.map(l=>[l.role,l.dr_cr,l.amount_cents,l.usd_cents])]);
function state(events, owner=book, assets=[asset]) {
  const stores = Object.fromEntries(ctx.JEBooks.stores.map(n=>[n,[]]));
  const meta = (type,value)=>stores.meta.push({id:100+stores.meta.length,book_id:'a',key:'inv.'+type,value});
  Object.assign(stores,{books:[{...owner}],coa,bank_accounts:cash});
  assets.forEach(a=>meta('asset',a));
  events.forEach(e=>meta('event',e));
  meta('policy',{key:'policy',accounts:policy});
  const data = {_ver:4,_rev:1,stores};
  ctx.JEQuality.ensure(data,'a');
  return data;
}
async function generate(data, from=start, to=end) {
  const scope = {book_id:'a',kind:'month',mode:'generate',start:from,end:to,categories:['investment']};
  const before = JSON.stringify(data);
  const direct = D.generation(data,'a',to,false,false,{fromDate:from});
  let posted, reason;
  if (server) {
    const r = await ctx.replayAuthority({data,locks:{},request:{type:'posting',scope,books:['a']}});
    posted = r.invest;
    reason = r.reason;
  } else {
    const plan = await ctx.JEPeriodGeneration.plan(data,
      {bookId:'a',period:{kind:'month',start:from,end:to},types:['investment']},{});
    const saved = new Set(D.input(data,'a').saved.map(j=>j.key));
    posted = (plan.candidate?.stores.meta||[]).filter(m=>m.key==='inv.journal'&&!saved.has(m.value.key));
    reason = plan.result.issues.find(i=>i.severity!=='warning')?.message;
  }
  if (JSON.stringify(data)!==before) throw Error('生成修改了原输入');
  return {direct:direct.ready.map(j=>j.key),issues:direct.issues.map(i=>[i.event.key,i.reason]),
    posted:drafts(posted.map(m=>m.value)),reason:reason||'',docs:posted};
}
async function main() {
  const result = {};
  const partial = calc([sale,buy]), all = calc([exit,sale,buy]);
  result.wac = [partial.rows[1].effect.costOutU,partial.positions[0].costU,
    partial.rows[1].effect.realizedU,all.rows[2].effect.costOutU];
  const pos = all.positions[0];
  result.exit = [pos.qty,pos.costU,pos.feeU,pos.realizedU,all.rows.reduce((sum,r)=>sum+r.effect.cashU,0)];
  const hk = {...asset,key:'HKD|M08',ccy:'HKD'};
  const foreign = (e,gross,fee,rate)=>({...e,ccy:'HKD',asset:hk.key,gross,fee,rate,sourceLocal:null});
  result.fx = calc([foreign(buy,780,7.8,7.8),foreign(sale,644,8,8),foreign(exit,240,2.4,8)],{assets:[hk]})
    .rows.map(({effect:x})=>[x.costOutC,x.costOutU,x.cashU,x.realizedU,x.fxU,x.feeU,x.qtyEnd]);
  const fv = calc([{...opening,gross:100,carryOpeningFV:true,markValue:120,markUsd:120},
    {...sale,date:'2026-12-29',fee:0,sourceLocal:null},{...exit,kind:'MARK',date:end,markValue:42,markUsd:42}]);
  result.fv = [fv.rows.map(r=>r.effect.fvU),fv.positions[0].costU,fv.positions[0].fvU,
    fv.rows[2].draft.lines.map(l=>(l.dr_cr==='D'?1:-1)*l.usd_cents)];
  const bad = calc([buy,{...sale,qty:11},exit]);
  result.holds = [bad.rows.map(r=>r.status),bad.positions[0].costU,bad.positions[0].qty,
    bad.rows[2].issues[0].includes(sale.key),calc([buy,{...sale,ccy:'HKD'}]).rows[1].status,
    calc([{...buy,qty:.123456789}]).rows[0].status];
  result.ratios = JSON.parse(read('ratios.json')).map(([qty,sold,c,u])=>{
    const run = calc([{...foreign(opening,c/100,0,8),qty,grossUsd:u/100},
      {...foreign(sale,84,0,8),qty:sold}],{assets:[hk]});
    const x = run.rows[1].effect;
    if (!x) throw Error(JSON.stringify(run.rows.map(r=>r.issues)));
    return [x.costOutC,x.costOutU,run.positions[0].costC,run.positions[0].costU];
  });

  const cases = result.cases = {};
  async function run(key,data,...args) {
    const {docs,...view} = await generate(data,...args);
    cases[key] = view;
    return docs;
  }
  await run('batch',state([sale,buy]));
  await run('sameDay',state([{...sale,key:'A-SELL'},{...buy,key:'Z-BUY',date:end,settleDate:end}],active));
  await run('primary',state([sale,buy],book,[{...asset,category:'primary'}]));
  await run('noPrior',state([sale,prior],active));
  const old = state([sale,prior]);
  await run('noStart',old);
  old.stores.meta.push(...await run('november',old,'2026-11-01',prev));
  await run('restored',old);
  await run('opening',state([sale,opening],active));
  await run('history',state([sale,prior],{...book,operating_start:start,review_through:end,
    history_reference:{start:'2026-11-01',end:prev}}));
  const archive = {id:250,key:'historical_opening_tb',book_id:'a',value:{archive_mode:'source_final',
    source_id:'d'.repeat(64),status:'verified',archive_period:{start:'2026-11-01',end:prev},
    reference_date:prev,rows:[{reference:9000},{reference:-9000}]}};
  const historic = state([prior,sale]);
  historic.stores.meta.push(archive);
  await run('archive',historic);
  const unconfirmed = structuredClone(historic);
  unconfirmed.stores.meta.at(-1).value.status='pending';
  await run('unconfirmed',unconfirmed);
  const anchor = {...opening,date:start,gross:90,grossUsd:90,carryOpeningFV:true,markValue:100,markUsd:100,
    raw:{Opening_Anchor_As_Of:prev,Opening_Scope:'ACCOUNT',Opening_FV_Asset_Code:policy.fvAsset,
      Opening_FV_PnL_Code:policy.fvPnl,Original_SHA256:'b'.repeat(64),Opening_Holding_SHA256:'c'.repeat(64),
      Original_File:'M08.xlsx',Original_Locator:'A2',Opening_Holding_File:'M08.xlsx',Opening_Holding_Locator:'A3'}};
  anchor.golden={basis:D.goldenBasis(anchor),reason:'合成期初已核对'};
  const anchored=state([prior,anchor,sale],{...book,operating_start:start});
  anchored.stores.meta.push(archive);
  await run('anchor',anchored);
  const badAnchor=structuredClone(anchored);
  badAnchor.stores.meta.find(m=>m.value.key===anchor.key).value.gross=85;
  await run('brokenAnchor',badAnchor);
  await run('ignored',state([opening,{...prior,ignored:true},sale],active));
  await run('missingSale',state([opening,{...sale,key:'FIRST',date:prev,qty:2,price:42},sale]));
  await run('moreCost',state([opening,prior,sale]));
  const other = {...asset,key:'USD|B08',ticker:'B08'};
  await run('otherAsset',state([prior,sale,{...opening,asset:other.key,key:'OB'},
    {...sale,key:'SB',asset:other.key}],book,[asset,other]));
  await run('split',state([opening,{...prior,kind:'SPLIT',qtyBefore:10,qtyAfter:20},
    {...sale,qty:14,price:6}],active));
  await run('mark',state([prior,{...sale,kind:'MARK',markValue:124,markUsd:124}],active));
  const locked = D.generation(state([buy,sale],active),'a',end,false,false,{fromDate:start,cutoffFor:()=>day});
  result.locked = {ready:locked.ready.map(j=>j.key),issues:locked.issues.map(i=>i.reason)};
  const single = D.generation(state([buy,sale],active),'a',end,false,true);
  result.dayOnly = {ready:single.ready.map(j=>j.key),issues:single.issues.map(i=>i.reason)};
  process.stdout.write(JSON.stringify(result));
}
main().catch(err=>{console.error(err);process.exitCode=1;});
