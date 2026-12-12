import React,{useState as use,useEffect,useRef} from 'react'
import {RefreshCw,ArrowUpRight,ChevronDown,FileSpreadsheet,Check,Layers} from 'lucide-react'
import {english,account,explain,sample} from './i18n.jsx'
import {NativeBooks} from './native_books.jsx'
import Shadow from './shadow.jsx'
import BankMatch from './bank_match.jsx'
import Basis from './basis.jsx'
import SecurityMarks,{MarkEvidence} from './security_marks.jsx'

const T=(a,b)=>english()?b:a
const amt=n=>(n/100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})
export function OriginalLines({v,demo=false,Table}){
 if(v.security||v.reverse_security)return <MarkEvidence {...{v,demo,Table}}/>
 const b=v.basis||v.reverse_basis
 if(b)return <section className="je-evidence">
   <div><b>{b.entity} · {b.number}</b><small>{b.kind==='opening'?T('已核期初','Verified opening'):T('月末外币重估','Month-end FX')}　{b.source}</small></div>
   {b.kind==='opening'?<>
    <Table head={['JE 0092',T('科目','Account'),T('原币','Native'),'USD','CNY']}>{b.rows.map((l,i)=><tr key={i}><td>{l.code}</td><td>{account(l.account,demo)}</td><td>{l.currency} {l.native}</td><td>{l.usd}</td><td>{l.cny}</td></tr>)}</Table>
    {b.holdings?.length>0&&<Table head={[T('证券','Investment'),T('数量','Units'),'USD','CNY']}>{b.holdings.map(a=><tr key={a.asset}><td>{a.name}</td><td>{a.qty}</td><td>{amt(a.usd)}</td><td>{amt(a.cny)}</td></tr>)}</Table>}
   </>:<Table head={[T('科目','Account'),T('原币余额','Native amount'),T('人民币账面','CNY book'),T('汇率或排除原因','Rate or exclusion')]}>{b.rows.map(l=>{
    const g=b.evidence?.[l.key];return <tr key={l.key}><td>{g?.code}　{g&&account(g.account,demo)}</td><td>{g&&g.currency+' '+amt(g.native)}</td><td>{g&&amt(g.cny)}</td><td>{l.monetary?l.rate:l.reasons}</td></tr>
   })}</Table>}
   <small className="je-hash">R{b.revision} · SHA-256　{b.signature}</small>
 </section>
 const r=v.je||v.reverse_je
 if(!r)return null
 return <section className="je-evidence"><div><b>{r.entity} · {r.number}</b><small>USD / CNY　{r.rate}　{r.source}</small></div>
 <Table head={['JE 0092',T('方向','Side'),T('原币','Original'),'USD','CNY']}>{v.lines.map((l,i)=><tr key={i}><td>{l.native_code}<small>{account(l.account,demo)}</small></td><td>{l.dr_cr}</td><td>{l.native_currency} {amt(l.native_cents)}</td><td>{amt(l.usd_cents)}</td><td>{amt(l.amount_cents)}</td></tr>)}</Table>
 {r.evidence&&<small className="je-hash">R{r.revision} · SHA-256　{r.evidence}</small>}{r.reason&&<p>{r.reason}</p>}
 {r.sourceRows?.map(a=><small key={a.id}>#{a.id}　{a.date}　{a.bank}　{a.acct}　{a.source_sheet}　{a.source_row}　{a.description}</small>)}</section>
}
export default function Accounting({u,request,load,month,demo,say,ui}){
 const {B,Table,Note}=ui,[open,Open]=use(false),[data,Data]=use(null),[book,Book]=use(''),[chosen,Choose]=use([]),[rates,Rates]=use({}),[mapping,MapCodes]=use({}),[preview,Preview]=use(null),[operation,Op]=use(''),[error,Err]=use(''),[busy,Busy]=use(false),[filter,Filter]=use(''),[q,Query]=use(''),[focus,Focus]=use(''),[notice,Notice]=use(''),[history,History]=use([])
 const working=useRef(false)
 const prepare=u.role==='prepare',review=u.role==='review',reader=u.role==='read'
 const mode=filter||(review?'pending':'available')
 const href='/je92/index.html?'+new URLSearchParams({fund:u.fund,user:u.id,duty:u.duty||'',lang:english()?'en':'zh'})+'#books'
 function reset(keys=[]){Choose(keys);Preview(null);Op('');Notice('');Err('')}
 async function refresh(){
   const o=await request('je_overview')
   const next=o.books.some(b=>b.id===book)?book:o.books[0]?.id||''
   Data(o);Book(next)
   MapCodes(o.mappings?.[next]||{});Rates(o.rates);reset();Focus('')
 }
 async function run(task){
   if(working.current)return
   working.current=true;Busy(true);Err('')
   try{await task()}catch(e){Err(e.message);if(e.status===401)location.reload()}
   finally{Busy(false);working.current=false}
 }
 useEffect(()=>{if(open)run(refresh)},[open,u])
 const items=(data?.vouchers||[]).filter(x=>x.book===book)
 const state=v=>v.posted?'posted':v.status
 const status={available:T('可送审','Ready'),pending:T('待复核','In review'),approved:T('待过账','Approved'),posted:T('已过账','Posted'),returned:T('已退回','Returned'),archived:T('历史与承接','Opening & historical')}
 const shown=items.filter(x=>state(x)===mode&&[x.number,x.day,x.memo].join(' ').toLowerCase().includes(q.trim().toLowerCase()))
 const selected=shown.filter(x=>chosen.includes(x.key))
 const days=[...new Set(selected.map(x=>x.day))].sort()
 const codes=[...new Set(selected.flatMap(x=>x.lines.map(l=>String(l.code))))]
 const picked=shown.find(x=>x.key===focus)
 const mapName=code=>data?.coa.find(x=>x.book===book&&x.code===code)?.name
 const target=code=>mapping[code]||(data?.chart.some(x=>x.name===mapName(code))?mapName(code):'')
 const context=()=>({revision:data.revision,keys:selected.map(x=>x.key),mapping:Object.fromEntries(codes.map(code=>[code,target(code)])),rates:days.map(day=>({day,...rates[day]}))})
 const selectable=(mode==='available'&&prepare||['pending','approved'].includes(mode)&&review)
 function perform(e){
   e.preventDefault()
   const note=new FormData(e.currentTarget).get('reason')
   run(async()=>{
     if(prepare&&!preview){const p=await request('je_preview',context());Preview(p);return}
     const result=prepare?await request('je_submit',{...context(),signature:preview.signature}):await request(mode==='approved'?'je_post':'je_review',{records:selected.map(v=>({id:v.item,version:v.version})),accept:operation!=='return',note})
     const n=result.items.length
     await refresh();await load();reset();Filter(prepare?'pending':mode==='approved'?'posted':operation==='return'?'returned':'approved')
     say(T('处理完成，共 '+n+' 张凭证',n+' vouchers processed'))
   })
 }
 return <section className="je-desk">
 <div className="je-head"><button className="je-title" aria-expanded={open} onClick={()=>Open(!open)}><Layers size={17}/><span>{T('多币种核算','Multi-currency accounting')}</span><small>JE 0092</small><ChevronDown size={16}/></button>
 {!reader&&<a target="_blank" rel="noopener" href={href}>{T('打开 JE 工作底稿','Open JE desk (Chinese)')} <ArrowUpRight size={15}/></a>}</div>
 {open&&<div className="je-inner">
 <Basis {...{u,request,month,demo,say,ui,book}} books={data?.books||[]} after={async()=>{await refresh();await load()}}/>
 <SecurityMarks {...{u,request,month,demo,say,ui,book}} books={data?.books||[]} after={async()=>{await refresh();await load()}}/>
 <BankMatch {...{u,request,month,demo,say,ui}}/>
 <Shadow {...{u,request,month,say,ui}}/>
 <NativeBooks u={u} request={request} month={month} demo={demo} say={say} books={data?.books} bookId={book} onBookChange={value=>{Book(value);MapCodes(data?.mappings?.[value]||{});Rates(data?.rates||{});Query('');Focus('');reset()}}/>
 <p>{T('先在独立底稿导入原件、处理流水和生成凭证。返回后刷新，核对科目及美元折算，再送审至基金总账。','Prepare entries in the original Chinese JE desk. Refresh here to map accounts, translate USD values and send vouchers for independent review.')}</p>
 <div className="flex"><B i={RefreshCw} disabled={busy} onClick={()=>run(refresh)}>{T('刷新底稿','Refresh working copy')}</B>
 {!reader&&<><B i={FileSpreadsheet} onClick={()=>run(async()=>{await request('je_book',{month});say(T('已导出本月多币种明细','Monthly currency detail exported'))})}>{T('多币种明细','Currency detail')} · {month}</B>
 <B onClick={()=>run(async()=>History(history.length?[]:(await request('je_workspace',{action:'versions'})).rows))}>{T('历史版本','Revisions')}</B></>}
 {data&&<small>R{data.revision} · {data.flows} {T('条银行流水','bank rows')} · {data.sources} {T('份原件','source files')}</small>}</div>
 {!!history.length&&<details open><summary>{T('保存记录与校验值','Revision history and checksums')}</summary><div className="je-scroll">{history.map(h=><small key={h.revision}>R{h.revision}　{h.created}　{sample(h.actor,demo)}　{h.checksum}</small>)}</div></details>}
 {data&&!data.books.length&&<Note>{T('此基金尚未建立 JE 主体。经办可在工作底稿创建主体并导入科目表。','No JE entity yet. A preparer can create a book and import its chart in the JE desk.')}</Note>}
 {data?.books.length>0&&<fieldset disabled={busy}><div className="je-filter">
 <label>{T('核算主体','Entity')}<select value={book} onChange={e=>{Book(e.target.value);MapCodes(data.mappings?.[e.target.value]||{});Rates(data.rates);reset();Query('');Focus('')}}>{data.books.map(b=><option key={b.id} value={b.id}>{b.name}{b.locked?' · '+b.locked:''}</option>)}</select></label>
 <label>{T('按编号、日期、摘要筛选','Search number, day or memo')}<input type="search" value={q} onChange={e=>{Query(e.target.value);reset()}}/></label></div>
 <small>{T('凭证列表包含全部月份，明细导出仅限所选月。','The list includes all months. Currency detail covers the selected month only.')}</small>
 <div className="tabs">{Object.entries(status).map(([k,label])=><button key={k} aria-pressed={mode===k} onClick={()=>{Filter(k);reset();Focus('')}}>{label}　{items.filter(x=>state(x)===k).length}</button>)}</div>
 {!shown.length?<p>{T('此状态下暂无凭证','No vouchers here')}</p>:<>
 {selectable&&<label className="tick"><input type="checkbox" checked={!!selected.length&&selected.length===shown.length} onChange={e=>reset(e.target.checked?shown.slice(0,500).map(v=>v.key):[])}/>{T('选择本页，最多 500 张','Select up to 500')} · {selected.length}/{shown.length}</label>}
 <div className="je-scroll"><Table head={[T('原凭证号','Voucher'),T('日期','Date'),T('摘要','Memo'),'USD','CNY',T('详情','Detail')]}>
 {shown.map(v=><tr key={v.key}><td><label className="tick">{selectable&&<input type="checkbox" checked={chosen.includes(v.key)} onChange={e=>reset(e.target.checked?[...chosen,v.key]:chosen.filter(k=>k!==v.key))}/>}<b>{v.number}</b></label><small>{v.posted?'JE-'+String(v.posted).padStart(6,'0'):v.author?sample(v.author,demo):v.family}</small></td><td>{v.day}</td><td className="long">{v.memo}</td><td>{amt(v.total)}</td><td>{v.base!=null?amt(v.base):'—'}</td><td><B onClick={()=>Focus(v.key===focus?'':v.key)}>{T('查分录','Inspect')}</B></td></tr>)}</Table></div>
 {picked&&(picked.converted?<OriginalLines Table={Table} demo={demo} v={{je:{...picked,rate:picked.rate,source:picked.rateSource,revision:picked.sourceRevision},lines:picked.converted}}/>:<div className="je-evidence"><b>{picked.number}</b>{picked.lines.map((l,i)=><small key={i}>{l.dr_cr}　{l.code}　{mapName(String(l.code))}　{l.currency} {amt(l.amount_cents)}　USD {amt(l.usd_cents)}</small>)}</div>)}
 {selectable&&selected.length>0&&<form className="je-batch" onSubmit={perform}>
 {prepare&&<><h3>{T('折算与科目对应','Translation and chart mapping')}</h3>
 <div className="je-filter">{codes.map(code=><label key={code}>{code}　{mapName(code)}<select required value={target(code)} onChange={e=>{MapCodes({...mapping,[code]:e.target.value});Preview(null)}}><option value="">{T('指定基金科目','Choose account')}</option>{data.chart.map(a=><option value={a.name} key={a.name}>{a.code} · {account(a.name,demo)}</option>)}</select></label>)}</div>
 {days.map(d=><div className="je-filter" key={d}>{['rate','source'].map(k=><label key={k}>{d}　{k==='rate'?T('每美元人民币','CNY per USD'):T('汇率依据','Rate source')}<input required inputMode={k==='rate'?'decimal':'text'} value={rates[d]?.[k]||''} onChange={e=>{Rates({...rates,[d]:{...rates[d],[k]:e.target.value}});Preview(null)}}/></label>)}</div>)}
 {preview&&<><h3>{T('人民币借贷各计','CNY per side')}　{amt(preview.debit)}</h3><div className="je-scroll">{preview.rows.map(v=><OriginalLines key={v.je.key} v={v} demo={demo} Table={Table}/>)}</div></>}</>}
 {review&&<><h3>{T('复核本批凭证','Review selected entries')}</h3><div className="je-scroll">{selected.map(v=><OriginalLines key={v.key} demo={demo} Table={Table} v={{je:{...v,source:v.rateSource,revision:v.sourceRevision},lines:v.converted}}/>)}</div>
 {mode==='pending'&&<label>{T('处理结果','Decision')}<select value={operation} onChange={e=>Op(e.target.value)} required><option value="">{T('请选择','Choose')}</option><option value="approve">{T('通过','Approve')}</option><option value="return">{T('退回','Return')}</option></select></label>}
 {operation==='return'&&<label>{T('退回原因','Reason')}<input name="reason" required maxLength={200}/></label>}</>}
 {(review||preview)&&<label className="tick"><input type="checkbox" required key={chosen.join()+operation}/>{T('已核对原件、币种、汇率、科目与借贷','I checked the sources, currencies, rates, accounts and totals')}</label>}
 <button className="b ink" type="submit">{prepare?(preview?T('确认送审','Submit batch'):T('试算折算分录','Preview translation')):mode==='approved'?T('确认批量过账','Post batch'):T('确认复核结果','Confirm decision')} · {selected.length}</button>
 </form>}
 </>}
 </fieldset>}
 {error&&<Note bad>{explain(error)}</Note>}{notice&&<Note>{notice}</Note>}
 </div>}</section>
}
