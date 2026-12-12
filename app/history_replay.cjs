// Only load the pinned accounting IIFEs. No browser, storage adapter, live book or SQL client.
'use strict';
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const {createHash,webcrypto}=require('node:crypto');
const context=vm.createContext({TextEncoder,TextDecoder,crypto:webcrypto,atob,btoa},{codeGeneration:{strings:false,wasm:false}});
function load(file,hash){
  const js=fs.readFileSync(path.join(__dirname,'engines/je92',file),'utf8').replaceAll('\r\n','\n');
  if(createHash('sha256').update(js).digest('hex')!==hash)throw Error('JE module changed');
  return js;
}
const main=load('engine.js','cb4d7a40aa66000310409674d9c345221181903da8e9a2592e8907cdb29e5cfb').split('\n');
const desk=load('desk.js','761994f5cc9b8866e420c99aa71e82d9a97c2078e5f24b3b1a3ba5654e16a0ba');
function run(js,filename,lineOffset=0){new vm.Script(js,{filename,lineOffset}).runInContext(context,{timeout:10000});}
for(const [a,b] of [[1,5420],[6925,9510],[11688,11765]])run(main.slice(a-1,b).join('\n'),'engine.js',a-1);
const wanted=new Set(['JEInvestmentEngine','JEInvestmentData','JEImportRows','JEClosure','JEInvestmentExports','JEReportData','JEBusinessLedger']);
for(const m of desk.matchAll(/^\(function\s*\((?:g|global)\)\s*\{[^]*?^\}\)\(typeof window[^\n]+/gm)){
  const key=m[0].match(/^  (?:g|global)\.(JE\w+)\s*=/m)?.[1];
  if(!wanted.delete(key))continue;
  run(m[0],'desk.js',desk.slice(0,m.index).split('\n').length-1);
}
if(wanted.size)throw Error('Missing JE module '+[...wanted]);
const {JEReports:R,JEInvestmentEngine:I,JEReportData:Reports,JEInvestmentExports:Exports}=context;
const {data,start,end,soiStart=start}=JSON.parse(fs.readFileSync(0,'utf8'));
const s=data.stores, books=[], inputs=[];
const day=(date,n)=>new Date(Date.parse(date+'T00:00:00Z')+86400000*n).toISOString().slice(0,10);
function journal(v){
  return {id:v.report_id,no:v.no,date:v.date,fx:v.fx,lines:v.lines.map(l=>({
    code:l.code,currency:l.currency,side:l.dr_cr,native:l.historical_native_missing||l.historical_report_only?null:l.amount_cents,
    usd:l.usd_cents,account:l.account}))};
}
function make(kind,book,from=start,to=end){
  const p=Reports.prepare(data,kind,{bookIds:[book.id],start:from,end:to});
  const r=p.compute(book.id);
  if(!r.data)throw Error(r.reason||kind);
  return r.data;
}
function guard(rec,stage,fn){
  try{fn();}catch(e){
    rec.issues.push(stage);
    if(process.argv.includes('--debug'))console.error(stage,String(e.message).substring(0,130));
  }
}
const prior=day(start,-1);
for(const book of s.books){
  const entry={id:book.id,name:book.name,tb:null,bank:[],vouchers:[],issues:[],investment:[],notes:null};
  books.push(entry);
  let current=null;
  guard(entry,'journal',()=>{
    const d=make('journal',book);
    current=d.vouchers;
    entry.vouchers=current.map(journal);
    if(d.bad)entry.issues.push('journal-balance');
  });
  guard(entry,'bank',()=>{
    const flows=new Map();
    for(const f of s.flows){
      if(f.book_id!==book.id||f.id==null)continue;
      const amount=[f.amount_rounded_override,f.amount_rounded,f.amount].find(x=>x!=null&&x!=='');
      const value=['string','number'].includes(typeof amount)&&String(amount).trim()&&Number.isFinite(Number(amount))
        ?context.JEEngine.toCents(amount):null;
      flows.set(f.id,flows.has(f.id)||!Number.isSafeInteger(value)?null:value);
    }
    entry.bank=make('bank',book).rows.map(r=>({status:r.status,currency:r.currency,opening:r.openingCents,closing:r.actualCents,
      institution:r.bank,account:r.acct,openingID:r.opening_id,priorID:r.opening_check_id,endingID:r.ending_id,
      expected:r.expectedCents,ids:r.flow_ids,movements:r.flow_ids.map(id=>flows.get(id)??null),
      receipts:r.receiptsCents,payments:r.paymentsCents,diff:r.diffCents,flows:r.flow_ids.length}));
  });
  guard(entry,'source',()=>{
    const local=Object.fromEntries(Object.entries(s).map(([k,rows])=>[k, rows.filter(x=>x.book_id===book.id)]));
    const master={...context.JEWorkpaper.normalizeMaster(local),
      dailyFx:context.JEEngine.dailyCashFx(s.meta,book.id),fxNativeRounding:context.JEEngine.cashFxRounding(s.meta,book.id)};
    const validation=context.JEValidate.buildValidation(local,master);
    const mismatches=new Map(validation.totals.srcMismatch.map(x=>[x.no,x.msg]));
    entry.source=validation.totals.sourceChecks.flatMap((r,i)=>{
      const v=local.vouchers[i];
      if(v.date<start||v.date>end)return [];
      return [{uid:'cash:'+v.id,no:r.no,count:r.flow_ids.length,executed:r.executed,pass:r.pass,
        manual:!!v.manual_reason,reason:mismatches.get(r.no)||'',
        expected:r.expectedDebitCents,actual:r.actualDebitCents,basis:r.basis}];
    });
  });
  const basis=s.meta.filter(m=>m.book_id===book.id&&m.key==='historical_opening_tb');
  const stored=basis[0]?.value;
  if(basis.length===1&&stored&&current){
    guard(entry,'trial',()=>{
      const anchor=stored.archive_mode==='source_final'&&stored.reference_date<=prior?stored.reference_date:stored.date;
      if(!anchor||anchor>prior)throw Error('No suitable opening');
      let opening=R.storedTBOpening(stored,anchor,end);
      if(!opening?.length)throw Error('Opening not verified');
      entry.anchor=anchor;
      if(anchor<prior){
        const pre=make('journal',book,day(anchor,1),prior);
        const bridge=R.fullTrialBalance(book.name,day(anchor,1),prior,opening,pre.vouchers);
        opening=bridge.rows.map(r=>({code:r.code,name:r.name,cents:r.closing}));
        entry.broughtForward=pre.vouchers.length;
      }
      if(opening.reduce((t,r)=>t+BigInt(r.cents),0n)!==0n)entry.issues.push('opening-balance');
      const tb=R.fullTrialBalance(book.name,start,end,opening,current);
      entry.tb=tb.rows.map(({code,name,opening,debit,credit,closing})=>({code,name,opening,debit,credit,closing}));
      const codes=new Set(entry.tb.map(r=>r.code));
      entry.unlisted=s.coa.filter(a=>a.book_id===book.id&&!codes.has(String(a.code))).length;
    });
  }else if(basis.length||entry.vouchers.length||s.flows.some(r=>r.book_id===book.id&&r.date<=end))entry.issues.push('opening-required');
  else entry.noLedger=true;
  guard(entry,'investment',()=>{
    const {input,notes}=make('investment',book,soiStart);
    entry.positions=[];
    const assets=new Map(input.assets.map(a=>[a.key,a]));
    entry.notes=notes;
    inputs.push(input);
    const replay=I.replay(input,end),byKey=new Map(replay.rows.map(r=>[r.event.key,r]));
    for(const p of replay.positions){
      const a=assets.get(p.asset)||{};
      entry.positions.push({asset:p.asset,name:a.name,bbg:a.bbg||a.ticker||a.name,ccy:p.ccy,
        blocked:!!p.blocked,qty:p.blocked?null:p.qty,costU:p.blocked?null:p.costU,
        valueU:!p.blocked&&p.markValid?p.mark?.valueU:null,realizedU:p.blocked?null:p.realizedU});
    }
    for(const j of input.saved){
      if(j.date<start||j.date>end)continue;
      const row=byKey.get(j.key);
      entry.investment.push({key:j.key,date:j.date,match:!!row&&I.samePosting(j,row),lines:row?.draft?.lines?.length||0,
        kind:j.kind,status:row?.status||'missing'});
    }
  });
}
const result={books,start,end,soiStart,issues:[],soi:null};
guard(result,'soi',()=>{
  if(inputs.length!==books.length)throw Error('Incomplete investments');
  const soiHistory=s.meta.filter(r=>r.key==='soi.history');
  const valuationPrices=s.meta.filter(r=>r.key.startsWith('market.valuation_'));
  const u=Exports.computeUnifiedSOI(inputs,end,soiStart,{soiReference:{soiHistory,valuationPrices}});
  result.soi={totals:u.totals,items:u.items.map(it=>({book:it.book.id,asset:it.asset.key,name:it.name,
    subAccount:it.subAccount,deal:it.deal,bbg:it.bbg,currency:it.asset.ccy,qty:it.qty,costU:it.costU,fvU:it.fvU,
    uraU:it.uraU,realizedU:it.realizedU,costC:it.costC,fvC:it.fvC,category:it.asset.category}))};
});
process.stdout.write(JSON.stringify(result));
