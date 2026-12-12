'use strict';
// runtime\je-node.exe tests\je_engine_numbers07.cjs [解压根目录]
// 仅传入本文件构造的合成数据。独立预期用整数分，借正贷负。
// 直接调用固定模块，证据始终写在本测试所属仓库，解压副本只读。
const fs = require('node:fs');
const path = require('node:path');
const child = require('node:child_process');
const vm = require('node:vm');
const {createHash,randomUUID} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const {inflateSync} = require('node:zlib');
const repo = path.resolve(__dirname,'..');
const root = path.resolve(process.argv[2] || repo);
const out = path.join(repo,'.qa','je-numbers7');
const read = file => fs.readFileSync(path.join(root,file));
const hash = data => createHash('sha256').update(data).digest('hex');
const clone = x => JSON.parse(JSON.stringify(x));
const locked = {
  'app/engines/je92/engine.js':'cb4d7a40aa66000310409674d9c345221181903da8e9a2592e8907cdb29e5cfb',
  'app/engines/je_guard.py':'a727db31d4dd8f5e9bcee46634cee5c6ed47f6b1fe01a0053acc9a72cb8a902f',
  'runtime/je-node.exe':'9a4eb5f1c29c6a2e93852ead46b999e284a6a5ca8bab4d4e241d587d025a52de',
  replay_program:'a796e99d53fa7879de4a04204cb3a3f34f6cfde3cd9efc3ae7fc95f6510ea9d2'
};
function verified(file,bytes){
  if(hash(bytes)!==locked[file])throw Error('0092 指纹不符，停止装载 '+file);
  return bytes;
}
const node = path.join(root,'runtime','je-node.exe');
verified('runtime/je-node.exe',read('runtime/je-node.exe'));
if(fs.realpathSync(process.execPath)!==fs.realpathSync(node)){
  const run=child.spawnSync(node,[__filename,root],{cwd:repo,stdio:'inherit',windowsHide:true});
  if(run.error)throw run.error;
  process.exit(run.status??1);
}
const load = key => verified(key,read(key)).toString('utf8');
const js = load('app/engines/je92/engine.js');
const py = load('app/engines/je_guard.py');
const packed = /^REPLAY_CODE_B64 = '([^']+)'/m.exec(py)[1];
const replay = verified('replay_program',inflateSync(Buffer.from(packed,'base64'))).toString('utf8');
const ctx = vm.createContext({TextEncoder,crypto:{randomUUID}},{codeGeneration:{strings:false,wasm:false}});
function moduleRange(source,first,last,target=ctx){
  // 按固定指纹取完整 IIFE，保留原文及行号，无浏览器、文件和网络接口。
  const code=source.split('\n').slice(first-1,last).join('\n');
  new vm.Script(code,{filename:source===js?'engine.js':'replay_program.js',lineOffset:first-1})
    .runInContext(target,{timeout:6000});
}
moduleRange(js,1,5420);        // 公式、默认规则、银行、解析、报表、账套、摘要
moduleRange(js,6925,8539);     // 质量、工作流、制证
moduleRange(replay,1,26);      // JEImportRows
moduleRange(replay,4100,4177); // JEPeriods
moduleRange(replay,5433,8915); // 投资、业务台账、资金预审、期间导入和生成
const {JEEngine:E,JEInvestmentEngine:I,JEInvestmentData:D,JEQuality:Q,JEWorkflow:W,
  JEImport:J,JEBookOps:O,JEReports:R,JECashPreprocess:P,JEPeriodImport:Import}=ctx;

const evidence={version:'0.1.0092',node:process.version,package:root===repo?'repo':'extracted',
  hashes:locked,started:new Date().toISOString(),checks:[],replays:[]};
function check(id,expected,observed){
  const actual=observed===undefined?'[undefined]':clone(observed);
  const pass=isDeepStrictEqual(clone(expected),actual);
  evidence.checks.push({id,pass,expected,actual});
  if(!pass)console.error('FAIL',id);
}
async function group(id,fn){
  try{await fn();}
  catch(e){check(id+' 运行异常','正常执行',String(e.stack||e).split('\n').slice(0,4));}
}
function reject(id,fn,pattern){
  let message='';
  try{fn();}catch(e){message=e.message;}
  check(id,true,pattern.test(message));
  Object.assign(evidence.checks.at(-1),{pattern:pattern.source,message});
}
function python(label,input){
  const bridge=path.join(repo,'tests','test_je_replay07.py');
  const res=child.spawnSync(path.join(root,'runtime','python.exe'),['-B','-X','utf8',bridge,'--bridge'],{
    cwd:root,windowsHide:true,input,encoding:'utf8',timeout:210000,maxBuffer:16*1024*1024
  });
  if(res.error)throw res.error;
  if(res.status!==0)throw Error('je_guard '+label+' '+res.stderr.trim().split('\n').slice(-2).join(' '));
  return JSON.parse(res.stdout);
}
function server(label,data,request,control={}){
  const input=JSON.stringify({mode:'replay',data,control,request});
  const result=python(label,input);
  evidence.replays.push({label,inputSha256:hash(input),request,control,result});
  return result;
}
const sum=(a,fn)=>a.reduce((n,x)=>n+fn(x),0);
const signed=(l,k='usd_cents')=>(l.dr_cr==='D'?1:-1)*l[k];
const legs=v=>(v?.lines||[]).map(l=>[l.code,l.currency,signed(l,'amount_cents'),signed(l)]);
const usd=(...a)=>a.map(([code,n])=>[String(code),'USD',n,n]);
function journal(id,v,expected){
  check(id,{lines:expected,usdNet:0,valid:true},
    {lines:legs(v),usdNet:sum(v?.lines||[],l=>signed(l)),valid:v?.lines?.every(l=>
      ['D','C'].includes(l.dr_cr)&&[l.amount_cents,l.usd_cents].every(x=>Number.isSafeInteger(x)&&x>=0))});
}
const pick=(o,keys)=>Object.fromEntries(keys.split(' ').map(k=>[k,o?.[k]]));
const change=(table,i,j,val)=>{const rows=clone(table);rows[i][j]=val;return rows;};
const entity='QA-A', bank='QA Bank', bid='qa-a', acct='0007', day=n=>'2026-09-'+String(n).padStart(2,'0');
const book={id:bid,name:entity,created_at:'2026-07-01T00:00:00Z',period_kind:'month',operating_start:'2026-07-01',review_through:'2026-07-31',history_reference:{start:'2026-01-01',end:'2026-06-30'}};
const policy={fvAsset:'1299001',fvPnl:'6199001',receivable:'1199001',dividend:'4100006',tax:'5100053'};
const codes=['1100004','1100005','1100006','1211000','5100055','6100001','6100003','6100004','4100002','5100026','5100004','4100010','3250100',...Object.values(policy)];
const coa=codes.map((code,i)=>({id:101+i,book_id:bid,entity,code,name:'QA '+code}));
const cash=['USD','HKD','EUR'].map((currency,i)=>({id:201+i,book_id:bid,entity,bank,currency,cash_code:codes[i],account_name:coa[i].name}));
const rules=ctx.JEDefaultRules.DEFAULT_RULES.map((r,i)=>({...r,id:i+301,book_id:bid}));
const master={coa,bank_accounts:cash,fx:{},investments:[]};
const C=[['Entity','Bank','Account','Date','Currency','Amount','Transaction Type','Description','Balance','FX Commission'],
 [entity,bank,acct,day(1),'USD',null,'','Opening',1000,null],
 [entity,bank,acct,day(2),'USD',100,'Bank Interest Income','QA Interest',null,null],
 [entity,bank,acct,day(3),'USD',-12,'Bank Charges','QA Charges',null,null],
 [entity,bank,acct,day(30),'USD',null,'','Ending',1088,null]];
const src=(name,rows)=>{const content=Buffer.from(JSON.stringify(rows)),id=hash(content);return {id,sha256:id,name,size:content.length,content_b64:content.toString('base64')}};
const source=src('QA-C.json',C);
function parse(rows=C,m=master,opts={}){
 return J.parseRows(rows,J.detectMapping((rows.rows||rows)[0]),m,{sheet_name:'Cash report',source_id:src(source.name,rows.rows||rows).id,file_name:source.name,...opts});
}
function dump(){
 const s=Object.fromEntries(ctx.JEBooks.stores.map(k=>[k,[]]));
 const d={_ver:4,_rev:1,stores:s},parsed=parse();
 const index=f=>({...f,book_id:bid,id:f.source_row,status:'imported'});
 Object.assign(s,{books:[{...book}],flows:parsed.flows.map(index),checkpoints:parsed.checkpoints.map(index),coa,bank_accounts:cash,rules,sources:[source]});
 Q.ensure(d,bid);return JSON.parse(JSON.stringify(d));
}
// 只适配内存表格接口。字节是合成 JSON 数组，未验证 XLSX 读取、公式或显示格式。
const tableAdapter={
 read(bytes){const [name,rows]=JSON.parse(Buffer.from(bytes).toString());
   return {SheetNames:[name],Sheets:{[name]:{rows,'!ref':JSON.stringify([rows.length,rows[0].length])}}};},
 utils:{decode_range(ref){const [r,c]=JSON.parse(ref);return {s:{r:0,c:0},e:{r:r-1,c:c-1}};},
        sheet_to_json(sheet){return sheet.rows;}}
};
const trades=[['Sub_Account','Movement_Date','Settlement_Date','Movement_Type','CCY','Ticker','Market','Security_Name','Investment_Type','Bank','Broker_Account','Exec_ID','Quantity','Traded_Price','Gross_CCY','Fee_CCY','Total_Consideration_CCY','Proceeds_CCY','Source_ID'],
 ...[[1,2,'BUY','0001',100,10,1000,3,1003,null],[3,4,'BUY','0002',50,16,800,2,802,null],[10,11,'SELL','0003',60,15,900,4,null,896]].map(([t,s,k,id,...a])=>[entity,day(t),day(s),k,'USD','QAX','US','QA Equity','Listed',bank,acct,id,...a,'QA-'+id])];
const marks=[['Entity','Valuation_Date','CCY','Ticker','Market','Security_Name','Market_Price_per_Share'],
 ...[29,30].map(n=>[entity,day(n),'USD','QAX','US','QA Equity',14])];
function prepare(rows=trades,sheet='Unified Trades',mode='trades'){
 const source=src('QA-'+mode+'.json',[sheet,rows]);
 const result=D.parse(Buffer.from(source.content_b64,'base64'),mode,tableAdapter);
 result.source=source;
 for(const r of result.records)Object.assign(r,{source_id:source.id,sheet_name:sheet});
 return result;
}
function portfolio(){
 const d=dump(),args={brokerTradePolicy:'complete'};
 D.apply(d,prepare(),bid,args);
 D.apply(d,prepare(marks,'投资估值','marks'),bid,args);
 D.savePolicy(d,bid,{...I.DEFAULT,...policy});
 return d;
}
const scope={book_id:bid,start:day(1),end:day(30),kind:'month',categories:['investment'],mode:'generate'};
const commission=usd=>({usd,source:'QA/row3'});
const fxRule=rules.find(r=>r.code==='FX_TRANSFER');
function fxLeg(id,currency,amount,fee){
 return {id,row:id,book_id:bid,source_row:id,source_id:hash('QA-FX-'+id),sheet_name:'Cash report',file_name:'QA-FX.json',
   entity,bank,acct,date:day(8),account_name:'USD FX transfer',description:'QA FX',currency,amount,
   ...(fee!==undefined?{fx_commission:commission(fee)}:{})};
}
const groupFx=()=>[fxLeg(3,'USD',-102.01,2),...[4,5,6].map(n=>fxLeg(n,'HKD',260))];
const pair=(flows,options={})=>{const m={...master,...options};return E.cashFxVoucher(flows,fxRule,E.buildMasterIndex(m),m);};
const period={kind:'month',start:day(1),end:day(30)};
function managed(flows){
 const d=dump(),s=d.stores,source=src('QA-managed.json',flows);
 s.sources=[source];s.checkpoints=[];s.batches=[{id:1,source_id:source.id}];
 s.batch_books=[{id:1,batch_id:1,source_id:source.id,book_id:bid,purpose:'flows',active:true}];
 s.flows=flows.map(f=>P.enroll({...f,source_id:source.id,batch_id:1,file_name:source.name,
   origin_evidence:{sha256:source.id,file:source.name,sheet:f.sheet_name,row:String(f.source_row)}}));
 O.classify(d,[bid],{period});
 return d;
}

const purchase1=usd([1211000,100000],[5100055,300],[1100004,-100300]);
const purchase2=usd([1211000,80000],[5100055,200],[1100004,-80200]);
const sale=usd([1100004,90000],[1211000,-72000],[6100001,-18000],[5100055,400],[1100004,-400]);
const valuation=usd([1299001,18000],[6199001,-18000]);
const wac={before_qty:150,before_cost_cents:180000,before_usd_cents:180000,sold_qty:60,cost_cents:72000,usd_cents:72000};
function investment(){
 const d=portfolio(), input=D.input(d,bid), [first,second,sell,,mark]=input.events;
 const two=I.replay(input,day(4)), p=two.positions[0];
 check('I03 两次买入后数量、成本、均价、累计费用（分）',[150,180000,180000,1200,500],[p.qty,p.costC,p.costU,p.costU/p.qty,p.feeU]);
 journal('I03 首买本金与费分列',two.rows[0].draft,purchase1);
 journal('I03 再买本金与费分列',two.rows[1].draft,purchase2);
 check('I03 逐笔持仓、成本变动、现金变动',[[100,100000,-100300],[150,80000,-80200]],
   two.rows.map(r=>[r.effect.qtyEnd,r.effect.costU,r.effect.cashU]));
 const {rows,positions,blocked}=I.replay(input),pos=positions[0],saleRow=rows[2];
 check('I04 成交日记账及交收日保留',[day(10),day(11)],[saleRow.draft?.date,saleRow.event.settleDate]);
 // 180000 × 60 / 150 = 72000。单列 400 分费用后净收 89600。
 journal('I04 现金、售出成本、收益和佣金',saleRow.draft,sale);
 check('I04 WAC 双币基础',wac,saleRow.draft?.wac);
 check('I04 卖出影响及余仓',[89600,72000,18000,90,108000,108000],
   [saleRow.effect.cashU,saleRow.effect.costOutU,saleRow.effect.realizedU,pos.qty,pos.costC,pos.costU]);
 check('I05 非季末估值只作参考',['no_je',true,null,126000,0],
   [rows[3].status,rows[3].valuationReference,rows[3].draft,rows[3].effect.valueU,rows[3].effect.fvU]);
 journal('I05 季末 90 × 14 − 1080',rows[4].draft,valuation);
 const drafts=rows.flatMap(r=>r.draft?[r.draft]:[]);
 check('I05 合计张数、行数、费用、净现金、扣费后已实现、未实现、合计损益、市值、阻断',
   [4,13,900,-90900,17100,18000,35100,126000,[]],
   [drafts.length,sum(drafts,v=>v.lines.length),pos.feeU,sum(rows,r=>r.effect.cashU),pos.realizedU-pos.feeU,
    pos.fvU,pos.realizedU-pos.feeU+pos.fvU,pos.mark.valueU,blocked]);
 const before=clone(d);
 const run=D.generation(d,bid,period.end,true,false,{fromDate:period.start}),readback=D.input(clone(d),bid);
 check('I04 候选内重读三项成本依据',[4,[],wac],[run.ready.length,run.issues,readback.saved[2]?.wac]);
 check('I05 重放借贷与 WAC 一致',[true,true,true,true],readback.saved.map((v,i)=>I.samePosting(v,[rows[0],rows[1],rows[2],rows[4]][i])));
 const changed=clone(readback.saved[2]);changed.wac.cost_cents++;
 check('I04 成本依据差一分不匹配',false,I.samePosting(changed,saleRow));
 const again=D.generation(d,bid,period.end,true,false,{fromDate:period.start});
 check('G03 投资生成第二次沿用，不重复新增',[4,0,4],[again.matched,again.ready.length,D.input(d,bid).saved.length]);
 const result=server('W 投资月度制证',before,{type:'posting',scope});
 const posted=result.invest.map(r=>r.value);
 check('I03-I05 Python 返回的张数、行数、银行张数',[4,13,0],[posted.length,sum(posted,v=>v.lines.length),result.bank.length]);
 check('I03-I05 Python 投资分录、WAC、来源、摘要与原版回放一致',drafts,posted.map(({saved_at,...v})=>v));
 const repeated=server('W 已有投资制证再跑',d,{type:'posting',scope});
 check('G03 服务器已有投资凭证不再生成',[0,0],[repeated.invest.length,repeated.bank.length]);
 const lock=server('W 月末锁期',before,{type:'posting',scope},{book_locks:{[bid]:{cutoff:day(30)}}});
 check('G03 服务器锁期拒绝制证',[0,0,true],[lock.invest.length,lock.bank.length,/已锁/.test(lock.reason)]);
 const stale=clone(d);stale.stores.meta.find(r=>r.key==='inv.journal').value.lines[0].usd_cents++;
 const staleRun=D.generation(stale,bid,day(30),false);
 check('I04 已有投资凭证金额差一分必须复核',true,staleRun.issues.some(i=>i.reason.includes('重算不同')));
}
function trialBalance(){
 const input=D.input(portfolio(),bid);
 const vs=I.replay(input).rows.filter(r=>r.draft).map(r=>({...r.draft,entity}));
 const opening=[{code:'1100004',cents:100000},{code:'3250100',cents:-100000}];
 const tb=(v=vs,o=opening)=>R.fullTrialBalance(entity,day(1),day(30),o,v);
 const other=[{...vs[0],entity:'QA-B'},{...vs[0],date:'2026-08-31'},{...vs[0],date:'2026-10-01'}];
 const t=tb([...vs,...other]);
 check('TB W 按主体与期间过滤，逐科目期初、借方、贷方、期末（USD 分）',{
   '1100004':[100000,90000,180900,9100],'1211000':[0,180000,72000,108000],
   '1299001':[0,18000,0,18000],'3250100':[-100000,0,0,-100000],
   '5100055':[0,900,0,900],'6100001':[0,0,18000,-18000],'6199001':[0,0,18000,-18000]
 },Object.fromEntries(t.rows.map(r=>[r.code,[r.opening,r.debit,r.credit,r.closing]])));
 check('TB 逐行与借贷总计',[13,288900,288900,0],[t.entries.length,...['debit','credit','closing'].map(k=>sum(t.rows,r=>r[k]))]);
 reject('TB 缺期初',()=>tb(vs,[]),/期初/);
 reject('TB 期初重复科目',()=>tb(vs,[...opening,opening[0]]),/重复/);
 reject('TB 一分不平期初',()=>tb(vs,[opening[0],{...opening[1],cents:-99999}]),/不平/);
 reject('TB 非整数分',()=>tb(vs,[{code:'1100004',cents:0.1}]),/余额/);
 const bad=clone(vs);bad[0].lines[0].usd_cents++;
 reject('TB 凭证不平',()=>tb(bad),/USD 不平/);
 const invalid=clone(vs);invalid[0].lines[0].dr_cr='X';
 reject('TB 非法方向',()=>tb(invalid),/无效科目或金额/);
 reject('TB 整数溢出',()=>tb(vs,[{...opening[0],cents:Number.MAX_SAFE_INTEGER},{...opening[1],cents:-Number.MAX_SAFE_INTEGER}]),/安全分值/);
 reject('TB 起止日逆序',()=>R.fullTrialBalance(entity,day(30),day(1),opening,vs),/报表期间/);
}

function rates(){
 const header=[...C[0],'FX','Amount USD','Amount Rounded'];
 const row=(rate,usd=null)=>[entity,bank,acct,day(8),'HKD',780,'Bank Interest Income','QA Interest',null,null,rate,usd,780];
 const monthly=fx=>({...master,fx:{'2026-09|HKD':fx}});
 const basic=(fx,list)=>parse([header,row(fx)],monthly(list));
 check('F01 行内汇率优先',100,basic(7.8,[8]).flows[0].amount_usd);
 check('F01 无行内汇率按唯一月率',97.5,basic(null,[8]).flows[0].amount_usd);
 const many=basic(null,[7.8,8]);
 check('F01 月率多值待核',[null,[['amount_usd','warn','L2']]], [many.flows[0].amount_usd,many.issues.map(i=>[i.field,i.severity,i.cell])]);
 const key=day(8)+'|HKD';
 function audit(fx,formula,daily){
   return parse({rows:[header,row(fx,97.5)],cash_audit:{daily_fx:daily,
    formula_cells:{K2:{value:fx,formula},L2:{value:97.5},M2:{value:780}}}},monthly([8]));
 }
 const saved={sheet:'FX',cell:'C2',value:7.8,row:2};
 const audited=audit(8,'SUMIFS(A:A,B:B,C2)',{rates:new Map([[key,7.8]]),evidence:new Map([[key,saved]])});
 const f=audited.flows[0],a=f.cash_audit;
 check('F01 同表日率覆盖旧缓存，保留汇率、折算差异及单元格',[780,100,7.8,8,'external_daily','C2',97.5,100,true,['K2','L2']],
  [f.amount,f.amount_usd,f.fx,a.fx.cached,a.fx.source,a.fx.evidence.cell,a.amount_usd.cached,a.amount_usd.recalculated,
   a.amount_usd.mismatch,audited.issues.map(i=>i.cell)]);
 const fallback=audit(1,'IF(SUMIFS(A:A,B:B,C2,D:D,E2)=0,1,SUMIFS(A:A,B:B,C2,D:D,E2))',{}).flows[0];
 check('F01 无依据的公式回退 1 时仅留原币',[780,null,null,'formula_fallback',false],
   [fallback.amount,fallback.fx,fallback.amount_usd,fallback.cash_audit.fx.source,fallback.cash_audit.fx.verified]);
 const conflict=audit(8,'', {conflicts:new Set([key])});
 check('F01 日率冲突待核',[null,'external_conflict',true],[conflict.flows[0].amount_usd,
   conflict.flows[0].cash_audit.fx.source,conflict.issues.some(i=>i.msg.includes('冲突'))]);
}
const feeLine=['5100026','USD',200,200];
const parts=[['1100004','USD',-10201,-10201],... [3334,3333,3334].map(n=>['1100005','HKD',26000,n]),feeLine];
const merged=[parts[0],['1100005','HKD',78000,10001],feeLine];
function exchanges(){
 const usdLeg=fxLeg(3,'USD',-12,2), hkd=fxLeg(4,'HKD',78.4), f=pair([usdLeg,hkd]);
 journal('F02 美元实付含佣金',f.voucher,[['1100004','USD',-1200,-1200],['1100005','HKD',7840,1000],feeLine]);
 check('F02 成交本金、费用、出处、汇差',[true,-1000,200,'QA/row3',0],
  [f.ok,...['usd_gross_cents','usd_cents','source'].map(k=>f.voucher.cash_fx_basis.commissions[0][k]),f.usd_diff_cents]);
 const zero=pair([fxLeg(3,'USD',-12,0),hkd]);
 journal('F02 明确零佣金无费用行',zero.voucher,[['1100004','USD',-1200,-1200],['1100005','HKD',7840,1200]]);
 const mustFail=(id,flows,re,options)=>{
   const r=pair(flows,options);
   check(id,[false,true,false],[r.ok,re.test(r.message),!!r.voucher]);
   evidence.checks.at(-1).message=r.message;
 };
 mustFail('F02 缺佣金',[fxLeg(3,'USD',-12),hkd],/缺有效佣金/);
 mustFail('F02 金额有值但无出处',[{...usdLeg,fx_commission:{usd:2,source:''}},hkd],/出处/);
 mustFail('F02 佣金填在港币腿',[fxLeg(3,'USD',-12),{...hkd,fx_commission:commission(2)}],/USD 流水/);
 mustFail('F02 佣金缺科目',[usdLeg,hkd],/5100026/,{coa:coa.filter(r=>r.code!=='5100026')});
 mustFail('F02 一条流水重复使用',[usdLeg,hkd,hkd],/一次/);
 mustFail('F02 佣金依据重复',[usdLeg,{...usdLeg,id:5,source_row:5},hkd],/明细行/);
 mustFail('F02 本金同向',[usdLeg,{...hkd,amount:-78.4}],/一收一付/);
 mustFail('F02 跨主体',[usdLeg,{...hkd,book_id:'qa-b'}],/同一主体/);
 const group=groupFx(), split=pair(group);
 journal('F03 逐行分摊 10001 分',split.voucher,parts);
 const mapped=r=>r.voucher.lines.filter(l=>l.currency==='HKD').map(l=>[l.source_flow_id,l.usd_cents]).sort();
 const shuffled=[group[3],group[1],group[0],group[2]], expected=[[4,3334],[5,3333],[6,3334]];
 check('F03 原行稳定，乱序不改变分摊',[expected,expected],[mapped(split),mapped(pair(shuffled))]);
 const combined=pair(group,{fxNativeRounding:'voucher_currency'});
 journal('F03 按币种合并保留费用',combined.voucher,merged);
 check('F03 合并后来源可追',[[4,5,6],'voucher_currency',0],[combined.voucher.lines[1].source_flow_ids,
   combined.voucher.cash_fx_basis.native_rounding,combined.usd_diff_cents]);
 const fxRate=(ccy,rate,n)=>({book_id:bid,key:'inv.fx',value:{ccy,rate,date:day(8),source_id:hash('QA-rate'+n),source_row:n}});
 const hk=fxRate('HKD',7.8,2), eur=fxRate('EUR',0.8,3);
 const daily=(...rs)=>({dailyFx:E.dailyCashFx(rs,bid)});
 const cross=(amount=81,fee=0)=>[fxLeg(3,'HKD',-780,fee),fxLeg(4,'EUR',amount)];
 for(const [value,diff,code] of [[81,125,'6100003'],[79,-125,'6100004']]){
   const x=pair(cross(value),daily(hk,eur));
   check('F04 补差前汇差、科目及日率 '+value,[diff,code,[['HKD',7.8,2],['EUR',0.8,3]]],
    [x.usd_diff_cents,x.residual?.code,x.voucher.cash_fx_basis.rates.map(r=>[r.currency,r.rate,r.row])]);
   journal('F04 双外币换汇 '+value,x.voucher,[['1100005','HKD',-78000,-10000],['1100006','EUR',value*100,10000+diff],[code,'USD',-diff,-diff]]);
 }
 mustFail('F04 缺当日率',cross(),/EUR.*汇率/,daily(hk));
 mustFail('F04 日率无来源',cross(),/EUR.*汇率/,daily(hk,{...eur,value:{...eur.value,source_id:null}}));
 mustFail('F04 同日冲突',cross(),/EUR.*汇率/,daily(hk,eur,fxRate('EUR',0.9,4)));
 mustFail('F04 非美元互兑无美元扣款',cross(81,2),/实际 USD/,daily(hk,eur));
 const x=pair([fxLeg(3,'HKD',-780),fxLeg(4,'EUR',81),fxLeg(5,'USD',-2,2)],daily(hk,eur));
 journal('F04 独立美元实扣佣金',x.voucher,[['1100005','HKD',-78000,-10000],['1100006','EUR',8100,10125],
  ['1100004','USD',-200,-200],feeLine,['6100003','USD',-125,-125]]);
}

const bankScope={...scope,categories:['bank']};
async function compareBank(label,data,expected,ops=O){
 const request={type:'posting',scope:bankScope},local=clone(data);
 const p=await ops.generate(local,[bid],{cutoffFor:()=>'',period,businessReview:true,authorityReplay:true});
 const reply=server(label,data,request);
 check(label+' 制证张数及错误',[expected.length,expected.length,0,0,0],
   [p.created,reply.bank.length,p.errors.length,p.blocked,reply.invest.length]);
 expected.forEach((v,i)=>journal(label+' 服务器第 '+(i+1)+' 张',reply.bank[i],v));
 check(label+' 两端完整凭证一致',clone(local.stores.vouchers),reply.bank);
 const posted=rows=>rows.filter(f=>f.book_id===bid&&f.voucher_id).map(({classified_at,...f})=>f);
 check(label+' 来源流水一致（去分类时间）',clone(posted(local.stores.flows)),posted(reply.flows));
 return local;
}
async function fxReview(){
 const data=managed(groupFx()),ids=[3,4,5,6],opts={period};
 const preview=P.previewFxGroup(data,bid,ids,opts);
 check('F03 预审成功，尚未生成',[true,5,0],[preview.ok,preview.preview_lines.length,data.stores.vouchers.length]);
 check('F03 预审逐行金额',parts,legs({lines:preview.preview_lines}));
 check('F03 确认全部成员',ids,P.confirmFxGroup(data,bid,ids,{reason:'QA FX rows 3-6'},opts));
 const req={type:'cash_fx_confirm',items:ids.map(id=>({book:bid,id:String(id),start:period.start,end:period.end}))};
 check('F03 服务端重放四腿确认',['','','',''],server('四腿完整',data,req));
 for(const [label,edit] of [['移去第六行',fs=>fs.pop()],['单腿理由变化',fs=>fs[2].cash_preprocess.decision.reason='different']]){
   const bad=clone(data);edit(bad.stores.flows);
   const reason=server('四腿 '+label,bad,{...req,items:req.items.slice(0,1)});
   check('F03 '+label+' 确认失效',['换汇对手或确认依据不一致。'],reason);
 }
 await compareBank('F03 一对多换汇',data,[parts]);
}
function smallFees(){
 const item={...fxLeg(3,'HKD',-0.01),account_name:'Custody Fees',description:'QA custody',fx:7.8,
   amount_rounded:-0.01,amount_usd:0,origin_evidence:{sha256:hash('QA-custody'),row:3}};
 function gen(f){
   const idx=E.buildMasterIndex(master);
   return E.generateVouchers([{flow:f,rule:E.classifyFlow(f,idx,master,rules).rule}],idx,master);
 }
 const x=gen(item);
 journal('F05 托管费非零原币、零美元仍保留',x.vouchers[0],[['1100005','HKD',-1,0],['5100004','HKD',1,0]]);
 for(const [id,f] of [['普通手续费',{...item,account_name:'Bank Charges'}],['无原件托管费',{...item,origin_evidence:null}]]){
   const y=gen(f);
   check('F05 '+id+' 零美元跳过',[0,1,0],[y.vouchers.length,y.skipped.length,y.errors.length]);
 }
}
function foreignInvestment(){
 const input=D.input(portfolio(),bid), [buy,,sell]=input.events;
 const fx=[{date:day(4),ccy:'HKD',rate:7.8,source_id:hash('QA rate 04')},{date:day(6),ccy:'HKD',rate:7.9,source_id:hash('QA rate 06')}];
 const config={...input,assets:[{...input.assets[0],key:'HKD|QAX@US',ccy:'HKD'}],fx,events:[
   {...buy,asset:'HKD|QAX@US',ccy:'HKD',date:day(5),settleDate:day(6),gross:7800,price:78,fee:0,sourceLocal:7800},
   {...sell,asset:'HKD|QAX@US',ccy:'HKD',qty:40,price:84,gross:3360,fee:8,rate:8,sourceLocal:3352}]};
 const x=I.replay(config), [a,b]=x.rows,p=x.positions[0];
 check('F06 回溯最近可用率及卖出事件率',[7.8,'previous',day(4),8,'event'],
   [a.draft.fx,a.draft.fxBasis.method,a.draft.fxBasis.date,b.draft.fx,b.draft.fxBasis.method]);
 journal('F06 港币买入',a.draft,[['1211000','HKD',780000,100000],['1100005','HKD',-780000,-100000]]);
 journal('F06 卖出分列交易与汇兑损益',b.draft,[['1100005','HKD',336000,42000],['1211000','HKD',-312000,-40000],
   ['6100001','HKD',-24000,-3000],['6100003','HKD',0,1000],['5100055','HKD',800,100],['1100005','HKD',-800,-100]]);
 check('F06 净收、余仓成本及汇损',[335200,41900,60,468000,60000,-1000],[b.effect.cashC,b.effect.cashU,p.qty,p.costC,p.costU,p.fxU]);
 const missing=I.replay({...config,fx:fx.slice(1)});
 check('F06 不借用未来汇率',['review',null,true], [missing.rows[0].status,missing.rows[0].draft,missing.rows[0].issues[0].includes('汇率')]);
 const saved=I.replay({...config,saved:[a.draft],fx:[{...fx[0],rate:8.1}]});
 check('F06 已存汇率复算不漂移',[7.8,40000],[saved.rows[0].draft.fx,saved.rows[1].draft.wac.usd_cents]);
}

async function cashImport(){
 const x=parse(),[f,g]=x.flows;
 check('S01 现金流水、余额点、保留账号及坐标',[2,2,0,0,'0007','F3',100,-12,[1000,1088]],
   [x.flows.length,x.checkpoints.length,x.rejected_rows,x.issues.length,f.acct,f.source_cells.amount,f.amount,g.amount,x.checkpoints.map(c=>c.balance)]);
 // 只提供工作表数组。inspectFile 的内容分类逻辑由原程序执行。
 ctx.XLSX=tableAdapter;
 try{
   for(const [role,rows] of [['cash_flow',C],['fx',[['Date','Currency','Rate'],[day(1),'HKD',7.8]]],['unknown',[['abc','xyz']]]]){
     const info=await Import.inspectFile({name:'fx.xlsx',arrayBuffer:async()=>Buffer.from(JSON.stringify(['Sheet1',rows]))});
     check('S01 相同文件名依据表头识别 '+role,[role,true],[info.role,!!info.sheets[0].signature]);
   }
 }finally{delete ctx.XLSX;}
 check('S02 表头偏移两行','F5',parse({rows:C,row_offset:2}).flows[0].source_cells.amount);
 for(const [label,col,value,field,cell] of [
  ['金额非数值',5,'abc','amount','F3'],['非法闰日',3,'2026-02-29','date','D3'],
  ['精度风险账号',2,1e15,'acct','C3'],['日期序号 60',3,60,'date','D3']]){
   const bad=parse(change(C,2,col,value));
   check('S02 '+label,[1,1,[[field,cell,'error']]],[bad.rejected_rows,bad.flows.length,bad.issues.map(i=>[i.field,i.cell,i.severity])]);
 }
 const wrong=J.parseRows(change(C,0,2,'Account Name'),J.detectMapping(C[0]),master);
 check('S02 账号误映射科目名称',[4,0,0,'acct','C1'],[wrong.rejected_rows,wrong.flows.length,wrong.checkpoints.length,wrong.issues[0].field,wrong.issues[0].cell]);
 const both=change(C,1,5,1);
 check('S03 期初余额优先，空值才用金额',[[2,1000],[2,1]],[both,change(both,1,8,null)].map(rows=>{
   const p=parse(rows);return [p.flows.length,p.checkpoints[0].balance];
 }));
 const ambiguous=parse(change(C,1,7,'Opening Ending'));
 check('S03 双重余额标记拒收',[1,'description','H2'],[ambiguous.rejected_rows,ambiguous.issues[0].field,ambiguous.issues[0].cell]);
 const miss=parse(change(change(C,2,1,''),2,4,''));
 check('S03 缺银行及币种的默认值与警告',['TBD','USD',['bank','currency']],
   [miss.flows[0].bank,miss.flows[0].currency,miss.issues.filter(i=>i.severity==='warn').map(i=>i.field)]);
 const fee=parse([C[0],[entity,bank,acct,day(8),'USD',-12,'USD FX transfer','QA FX',null,2]]);
 check('S01 佣金随行生成出处',[2,true],[fee.flows[0].fx_commission.usd,/row 2/.test(fee.flows[0].fx_commission.source)]);
 const stray=parse(change(C,2,9,2));
 check('S01 非换汇误填佣金拒收',[1,'J3'],[stray.rejected_rows,stray.issues[0]?.cell]);
}
function recognition(){
 const flows=dump().stores.flows;
 const m=managed(flows),context=P.context(m,bid,{period});
 check('S07 有来源且规则匹配时自动就绪',[['ready','interest','rule',true],['ready','fee','rule',true]],
  context.flows.map(f=>{const r=P.status(context,f);return [r.state,r.type,r.route,r.automatic];}));
 check('S07 预处理保留原类型及来源',['Bank Interest Income','QA Interest','QA-managed.json','Cash report',3],
   Object.values(pick(context.flows[0].cash_preprocess.original,'account_name description file_name sheet_name source_row')));
 for(const [k,v] of [['file_name',''],['sheet_name',''],['source_row',0],['source_id',null]]){
   reject('S07 缺有效 '+k,()=>P.enroll({...flows[0],source_sheet:'',[k]:v}),/原文件、工作表或行号/);
 }
 const vars=['Security Trade','Unknown','Bank Charges','USD FX transfer'].map((account_name,i)=>({...flows[0],id:21+i,
   account_name,description:'QA Other',source_row:21+i}));
 const result=W.classify(vars,rules,master);
 check('S08 来源类型、规则、工作流状态及是否勾选',[
  ['investment','INVESTMENT_TRADE','excluded',false],['other',null,'unmatched',false],
  ['fee','BANK_CHARGES','bookable',true],['fx','FX_TRANSFER','bookable',true]],
  result.flows.map(f=>[P.identify(f.account_name,f.description),f.rule_code,f.status,f.include]));
 for(const [desc,expected] of [['QA Other','source-gap'],['Security settlement','settlement']]){
   const d=managed([{...vars[0],description:desc}]),c=P.context(d,bid,{period});
   check('S08 证券交收 '+desc,expected,P.status(c,c.flows[0]).state);
 }
 const early={...rules[0],priority:5,code:'QA_FIRST'};
 for(const [label,r,code,status] of [['首个命中',early,'QA_FIRST','bookable'],
   ['停用优先规则',{...early,enabled:false},'BANK_INTEREST','bookable'],
   ['优先公式错误',{...early,match_expr:'BAD('},'QA_FIRST','error']]){
   const f=W.classify([flows[0]],[...rules,r],master).flows[0];
   check('G01 '+label,[code,status,status==='bookable'],[f.rule_code,f.status,f.include]);
 }
 const idx=E.buildMasterIndex({...master,bank_accounts:[...cash,{...cash[0],id:204}]});
 check('G02 同一映射保留两处来源',[3,0,2],[idx.bankIdx.size,idx.mappingConflictIdx.size,idx.bankIdx.get(idx.bankKey(entity,bank,'USD')).source_refs.length]);
}
function reconciliation(){
 const {flows,checkpoints}=dump().stores;
 const result=E.reconcile(flows,checkpoints,master),r=result.checks[1];
 check('对账 期初仅作锚点，1 个有效区间收支相符',[true,1,1,'opening',100000,10000,1200,108800,108800,0,[3,4]],
  [result.complete,result.executedCount,result.passedCount,result.checks[0].status,r.openingCents,r.receiptsCents,r.paymentsCents,r.expectedCents,r.actualCents,r.diffCents,r.flow_ids]);
 const diff=E.reconcile(flows,[checkpoints[0],{...checkpoints[1],balance:1087.99}],master);
 check('对账 期末少一分',[false,1,-1],[diff.complete,diff.breaks.length,diff.breaks[0]?.diffCents]);
 for(const [status,cp] of [['missing_opening',checkpoints.slice(1)],['missing_ending',checkpoints.slice(0,1)],['missing_opening_and_ending',[]]]){
   const o=E.reconcile(flows,cp,master);
   check('对账 '+status,[false,0,status,null],[o.complete,o.executedCount,o.issues[0]?.status,o.issues[0]?.pass]);
 }
 const other=E.reconcile([flows[0],{...flows[1],acct:'0008'}],checkpoints,master);
 check('对账 不同账号不能相抵',[false,-1200,'0008'],[other.complete,other.breaks[0]?.diffCents,other.issues[0]?.acct]);
}
async function transfer(){
 const transferDump=amount=>managed([3,4].map((id,i)=>{
   const n=i?amount:-50;
   return {...fxLeg(id,'USD',n),acct:i?'0008':'0007',account_name:'Internal USD transfer',description:'Internal transfer',fx:1,amount_usd:n,amount_rounded:n};
 }));
 const confirm=d=>P.reconcileInternalTransfer(d,bid,[3,4],{reason:'QA rows 3-4'},{period});
 const d=transferDump(50);confirm(d);
 const rows=d.stores.flows.map(f=>P.decisionFor(f));
 check('G05 两行同组，仅对账',Array(2).fill(['transfer_reconcile',['3','4']]),rows.map(r=>[r.route,r.transfer_flow_ids]));
 const p=await O.generate(d,[bid],{period});
 check('G05 已对冲内部转账不制证',[0,0,0],[p.created,p.errors.length,d.stores.vouchers.length]);
 const bad=transferDump(49.99);
 reject('G05 差一分不对冲',()=>confirm(bad),/精确相抵/);
 check('G05 失败不残留确认',false,bad.stores.flows.some(f=>!!P.decisionFor(f)));
}

const cashExpected=[usd([1100004,10000],[4100002,-10000]),usd([1100004,-1200],[5100026,1200])];
async function bankReplay(){
 // 此处单独创建浏览器核心环境。两张基准资金凭证只能来自 engine.js。
 const browser=vm.createContext({TextEncoder},{codeGeneration:{strings:false,wasm:false}});
 moduleRange(js,1,5420,browser);moduleRange(js,6925,8539,browser);
 const data=dump(),local=await compareBank('G01 独立浏览器核心与 Python',data,cashExpected,browser.JEBookOps);
 const tb=R.fullTrialBalance(entity,period.start,period.end,[{code:'1100004',cents:100000},{code:'3250100',cents:-100000}],local.stores.vouchers);
 check('TB C 银行、资本、利息、费用四科目期末分值',[108800,-100000,-10000,1200],tb.rows.map(row=>row.closing));
 const guards=python('G04',JSON.stringify({mode:'guard',data,candidate:local,scope:bankScope}));
 evidence.guards=guards;
 const {posting,source}=guards;
 check('G04 原候选通过、借贷各加一分、漏单、改旧凭证、未选期间、输入未变',
   [0,422,422,409,422,true],[posting.valid[0],posting.penny[0],posting.omitted[0],posting.rewrite[0],posting.unscoped[0],posting.unchanged]);
 check('G04 分别命中金额复算、集合复算、已存不可改写',[true,true,true],
  [/复算不一致/.test(posting.penny[1]),/集合/.test(posting.omitted[1]),/不能改写/.test(posting.rewrite[1])]);
 check('S04 来源字节与大小校验',[0,'ValueError','ValueError'],[source.valid[0],source.size[0],source.bytes[0]]);
 check('S04 同行省页码与分腿、跨表、异腿、改原身份、跨主体、同传输行',[409,409,0,422,0,409],
   ['overlap','checkpoint','separate','identity','other_book','transport'].map(k=>source[k][0]));
 const a={book_id:bid,origin_evidence:{sha256:hash('QA-row-seven'),row:'007',page:'2',leg_id:'L1'}};
 const b={book_id:bid,origin_evidence:{sha256:hash('QA-row-seven'),row:'7'}};
 check('S04 预览同原始行与不同分腿',[true,false,false],[Import.sameOrigin(a,b),
  Import.sameOrigin(a,{...b,origin_evidence:{...b.origin_evidence,leg_id:'L2'}}),Import.sameOrigin(a,{...b,book_id:'qa-b'})]);
 const again=await browser.JEBookOps.generate(local,[bid],{period});
 check('G01 已制证流水不重复生成',[0,2],[again.created,local.stores.vouchers.length]);
}
async function quality(){
 const raw=dump(),d=clone(raw);
 await O.generate(d,[bid],{period});
 const evaluate=(base,mutate=()=>{},rules=Q.defaults())=>{
   const s=O.projection(base,bid);mutate(s);
   return Q.evaluate(s,O.master(s),rules,{});
 };
 const good=evaluate(d);
 check('质量 C 默认 9 项及系统 3 项均实际执行并通过',['completed',12,12,0,[]],
   [good.status,good.checks.length,good.checks.filter(c=>c.pass===true&&c.executed).length,good.issues.length,good.blockingFlowIds]);
 const scenarios=[
   [raw,'FX_NON_USD_ONE','非美元汇率 1',s=>Object.assign(s.flows[0],{currency:'HKD',fx:1}),[3]],
   [raw,'FX_VALID','缺率',s=>Object.assign(s.flows[0],{currency:'HKD',fx:null,amount_usd:null,amount_inputs:null}),[3]],
   [raw,'FLOW_REQUIRED','坏日期',s=>s.flows[0].date='2026-02-29',[3]],
   [raw,'CASH_MAPPING','同一币种多科目',s=>s.bank_accounts.push({...s.bank_accounts[0],id:78,cash_code:'1100005',account_name:'QA 1100005'}),[3,4]],
   [raw,'CASH_MAPPING','同一科目多名称',s=>s.bank_accounts.push({...s.bank_accounts[0],id:78,account_name:'QA other'}),[3,4]],
   [raw,'GENERATION_STATUS','业务未匹配',s=>s.flows[0].status='unmatched',[]],
   [raw,'DUPLICATE_SUSPECT','疑似重复',s=>s.flows.push({...s.flows[0],id:9,source_row:9}),[]],
   [raw,'BANK_GROUP_AMBIGUITY','空账号重叠余额',s=>{s.checkpoints.forEach(c=>c.acct='');s.checkpoints.push({...s.checkpoints[0],id:999});},[]],
   [d,'BANK_BALANCE','少一分',s=>s.checkpoints[1].balance=1087.99,[]],
   [d,'SYS_JE_STRUCTURE','非法方向',s=>s.vouchers[0].lines[0].dr_cr='X',[3]],
   [d,'SYS_JE_BALANCE','借方多一分',s=>s.vouchers[0].lines[0].usd_cents++,[3]],
   [d,'SYS_JE_REFERENCE','来源指向不存在',s=>s.flows[0].voucher_id=999,[3]],
   [d,'JE_RECALC','平衡但双边多一分',s=>s.vouchers[0].lines.forEach(l=>{l.usd_cents++;l.amount_cents++;}),[3]]
 ];
 evidence.quality=[];
 for(const [base,code,label,edit,blocked] of scenarios){
   const q=evaluate(base,edit),matches=q.issues.filter(i=>i.code===code);
   const issues=q.issues.map(i=>pick(i,'code flow_ids voucher_id severity block_generation message source_refs'));
   evidence.quality.push({label,issues});
   check('质量 '+code+' '+label,['completed',true,blocked], [q.status,
     matches.length>0&&matches.every(i=>i.block_generation===(blocked.length>0)),q.blockingFlowIds.map(Number).sort()]);
   if(code==='JE_RECALC')check('质量 两边加一分只命中 JE_RECALC，定位原行',[['JE_RECALC'],3,true],
     [q.issues.map(i=>i.code),matches[0]?.flow_id,matches[0]?.source_refs.some(r=>r.source_row===3)]);
 }
 const different=s=>s.rules.find(r=>r.code==='BANK_INTEREST').lines[1].account_expr='"3250100"';
 check('G02 规则变更后凭证优先用已存快照',[],evaluate(d,different).issues.map(i=>i.code));
 check('G02 移去快照后按现行规则复算发现差异',['JE_RECALC'],evaluate(d,s=>{different(s);delete s.vouchers[0].rule_snapshot;}).issues.map(i=>i.code));
 const invalid=Q.defaults();invalid[0].match_expr='BAD(';
 check('质量 规则公式错误，运行失败','failed',evaluate(raw,()=>{},invalid).status);
 const missing=evaluate(raw,s=>s.checkpoints=[]).checks.find(c=>c.code==='BANK_BALANCE');
 check('质量 缺期初期末不算通过',null,missing.pass);
}
function queryCash(){
 const d=dump(),s=d.stores;
 s.books.push({...book,id:'qa-b',name:'QA-B'});
 s.flows.push(...s.flows.map(f=>({...f,id:100+f.id,entity:'QA-B',book_id:'qa-b'})));
 const query=options=>ctx.JEFlowQuery.queryLocal(d,{view:'cash',bookId:bid,pageSize:1,...options});
 check('S06 本地快照按主体隔离并回夹末页',[[2,1,4],[2,2,3],[2,2,3]],[1,2,9].map(page=>{
   const r=query({page});return [r.total,r.page,...r.ids];
 }));
 check('S06 关键词与日期边界',[[3],[3],[104]],[query({keyword:'QA Interest'}).ids,query({from:day(2),through:day(2)}).ids,query({bookId:'qa-b'}).ids]);
 reject('S06 页容量超限',()=>query({pageSize:201}),/200/);
 reject('S06 不存在的主体',()=>query({bookId:'qa-c'}),/主体/);
 s.flows.push({...s.flows[1],id:5});
 check('S06 同值按 ID 升序',[4,5,3],query({pageSize:3}).ids);
}

function investmentImport(){
 const assets=[['Entity','Security_Name','Investment_Type','CCY','Ticker','Market'],
   [entity,'P1','Private Equity','USD',null,null],[entity,'QA Equity','Listed','USD','QAX','US'],
   [entity,'No Market','Listed','USD','QAY',null],[entity,'Unknown','other','USD','QAZ','US']];
 const ar=prepare(assets,'投资标的','assets').records;
 check('I01 一级与二级分类，缺市场和未知类别拒收',['primary','secondary',false,false,true,true],
   [ar[0].asset.category,ar[1].asset.category,...ar.map(r=>!!r.problem)]);
 check('I01 未知成交与无子类现金股息均待复核',['REVIEW','REVIEW'],
   ['Unknown','Cash Dividend'].map(k=>prepare(change(trades,1,3,k)).records[0].kind));
 const row=prepare().records[0];
 check('I02 双日期、编号、账号、原行',[day(1),day(2),'0001','0007',2],[row.date,row.settleDate,row.tradeId,row.brokerAccount,row.source_row]);
 check('I02 Unified Trades 仅空白成交日回退交收日',[day(2),'',''],
   [prepare(change(trades,1,1,null)).records[0].date,prepare(change(trades,1,1,'bad')).records[0].date,
    prepare(change(trades,1,1,null),'投资流水').records[0].date]);
 check('I02 交收早于成交',true,/早于/.test(prepare(change(trades,1,2,'2026-08-31')).records[0].problem));
 const plan=(rows,d=dump(),opts={})=>D.plan(d,prepare(rows),bid,{brokerTradePolicy:'complete',...opts});
 check('I08 完整交易计划',['add','add','add'],plan(trades).map(r=>r.status));
 for(const [label,edit,gap] of [
   ['费用空白',{15:null},'costs'],['账号空白',{10:''},'broker'],['价量差两分',{14:1000.02,16:1003.02},'execution'],
   ['净额少一分',{16:1002.99},'execution'],['来源只有本金',{16:1000},'execution'],
   ['费用明确为零',{15:0,16:1000},null],['价量差一分',{14:1000.01,16:1003.01},null]
 ]){
   const rows=clone(trades);Object.assign(rows[1],edit);
   const p=plan(rows)[0];
   check('I08 '+label,[gap?'quarantine':'add',true],[p.status,gap?p.gaps.some(g=>g.code===gap):!p.gaps.length]);
 }
 check('I02 锁定至首个成交日',['locked','add','add'],plan(trades,dump(),{cutoffFor:()=>day(1)}).map(r=>r.status));
 const d=portfolio();
 check('I09 同券商成交重复跳过',['duplicate','duplicate','duplicate'],plan(trades,d).map(r=>r.status));
 const amended=change(change(trades,1,15,4),1,16,1004);
 check('I09 换传输内容交易编号冲突，保留原值',['error',3],[plan(amended,d)[0].status,D.input(d,bid).events[0].fee]);
 const withOrigin=clone(trades);
 withOrigin[0].push('Original_SHA256','Original_File','Original_Section','Original_Locator');
 withOrigin[1].push(hash(JSON.stringify(trades)),'QA-original.json','Trades','2');
 const reviewed=dump();
 D.apply(reviewed,prepare(withOrigin),bid,{brokerTradePolicy:'complete'});
 const first=()=>D.input(reviewed,bid).events[0];
 const generate=()=>D.generation(reviewed,bid,period.end,false,false,{fromDate:period.start});
 const before=generate();
 check('I09 无确认时本笔及后续待核',[false,0,3],[D.goldenReady(first()),before.ready.length,before.issues.length]);
 D.confirmGolden(reviewed,bid,first().key,'QA-original.json / Trades / 2',{});
 check('I09 确认后整月可制证，默认仅查当日',[true,3,0],[D.goldenReady(first()),generate().ready.length,D.generation(reviewed,bid,period.end).ready.length]);
 D.saveEvent(reviewed,bid,{...first(),fee:4,sourceLocal:1004},{});
 check('I09 改费用及净额后旧确认失效',[false,0],[D.goldenReady(first()),generate().ready.length]);
}
function investmentEdges(){
 const input=D.input(portfolio(),bid), [buy,buy2,sell,,mark]=input.events;
 const event=(kind,key,date,fields)=>({kind,key,date:day(date),asset:buy.asset,ccy:'USD',bank,brokerAccount:acct,...fields});
 const replay=(events,extra={})=>I.replay({...input,events,...extra});
 const opening=event('OPENING','start',1,{qty:3,gross:100});
 const sold=n=>event('SELL','sale'+n,n,{qty:1,price:40,fee:0});
 const x=replay([opening,sold(2),sold(3),sold(4)]),p=x.positions[0];
 check('I06 期初无凭证，三次出售尾差及清仓',['no_je',null,[3333,3334,3333],0,0,2000],
   [x.rows[0].status,x.rows[0].draft,x.rows.slice(1).map(r=>r.effect.costOutU),p.qty,p.costU,p.realizedU]);
 const split=event('SPLIT','split',2,{qtyBefore:3,qtyAfter:6,splitNumerator:2,splitDenominator:1});
 const y=replay([opening,split,{...sold(3),qty:2}]);
 check('I06 拆股只调数量，卖出两股成本分摊',['no_je',6,0,3333,6667],
   [y.rows[1].status,y.rows[1].effect.qtyEnd,y.rows[1].effect.costU,y.rows[2].effect.costOutU,y.positions[0].costU]);
 const blocked=(label,rows,pattern)=>{
   const r=replay(rows).rows.at(-1);
   check(label,['review',null,true],[r.status,r.draft,pattern.test(r.issues.join(' '))]);
   evidence.checks.at(-1).issues=clone(r.issues);
 };
 blocked('I06 拆股比例不符',[opening,{...split,splitNumerator:3}],/比例/);
 blocked('I06 九位小数股数',[{...buy,qty:1.000000001}],/八位/);
 const other={...input.assets[0],key:'USD|QAY@US',ticker:'QAY'};
 const over=event('SELL','over-101',2,{qty:101,price:10,fee:0});
 const z=replay([buy,over,buy2,{...buy2,key:'other',asset:other.key,date:day(4)}],{assets:[...input.assets,other]});
 check('I07 超卖只阻断该标的，后续指向首个阻断',[['ready','review','review','ready'],true,true,[buy.asset],100,50],
  [z.rows.map(r=>r.status),/超过/.test(z.rows[1].issues[0]),z.rows[2].issues[0].includes('over-101'),z.blocked,z.positions[0].qty,z.positions[1].qty]);
 const missing=replay([buy],{coa:coa.filter(a=>a.code!=='5100055')}).rows[0];
 check('I07 缺交易费科目，保留经济效果且无可用凭证',['mapping',100000,null],[missing.status,missing.effect.costU,missing.draft]);
 const sameDay=replay([mark,{...buy,date:day(30),settleDate:''},{...opening,date:day(30)}]);
 check('I07 同日开仓、交易、估值按阶段排序',['OPENING','BUY','MARK'],sameDay.rows.map(r=>r.event.kind));
 blocked('I05 同日重复估值',[buy,mark,{...mark,key:'another-mark'}],/重复/);
 blocked('I05 估值单价与总价冲突',[buy,{...mark,markValue:1399}],/市值/);
 blocked('I04 净额少一分',[buy,buy2,{...sell,sourceLocal:895.99}],/净额/);
 check('I08 简化回放可接受本金口径','ready',replay([{...buy,sourceLocal:1000}]).rows[0].status);
 const due=event('DIV_ACCRUAL','due',1,{dividend:100,dividendRef:'DIV1'});
 const paid=event('DIV_SETTLED','paid',2,{dividend:85,dividendBasis:'net',tax:15,dividendRef:'DIV1'});
 const dividend=replay([due,paid]);
 journal('I10 计提应收股息',dividend.rows[0].draft,usd([1199001,10000],[4100006,-10000]));
 journal('I10 股息到账净额、预扣与冲应收',dividend.rows[1].draft,usd([1100004,8500],[5100053,1500],[1199001,-10000]));
 check('I10 收入只认一次且应收结清',[10000,1500,true,'due'],[dividend.positions[0].divU,dividend.positions[0].taxU,
  dividend.positions[0].receivables[0].settled,dividend.rows[1].draft.accrualKey]);
 blocked('I10 差额不自动部分核销',[due,{...paid,dividend:84}],/应收不符/);
 blocked('I10 重复到账',[due,paid,{...paid,key:'paid-again',date:day(3)}],/唯一应收/);
 blocked('I10 缺税前税后口径',[due,{...paid,dividendBasis:''}],/税前或税后/);
 const fv={...opening,qty:100,gross:1000,carryOpeningFV:true,markValue:1200,markUsd:1200};
 const openingFV=replay([fv,event('SELL','sell40',10,{qty:40,price:12,fee:0}),
   event('MARK','quarter-end',30,{markValue:690})]);
 check('I12 期初承接、卖出不转估值、季末净调减',['no_je',20000,40000,0,-11000,9000],
   [openingFV.rows[0].status,openingFV.rows[0].effect.fvU,openingFV.rows[1].effect.costOutU,openingFV.rows[1].effect.fvU,
    openingFV.rows[2].effect.fvU,openingFV.positions[0].fvU]);
 journal('I12 季末原科目转回再重估',openingFV.rows[2].draft,usd([1299001,-20000],[6199001,20000],[1299001,9000],[6199001,-9000]));
 blocked('I12 承接估值缺美元金额',[{...fv,markUsd:null}],/同时提供/);
}
async function privateInvestment(){
 const d=managed([-1000,150].map((n,i)=>({...fxLeg(i+3,'USD',n),date:day(i+1),account_name:i?'Investment Distribution':'Investment Contribution',
  description:i?'QA Investment distribution':'QA Capital call',fx:1,amount_usd:n,amount_rounded:n})));
 const a={reason:'QA row 3',project:'P1'},b={reason:'QA row 4',project:'P1',capital:10000,income:5000,costCode:'1211000',incomeCode:'4100010'};
 P.confirmContribution(d,bid,3,a,{period});
 const prior=hash(JSON.stringify(d));
 reject('I11 拆分少一分',()=>P.saveDistribution(d,bid,4,{...b,capital:9999},{period}),/合计等于/);
 check('I11 失败后候选无变化',prior,hash(JSON.stringify(d)));
 P.saveDistribution(d,bid,4,b,{period});
 const local=await compareBank('I11 出资和分配',d,[
   usd([1100004,-100000],[1211000,100000]),usd([1100004,15000],[1211000,-10000],[4100010,-5000])]);
 const lines=local.stores.vouchers.flatMap(v=>v.lines).filter(l=>l.project==='P1');
 const net=code=>sum(lines.filter(l=>l.code===code),l=>signed(l));
 check('I11 P1 项目净成本、收入及现金流净额（分）',[5,90000,5000,-85000],[lines.length,net('1211000'),-net('4100010'),net('1100004')]);
}

const groups=[
 ['I03-I05 与服务器月度制证',investment],
 ['F01 汇率来源',rates],
 ['F02-F04 换汇及佣金',exchanges],
 ['F03 预审及服务器配对重放',fxReview],
 ['F05 零美元托管费',smallFees],
 ['F06 投资外币成本与汇兑',foreignInvestment],
 ['TB 试算表',trialBalance],
 ['S01-S03 流水解析',cashImport],
 ['S06 本地流水检索',queryCash],
 ['S07-S08 预处理与规则',recognition],
 ['银行余额对账',reconciliation],
 ['G01、G04 银行制证及 S04 原件校验',bankReplay],
 ['质量规则与拦截',quality],
 ['G05 内部转账',transfer],
 ['I01-I02、I08-I09 投资识别及原件确认',investmentImport],
 ['I06-I07、I10、I12 成本链与估值',investmentEdges],
 ['I11 一级项目出资及分配',privateInvestment]
];
async function main(){
 evidence.groups=[];
 for(const [name,fn] of groups){
   const start=evidence.checks.length;
   await group(name,fn);
   const cases=evidence.checks.slice(start);
   if(!cases.length)throw Error('未执行断言 '+name);
   evidence.groups.push({name,count:cases.length,failed:cases.filter(r=>!r.pass).length});
 }
 const failed=evidence.checks.filter(r=>!r.pass);
 const total=evidence.checks.length;
 const status=(total-failed.length)+'/'+total+' 项断言通过，失败 '+failed.length+' 项';
 evidence.finished=new Date().toISOString();
 evidence.totals={total,passed:total-failed.length,failed:failed.length};
 evidence.tests=Object.fromEntries(['je_engine_numbers07.cjs','test_je_replay07.py'].map(f=>[f,hash(fs.readFileSync(path.join(repo,'tests',f)))]));
 const notes=[
   '# JE 0.1.0092 合成复算',
   '',status+'。共 '+groups.length+' 组，直接调用 replay_accounting '+evidence.replays.length+' 次。次数不含保存校验内部再复算。',
   '', '运行时间 '+evidence.started+' 至 '+evidence.finished+'。Node '+process.version+'。',
   '', '## 独立预期',
   '', '- 两笔买入本金合计 1,800 美元，费用单列 5。卖出成本为 1,800 × 60 ÷ 150 = 720，净收 896，余 90 股、成本 1,080。',
   '- 9 月 29 日估值不制证。季末市值 90 × 14 = 1,260，未实现收益 180。累计费用 9，净现金 −909，扣费后已实现收益 171。',
   '- 102.01 美元实付含佣金 2。本金 10,001 美分按原行累计分摊为 3,334、3,333、3,334 分。双外币兑换按原币除以当日汇率，汇差分别为 +125 与 −125 美分。',
   '- 现金样本余额为 1,000 + 100 − 12 = 1,088 美元。投资样本单独试算，借贷各 2,889 美元。两组未合账。',
   '', '## 实测结果',
   '', '| 组别 | 断言 | 失败 |','|---|---:|---:|',
   ...evidence.groups.map(r=>'| '+r.name+' | '+r.count+' | '+r.failed+' |'),
   '', ...failed.map(r=>'- 失败项 '+r.id),
   '[逐项预期、实测值、服务器返回、拒绝记录与指纹](./results.json)。分录数组依次为科目、币种、有符号原币分、有符号美元分，借正贷负。',
   '', '## 取证范围',
   '', '- 样本 C 的资金制证在只装载 engine.js 的 VM 与 Python 权威复算间逐字段核对。流水仅排除分类时间。投资模块取自 je_guard.py 的固定内嵌脚本，投资比对排除保存时间。预审和一级项目同时使用上述两个模块。',
   '- 输入是合成表格数组。适配器只提供内存行与表名。未验证 XLSX 字节解码、格式化显示、原件真实性、HTTP 权限、界面操作、磁盘保存、过账或正式财报。S06 仅查本地快照。各项为独立断言，未计为整套矩阵通过。',
   ''
 ];
 fs.mkdirSync(out,{recursive:true});
 fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(evidence,null,2)+'\n');
 fs.writeFileSync(path.join(out,'report.md'),notes.join('\n'));
 console.log('0092 '+status+'。证据 '+out);
 if(failed.length)process.exitCode=1;
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
