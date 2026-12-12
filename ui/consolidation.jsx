import React,{useEffect,useId,useRef,useState} from 'react'
import {ChevronDown,Download,GitFork,RefreshCw,ShieldCheck,FileCheck2,ArrowRight} from 'lucide-react'
import {english,explain,sample,useLanguage} from './i18n.jsx'
import './consolidation.css'

const T=(zh,en)=>english()?en:zh
const money=v=>v==null?'—':(v/100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})
const status=s=>s==='approved'?T('已核准','Approved'):s==='returned'?T('已退回','Returned'):s==='pending'?T('待复核','Pending'):T('试算中','Preview')
const kind=(k)=>english()?k.replaceAll('_',' ').toLowerCase().replace(/^./,c=>c.toUpperCase()):({
  CASH:'现金',ASSET:'其他资产',INVENTORY:'存货',FV_ASSET:'公允价值投资',COST:'对子公司投资',GOODWILL:'商誉',LIABILITY:'负债',CAPITAL:'资本',PRE_ACQ:'取得前权益',RETAINED:'期初留存',NCI_OPEN:'期初少数权益',DRAW:'分派',REVENUE:'收入',EXPENSE:'费用及成本',TAX:'税项',
  DUE_FROM:'往来款',LOAN_OUT:'内部借款',FEE_EXP:'服务费',INT_EXP:'利息',DIV_PAID:'内部股利',INVESTMENT:'投资与权益',OPENING_NCI:'期初权益归属',PRIOR_STOCK:'期初存货转回',INTERNAL_SALE:'内部销售',DEFER_PROFIT:'递延未实现利润',
  SALE:'内部销售收入',SALE_COST:'销售成本',BUY_SOLD:'本期转售',BUY_HELD:'本期留存',PRIOR_SOLD:'期初转售',PRIOR_HELD:'期初留存存货',DUE_TO:'内部应付',LOAN_IN:'借入款项',FEE_REV:'服务收入',INT_REV:'利息收入',DIV_INCOME:'股利收入'
}[k]||k)

async function read(file) {
  if(!file?.size||file.size>8000000||!/\.xlsx$/i.test(file.name))throw Error('Choose an XLSX under 8 MB / 请选择不超过 8 MB 的 XLSX')
  const data=await new Promise((resolve,reject)=>{
    const reader=new FileReader()
    reader.onerror=reader.onabort=()=>reject(Error('File unavailable / 无法读取文件'))
    reader.onload=()=>resolve(String(reader.result).split(',')[1])
    reader.readAsDataURL(file)
  })
  return {file:data}
}

function Figures({paper:p,ui:{Table},demo}){
  const [view,View]=useState(0)
  const [filter,Filter]=useState('')
  const r=p.report,s=r.summary
  const stats=[[T('合并资产','Assets'),s.assets],[T('合并利润','Group profit'),s.profit],[T('归母利润','Owners’ profit'),s.ownerProfit],[T('少数股东损益','NCI profit'),s.nciProfit]]
  const tabs=[T('范围与权益','Scope & equity'),T('抵销分录','Eliminations'),T('试算对照','Trial balance'),T('归属明细','Ownership'),T('单体原数','Source lines')]
  const labels={ROOT:T('母公司','Parent'),FULL:T('全额合并','Consolidate'),FV:T('保留公允价值','Fair value')}
  const lines=p.data.lines.filter(x=>!filter||[x.entity,x.account,x.kind,x.peer,x.ref,kind(x.kind)].some(y=>y.toLowerCase().includes(filter.toLowerCase())))
  return <div className="grp-figures">
    <div className="grp-title"><div><small>{p.data.start} — {p.data.day} · CNY · R{p.revision}</small><h3>{p.data.number}</h3></div>
      <span className={'grp-status '+(p.status||'')}>{status(p.status)}</span></div>
    <div className="grp-stats">{stats.map(([k,v])=><div key={k}><small>{k}</small><strong>{money(v)}</strong></div>)}</div>
    <div className="grp-nav">{tabs.map((label,i)=><button key={i} type="button" aria-pressed={i===view} onClick={()=>View(i)}>{label}</button>)}</div>
    {view===0&&<>
      <div className="grp-scope">{p.data.entities.map(e=><article key={e.code}><span className={'grp-mode '+e.mode}>{labels[e.mode]}</span>
        <b>{e.name}</b><small>{e.parent?e.parent+' → ':''}{e.code} · {e.percent}%</small><small>{e.ref}</small></article>)}</div>
      <p className="grp-meta">{p.data.policy}</p>
      <p>{p.prior ? T('承接已核准底稿','Prior approved paper')+' · '+p.prior.number+' · '+p.prior.day : T('首期按输入的期初净额分摊，未承接历史核准尾差。','First period. Opening balances are attributed from supplied totals without historical rounding adjustments.')}</p>
      <Table head={[T('权益变动','Equity bridge'),T('期初','Opening'),T('损益','Profit'),T('对外分派','Distributions'),T('期末','Closing')]}>
        {[[T('归属母公司','Owners'),s.ownerOpening,s.ownerProfit,s.dividends-s.nciDividends,s.ownerEquity],
          [T('少数股东','Non-controlling interests'),s.nciOpening,s.nciProfit,s.nciDividends,s.nciEquity],
          [T('合计','Total'),s.ownerOpening+s.nciOpening,s.profit,s.dividends,s.equity]].map(([label,...xs])=>
          <tr key={label}><td>{label}</td>{xs.map((x,i)=><td key={i}>{money(x)}</td>)}</tr>)}
      </Table>
      <div className="grp-flow">{[[T('商誉','Goodwill'),s.goodwill],[T('期初存货利润转回','Prior profit released'),s.released],[T('期末递延利润','Deferred at close'),s.unrealized],[T('负债','Liabilities'),s.liabilities]].map(([k,x])=><span key={k}>{k} <b>{money(x)}</b></span>)}</div>
    </>}
    {view===1&&<Table head={[T('组别 / 依据','Group / Ref'),T('主体','Entities'),T('项目','Category'),T('借方','Debit'),T('贷方','Credit')]}>
      {r.journal.map((j,i)=>j.entries.map((e,k)=><tr key={i+'-'+k}><td>{!k?<><b>{i+1} · {kind(j.kind)}</b>　{j.ref}</>:null}</td><td>{!k?j.seller+' / '+j.buyer:''}</td><td>{kind(e.column)}</td><td>{e.amount>0?money(e.amount):'—'}</td><td>{e.amount<0?money(-e.amount):'—'}</td></tr>))}</Table>}
    {view===2&&<Table head={[T('借正贷负','Debit + / Credit −'),T('单体合计','Combined'),T('调整','Adjustments'),T('合并后','Consolidated')]}>
      {r.trial.map(x=><tr key={x.column}><td>{kind(x.column)}</td><td>{money(x.before)}</td><td>{money(x.adjust)}</td><td><b>{money(x.after)}</b></td></tr>)}</Table>}
    {view===3&&<Table head={[T('主体','Entity'),T('直接持股','Direct'),T('穿透持股','Effective'),T('调整后损益','Adjusted P&L'),T('少数股东损益','NCI profit'),T('少数股东分派','NCI paid'),T('期末少数权益','Closing NCI')]}>
      {r.interests.map(x=><tr key={x.entity}><td>{x.entity}</td><td>{x.percent}%</td><td>{x.effective}%</td><td>{money(x.adjustedProfit)}</td><td>{money(x.nciProfit)}</td><td>{money(x.nciDividends)}</td><td>{money(x.closing)}</td></tr>)}</Table>}
    {view===4&&<>
      <input type="search" value={filter} onChange={e=>Filter(e.target.value)} placeholder={T('查主体、行号、类别、配对编号','Filter entity, row, category or reference')}/>
      <Table head={[T('主体','Entity'),T('行号','Row ID'),T('类别','Category'),T('金额','Amount'),T('对手','Peer'),T('配对编号','Reference')]}>
        {lines.map(x=><tr key={JSON.stringify([x.entity,x.account])}><td>{x.entity}</td><td>{x.account}</td><td>{kind(x.kind)}</td><td>{money(x.amount)}</td><td>{x.peer||'—'}</td><td>{x.ref||'—'}</td></tr>)}</Table>
      {!!p.data.lots.length&&<Table head={[T('期初批次','Opening lot'),T('双方','Parties'),T('结算价','Transfer price'),T('集团成本','Group cost')]}>
        {p.data.lots.map(x=><tr key={x.ref}><td>{x.ref}</td><td>{x.seller} → {x.buyer}</td><td>{money(x.price)}</td><td>{money(x.cost)}</td></tr>)}</Table>}
    </>}
    <div className="grp-proof"><ShieldCheck size={16}/><span>{T('借贷平衡 · 权益及利润已勾稽','Balanced · Equity and profit reconciled')}　{r.journal.length} {T('组抵销','eliminations')}</span><span>SHA-256 · {p.source.slice(0,12)}</span></div>
    {p.makerName&&<p>{T('经办','Prepared by')}　{sample(p.makerName,demo)} · {p.created}</p>}
    {[p.first,p.final].map((step,i)=>step&&<p key={i}>{i?(step.accepted?T('核准','Approved'):T('退回','Returned')):T('初审','First review')}　{sample(step.name,demo)} · {step.decided}　{step.note}</p>)}
  </div>
}

export default function Consolidation({u,request,demo,say,ui}){
  useLanguage()
  if(u.admin||!['all','reporting'].includes(u.scope)||!['prepare','review','read'].includes(u.role))return null
  return <Desk key={JSON.stringify([u.id,u.fund,u.role,u.scope,u.duty])} {...{u,request,demo,say,ui}}/>
}

function Desk({u,request,demo,say,ui}){
  const {B,Table,Note}=ui, id=useId()
  const [open,Open]=useState(false),[rows,Rows]=useState([]),[file,File]=useState(null),[paper,Paper]=useState(null)
  const [error,Err]=useState(''),[busy,Busy]=useState(false),[note,SetNote]=useState(''),[ok,Confirm]=useState(false)
  const alive=useRef(false),locked=useRef(false),inp=useRef(null)
  const prep=u.role==='prepare',review=u.role==='review',visible=paper?.id,required=paper?.required
  const action=review&&paper?.status==='pending'&&paper.maker!==u.id
  const needFirst=required&&!paper?.first
  useEffect(()=>{alive.current=true;return()=>{alive.current=false}},[])
  function reset(p=null){Paper(p);Confirm(false);SetNote('');Err('')}
  async function run(path,data={}){
    if(locked.current)return
    locked.current=true;Busy(true);Err('')
    try {
      if(['preview','submit'].includes(path))Object.assign(data,await read(file))
      if(!alive.current)return
      const result=await request('group_'+path,data)
      if(!alive.current)return
      if(path==='overview')Rows(result.batches)
      else if(path==='template'||path==='excel')say(T('工作簿已下载','Workbook downloaded'))
      else {
        reset(result)
        if(path!=='preview'){
          File(null);if(inp.current)inp.current.value=''
        }
        if(['submit','review','endorse'].includes(path)){
          say(path==='submit'?T('已提交独立复核','Submitted for review'):T('复核记录已保存','Decision recorded'))
          const updated=await request('group_overview',{})
          if(alive.current)Rows(updated.batches)
        }
      }
    } catch(e){if(alive.current)Err(e.message)}
    finally{locked.current=false;if(alive.current)Busy(false)}
  }
  const key=paper&&{id:paper.id,stamp:paper.stamp}
  return <section className="je-desk grp-desk"><div className="je-head">
    <button type="button" className="je-title" aria-expanded={open} aria-controls={id} onClick={()=>{Open(!open);if(!open)run('overview')}}>
      <GitFork size={17}/><span>{T('合并与内部抵销','Group consolidation')}</span><small>CNY</small><ChevronDown size={16}/>
    </button><small>{T('独立底稿 · 不回写单体账','Working paper · No ledger write-back')}</small></div>
    <div id={id} hidden={!open}><fieldset disabled={busy}>
      {prep&&<div className="grp-start">
        <div><h3>{T('从已调整的试算表开始','Start with adjusted trial balances')}</h3>
        <p>{T('期间一致、期初前取得、股权不变。按书面判断指定合并范围，先在外部处理折算、购买价分摊及税项。','Use a common period and fixed opening ownership. Document the perimeter, translation, acquisition and tax adjustments first.')}</p>
        <p>{T('试用可下载 Quay 合成样例并原样导入。再次提交请更换 Scope 中的底稿编号。','Try the Quay workbook unchanged. For a revision, use a new paper number on Scope.')}</p></div>
        <div className="grp-tools"><B i={Download} onClick={()=>run('template')}>{T('下载合并模板','Get group workbook')}</B>
        <label>{T('选择试算表','Choose workbook')}<input ref={inp} type="file" accept=".xlsx" onChange={e=>{File(e.target.files?.[0]||null);reset()}}/></label>
        <B i={ArrowRight} kind="ink" onClick={()=>{reset();run('preview')}} disabled={!file}>{T('试算抵销','Preview eliminations')}</B></div>
      </div>}
      <div className="grp-title"><h3>{T('合并底稿','Group papers')}</h3><B i={RefreshCw} onClick={()=>run('overview')}>{T('刷新清单','Refresh papers')}</B></div>
      {rows.length?<Table head={[T('编号','Reference'),T('截止日','As of'),T('经办','Maker'),T('状态','Status'),T('操作','Action')]}>
        {rows.map(x=><tr key={x.id}><td><b>{x.number}</b> · R{x.revision}</td><td>{x.day}</td><td>{sample(x.makerName,demo)}</td><td>{status(x.status)}</td><td><B onClick={()=>{reset();run('detail',{id:x.id})}}>{T('打开底稿','Open paper')}</B></td></tr>)}</Table>:<p>{T('暂无可查看的合并版本。','No papers available yet.')}</p>}
      {paper&&<><Figures key={paper.stamp||paper.signature} paper={paper} {...{ui,demo}}/>
        {paper.status!=='approved'&&paper.status!=='returned'&&
           <p>{T('审批金额','Approval amount')}　{money(paper.report.exposure)} · {required?T('须两位独立复核人','Two independent reviewers'):T('须独立复核','Independent review')}</p>}
        {(prep&&!visible||action)&&<div className="grp-decision">
          {action&&<label>{T('复核意见','Review note')}<input value={note} maxLength={300} onChange={e=>SetNote(e.target.value)}/></label>}
          <label className="tick"><input type="checkbox" checked={ok} onChange={e=>Confirm(e.target.checked)}/>{T('已核对合并范围、税项、双边凭据及权益归属','I checked scope, tax, reciprocal evidence and attribution')}</label>
          {prep?<B kind="ink" i={FileCheck2} disabled={!ok} onClick={()=>run('submit',{signature:paper.signature})}>{T('提交合并底稿','Submit group paper')}</B>:
            <div className="grp-tools"><B onClick={()=>run('review',{...key,accept:false,note:note.trim()})} disabled={!note.trim()}>{T('退回修改','Return for changes')}</B>
            {paper.lapsed?<span>{T('初审授权已失效，请退回重提。','First review expired. Return for resubmission.')}</span>:paper.first?.reviewer===u.id?<span>{T('请由另一位复核人终审','Awaiting another reviewer')}</span>:
             <B kind="ink" disabled={!ok} onClick={()=>needFirst?run('endorse',{...key,note:note.trim()}):run('review',{...key,accept:true,note:note.trim()})}>{needFirst?T('完成合并初审','Record first review'):T('核准合并底稿','Approve group paper')}</B>}</div>}
        </div>}
        {paper.status==='approved'&&u.role!=='read'&&<B kind="ink" i={Download} onClick={()=>run('excel',key)}>{T('导出核准合并底稿','Export approved paper')}</B>}
      </>}
      {busy&&<p role="status">{T('正在核对…','Checking…')}</p>}
      {error&&<Note bad>{explain(error)}</Note>}
    </fieldset></div>
  </section>
}
