import React,{useState as use,useEffect,useRef} from 'react'
import {BookOpen,ChevronDown,Download,Check,RefreshCw} from 'lucide-react'
import {english,explain,sample,account} from './i18n.jsx'
import EquityCompare from './equity_compare.jsx'
import Consolidation from './consolidation.jsx'
const T=(cn,en)=>english()?en:cn
const config=()=>({span:'month',sections:['balance','income','cash','capital','portfolio','performance','journal'],language:english()?'en':'zh',title:''})
const names=()=>({balance:T('资产负债及净值','Balance sheet'),income:T('损益与净值变动','Income'),cash:T('现金收支','Cash flows'),capital:T('合伙人权益','Capital'),portfolio:T('投资明细','Portfolio'),performance:T('业绩','Performance'),journal:T('凭证','Journal')})
const amount=n=>n==null?'—':(n/100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})
function View({s,ui,demo}){
 const {Table,Note}=ui,b=s.balance
 const [view,View]=use('balance')
 const labels=names(),sections=s.sections
 const topic=sections.includes(view)?view:sections[0]
 const flat={balance:[['assets','资产','Assets'],['liabilities','负债','Liabilities'],['book','账面净值','Book NAV'],['unrealized','未入账估值调整','Fair value adjustment'],['bookNet','估值调整后账面净值','Adjusted book NAV'],['carryBalance','已计提 Carry','Accrued Carry'],['adjustment','计提差额','Unbooked Carry'],['diff','勾稽差额','Difference']],
 income:[['opening','期初净值','Opening NAV'],['income','收入','Income'],['expenses','费用','Expenses'],['result','账面损益','Book result'],['valuationChange','估值变动','Change in fair value'],['net','期间净损益','Period result'],['capitalMovement','资本净变动','Capital movement'],['closing','期末净值','Closing NAV'],['diff','勾稽差额','Difference']],
 cash:[['opening','期初','Opening cash'],['change','净变动','Net movement'],['closing','期末','Closing cash'],['diff','勾稽差额','Difference']]}
 if(s.cash.bridge)flat.cash.splice(1,1,['openingTransfer','承接期初余额','Opening balances transferred'],['netFlows','实际收支净额','Net cash flows'],['fxEffect','汇率变动影响','Exchange rate effect'],['change','余额净变动','Change in balance'])
 return <div className="fin-preview">
 <div className="fin-caption"><b>{s.title}</b><small>{s.start}　–　{s.end}　·　CNY　·　{s.language.toUpperCase()}</small></div>
 <div className="stats">{[[T('计提前净值','Gross NAV'),b.gross],[T('模拟清算 Carry','Estimated Carry'),b.estimatedCarry],[T('分户净权益','Net NAV'),b.net],[T('本期净损益','Period result'),s.income.net]].map(([k,v])=><div key={k}><small>{k}</small><b>{amount(v)}</b></div>)}</div>
 {s.blockers.length>0&&<Note bad>{T('暂不可送审','Approval blocked')}　{s.blockers.map(x=>x.split(' / ')[english()?0:1]).join(' · ')}　{[...b.unmapped,...b.missing].join(' / ')}</Note>}
 <div className="tabs">{sections.map(k=><button type="button" key={k} aria-pressed={topic===k} onClick={()=>View(k)}>{labels[k]}</button>)}</div>
 <div className="je-scroll">
 {flat[topic]&&<Table head={[T('项目','Item'),'CNY']}>{flat[topic].map(([k,cn,en])=><tr key={k}><td>{T(cn,en)}</td><td>{amount(s[topic][k])}</td></tr>)}</Table>}
 {topic==='balance'&&<Table head={[T('代码','Code'),T('科目','Account'),T('类别','Class'),T('借正贷负','DR + / CR −')]}>{b.accounts.map(x=><tr key={x.name}><td>{x.code||'—'}</td><td>{account(x.name,demo)}</td><td>{x.category}</td><td>{amount(x.balance)}</td></tr>)}</Table>}
 {topic==='cash'&&s.cash.bridge&&<>
  <small>{T('调节项明细 · 不计入实际收支','Reconciliation · Excluded from cash flows')}</small>
  <Table head={[T('项目','Item'),T('日期','Day'),T('凭证','Journal'),'CNY']}>
   {s.cash.bridge.map(x=><tr key={x.seq}><td>{x.kind==='fx'?T('汇率影响','FX effect'):T('承接期初','Opening transfer')}</td>
    <td>{x.day}</td><td>JE-{String(x.seq).padStart(6,'0')}</td><td>{amount(x.amount)}</td></tr>)}
  </Table>
  <small>{T('实际收支','Cash flows')}</small>
 </>}
 {topic==='cash'&&<Table head={[T('日期','Day'),T('来源','Source'),T('凭证','Journal'),'CNY']}>{s.cash.details.map(x=><tr key={x.seq}><td>{x.day}</td><td>{x.number}</td><td>JE-{String(x.seq).padStart(6,'0')}</td><td>{amount(x.amount)}</td></tr>)}</Table>}
 {topic==='capital'&&s.retention&&<><h3>{T('Carry 合同留存','Contractual Carry holdbacks')} · {amount(s.retention.total)}</h3>
  <Table head={[T('批次','Batch'),'LP → GP',T('初始留存','Held back'),T('已解付','Released'),T('未解付','Outstanding'),T('最早解付','Earliest release'),...(s.retention.rows.some(x=>x.transferred)?[T('转付 LP','Redirected to LP')]:[])]}>
  {s.retention.rows.map(x=><tr key={x.number+x.lp}><td>{x.number}<small>{x.project}</small></td><td>{x.lp} → {x.gp}</td><td>{amount(x.held)}</td><td>{amount(x.released)}</td><td>{amount(x.outstanding)}</td><td>{x.earliest}</td>{s.retention.rows.some(y=>y.transferred)&&<td>{amount(x.transferred)}</td>}</tr>)}</Table></>}
 {topic==='capital'&&<Table head={[T('合伙人','Partner'),T('实缴','Paid in'),T('毛额','Gross'),T('已计提','Accrued'),'Carry',T('净权益','Net NAV'),T('未付','Unpaid'),T('GP 所得','GP Carry')]}>{s.capital.map(x=><tr key={x.code}><td>{sample(x.name,demo)}<small>{x.code} · {x.kind}</small></td>{['paid','gross','carryAccrued','carry','net','unpaid','carryIn'].map(k=><td key={k}>{amount(x[k])}</td>)}</tr>)}</Table>}
 {topic==='portfolio'&&s.securityReviews?.map((r,i)=><section key={r.version||i}>
   <b>{T('证券持仓','Securities')} · {r.entity} · {r.number||T('待核准','Pending')}</b>
   <Table head={[T('证券','Asset'),T('数量','Units'),T('成本','Cost'),T('估值调整','Adjustment'),T('账面价值','Carrying value')]}>
    {r.positions.map((p,i)=><tr key={p.key||i}><td>{p.name}{p.asset&&String(p.asset)!==p.name&&<small>{p.asset}</small>}</td><td>{p.quantity??'—'}</td><td>{amount(p.cny)}</td><td>{amount(p.adjustment)}</td><td>{amount(p.carrying)}</td></tr>)}
   </Table>
 </section>)}
 {topic==='portfolio'&&<Table head={[T('项目','Investment'),T('投入','Invested'),T('成本','Cost'),T('估值','Fair value'),T('已实现','Realized')]}>{s.portfolio.map(x=><tr key={x.number}><td>{x.name}</td>{['invested','cost','value','realized'].map(k=><td key={k}>{amount(x[k])}</td>)}</tr>)}</Table>}
 {topic==='performance'&&<Table head={[T('名称','Name'),'NAV','DPI','RVPI','TVPI','XIRR']}>{s.performance.map(x=><tr key={x.id}><td>{sample(x.name,demo)}</td><td>{amount(x.nav)}</td>{['dpi','rvpi','tvpi'].map(k=><td key={k}>{x[k]==null?'—':x[k].toFixed(3)+'x'}</td>)}<td>{x.irr.rate==null?x.irr.status:(x.irr.rate*100).toFixed(3)+'%'}</td></tr>)}</Table>}
 {topic==='journal'&&<Table head={[T('凭证','Journal'),T('日期','Day'),T('摘要','Memo'),T('科目','Account'),T('借方','Debit'),T('贷方','Credit')]}>{s.journal.flatMap(x=>x.lines.map((l,i)=><tr key={x.seq+'-'+i}><td>JE-{String(x.seq).padStart(6,'0')}</td><td>{x.day}</td><td className="long">{x.memo}</td><td>{account(l.account,demo)}</td><td>{l.dr_cr==='D'?amount(l.amount_cents):'—'}</td><td>{l.dr_cr==='C'?amount(l.amount_cents):'—'}</td></tr>))}</Table>}
 </div><small className="je-hash">SHA-256　{s.signature}</small></div>
}
export default function Statements({u,request,month,Month,demo,say,ui}){
 const {B,Table,Note}=ui,[open,Open]=use(false),[cfg,Cfg]=use(config),[data,Data]=use(null),[review,Review]=use(null),[error,Err]=use(''),[busy,Busy]=use(false),[name,Name]=use('')
 const ticket=useRef(0),working=useRef(false)
 const preparer=u.role==='prepare',check=u.role==='review'
 const common={...cfg,month}
 const labels=names()
 function edit(delta){ticket.current++;Cfg({...cfg,...delta});Data(null);Review(null);Err('')}
 async function refresh(){
   const n=++ticket.current
   const s=await request('financials',common)
   if(n===ticket.current){Data(s);Review(null)}
 }
 async function run(fn){
   if(working.current)return
   working.current=true;Busy(true);Err('')
   try{await fn()}catch(e){Err(e.message)}
   finally{working.current=false;Busy(false)}
 }
 useEffect(()=>{Data(null);Review(null);if(open)run(refresh);return ()=>{ticket.current++}},[open,month,u])
 if(u.role==='ir')return null
 const buttons=(row=null)=>['xlsx','pdf'].map(format=><B i={Download} key={format} onClick={()=>run(async()=>{await request(row?'financial_file':'financial_preview',row?{id:row.id,format}:{...common,signature:data.signature,format});say(T('已下载','Downloaded'))})}>{row?'':T('草稿 ','Draft ')}{format.toUpperCase()}</B>)
 const toggle=k=>edit({sections:cfg.sections.includes(k)?cfg.sections.filter(x=>x!==k):[...cfg.sections,k]})
 const shift=k=>{const a=[...cfg.sections],n=a.indexOf(k);if(n<1)return;[a[n-1],a[n]]=[a[n],a[n-1]];edit({sections:a})}
 return <><section className="je-desk fin-desk"><div className="je-head"><button className="je-title" aria-expanded={open} onClick={()=>Open(!open)}><BookOpen size={17}/><span>{T('财务报告与签核','Financial statements')}</span><small>{month}</small><ChevronDown size={16}/></button>
 <small>{T('账务快照 · 净值勾稽 · 独立复核','Ledger snapshot · NAV reconciliation · Approval')}</small></div>
 {open&&<div className="je-inner"><fieldset disabled={busy}>
 <div className="je-filter">
 <label>{T('截止月份','Through month')}<input type="month" min="2000-01" max="2099-12" value={month} onChange={e=>{if(e.target.value)Month(e.target.value)}}/></label>
 <label>{T('取数期间','Period')}<select value={cfg.span} onChange={e=>edit({span:e.target.value})}>{Object.entries({month:T('当月','Month'),quarter:T('季初至今','Quarter to date'),year:T('年初至今','Year to date'),itd:T('成立至今','Since inception')}).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
 <label>{T('输出语言','Output language')}<select value={cfg.language} onChange={e=>edit({language:e.target.value})}><option value="zh">{T('中文','Chinese')}</option><option value="en">English</option></select></label></div>
 <details className="fin-layout"><summary>{T('自定义标题、页面与顺序','Custom title, sections and order')}</summary>
 <label>{T('报告标题','Report title')}<input value={cfg.title} maxLength={96} onChange={e=>edit({title:e.target.value})}/></label>
 <div className="flex">{[...cfg.sections,...Object.keys(labels).filter(k=>!cfg.sections.includes(k))].map(k=><div key={k} className="flex"><label className="tick"><input type="checkbox" checked={cfg.sections.includes(k)} onChange={()=>toggle(k)}/>{labels[k]}</label>{cfg.sections.indexOf(k)>0&&<button type="button" aria-label={T('前移','Move earlier')+' '+labels[k]} onClick={()=>shift(k)}>←</button>}</div>)}</div>
 {preparer&&<div className="flex"><input placeholder={T('另存模板名称','New preset name')} value={name} onChange={e=>Name(e.target.value)}/><B disabled={!name.trim()||!cfg.sections.length} onClick={()=>run(async()=>{await request('financial_format',{...common,name});Name('');await refresh();say(T('已保存模板','Preset saved'))})}>{T('保存模板','Save preset')}</B></div>}</details>
 <div className="flex">{data?.formats.map(x=><B key={x.id} onClick={()=>edit({title:x.title,span:x.span,sections:x.sections,language:x.language})}>{x.name}</B>)}<B kind="ink" i={RefreshCw} disabled={!cfg.sections.length} onClick={()=>run(refresh)}>{T('重新取数','Refresh figures')}</B></div>
 {data&&<><View s={data} {...{ui,demo}}/>
 {u.role!=='read'&&<div className="flex">{buttons()}{preparer&&<B i={Check} kind="ink" disabled={data.blockers.length>0||data.history.some(r=>r.signature===data.signature&&r.status!=='returned')} onClick={()=>run(async()=>{await request('financial_submit',{...common,signature:data.signature});await refresh();say(T('已送交复核','Submitted for review'))})}>{T('提交财报复核','Submit statements')}</B>}</div>}
 {!!data.history.length&&<><h3 className="balance">{T('本月版本','Versions this month')}</h3><Table head={[T('版本','Version'),T('经办','Maker'),T('复核','Reviewer'),T('状态','Status'),T('操作','Actions')]}>{data.history.map(r=><tr key={r.id}><td>R{r.revision}<small>{r.signature.slice(0,12)}</small></td><td>{sample(r.author,demo)}</td><td>{sample(r.checker,demo)||'—'}</td><td>{({pending:T('待核准','Pending'),approved:T('已核准','Approved'),returned:T('已退回','Returned')})[r.status]}<small>{r.note}</small></td><td>{u.role!=='read'&&<div className="flex"><B onClick={()=>run(async()=>Review(await request('financial_view',{id:r.id})))}>{T('查阅快照','View snapshot')}</B>{r.status==='approved'&&buttons(r)}</div>}</td></tr>)}</Table></>}
 {review&&<div className="je-batch"><div className="linehead"><h3>{T('送审快照','Submitted snapshot')}　R{review.revision}</h3><B onClick={()=>Review(null)}>{T('收起','Collapse')}</B></div><View s={review} {...{ui,demo}}/>
 {check&&review.author!==u.id&&review.status==='pending'&&<form key={review.id} onSubmit={e=>{e.preventDefault();const v=Object.fromEntries(new FormData(e.currentTarget));run(async()=>{await request('financial_review',{id:review.id,version:review.version,accept:v.choice==='ok',note:v.note});await refresh();say(T('已保存复核结果','Decision recorded'))})}}>
 <div className="je-filter"><label>{T('复核结论','Review decision')}<select name="choice" required defaultValue=""><option value="">{T('请选择','Choose')}</option><option value="ok">{T('核准文件','Approve files')}</option><option value="return">{T('退回','Return')}</option></select></label><label>{T('退回时填写原因','Reason if returning')}<input name="note"/></label></div>
 <label className="tick"><input type="checkbox" required/>{T('已核对期间、净值、资本账户及送审快照','I checked the period, NAV, capital accounts and snapshot')}</label><button className="b ink">{T('确认财报复核','Confirm report decision')}</button></form>}</div>}</>}
 {error&&<Note bad>{explain(error)}</Note>}
 </fieldset></div>}</section>
 <EquityCompare {...{u,request,month,demo,say,ui}}/>
 <Consolidation {...{u,request,demo,say,ui}}/>
 </>
}
