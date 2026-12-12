import React, {useEffect, useId, useRef, useState} from 'react'
import {english, explain, sample, useLanguage} from './i18n.jsx'
import './vehicles.css'

const T = (zh,en) => english() ? en : zh
const kinds = {parallel:['平行载体','Parallel vehicle'], spv:['SPV','SPV'], direct:['直接投资','Direct holder']}
const stages = {pending:['待复核','In review'], returned:['已退回','Returned'], approved:['已核准','Approved']}
const metrics = {
  invested:['累计投资','Invested'], cost:['剩余成本','Cost'], receivable:['在途退出款','Receivable'],
  value:['估值','Fair value'], exit:['净退出对价','Net disposal'], collected:['退出实收','Exit cash'],
  dividend:['分红','Dividends'], received:['累计实收','Received'], realized:['已实现','Realized']
}
const eventNames = {project:['立项','Project'],buy:['交割','Buy'],sell:['退出','Sell'],collect:['收款','Collection'],
  dividend:['分红','Dividend'],mark:['估值','Mark']}
const label = (group,k) => T(...group[k])
const keys = Object.keys(metrics)
const cash = n => {
  if(n==null) return '—'
  const s = String(n).replace(/^-/,'').padStart(3,'0')
  return (n<0?'−':'')+s.slice(0,-2).replace(/\B(?=(\d{3})+(?!\d))/g,',')+'.'+s.slice(-2)
}
const dateTime = dt => dt?.slice(0,19).replace('T',' ')
const projectName = p => p.number+' · '+p.name
const blankVehicle = day => ({code:'',name:'',kind:'parallel',currency:'CNY',day,ref:''})
const blankLink = () => ({project:'',vehicle:'',percent:''})
const blankStake = () => ({owner:'',target:'',percent:''})

export default function Vehicles({u,request,asof,demo,say,ui}) {
  useLanguage()
  if(u?.admin || !['prepare','review','read'].includes(u?.role) ||
     (u.scope && !['operations','all'].includes(u.scope))) return null
  const identity = JSON.stringify([u.id,u.fund,u.duty,u.scope,u.role,asof])
  return <Panel key={identity} {...{u,request,asof,demo,say,ui}}/>
}

function Panel({u,request,asof,demo,say,ui}) {
  const {B,Note} = ui
  const [open,setOpen] = useState(false)
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const [catalog,setCatalog] = useState(null)
  const [draft,setDraft] = useState(null)
  const [view,setView] = useState(null)
  const [note,setNote] = useState('')
  const region = useId()
  const lock = useRef(false)
  const live = useRef(true)
  const heading = useRef(null)
  useEffect(()=>{live.current=true;return ()=>{live.current=false}},[])
  useEffect(()=>{
    if(open && (error || view || draft)) heading.current?.focus({preventScroll:false})
  }, [error,view,!!draft])
  const call = (path,p={})=>request('vehicle_'+path,{fund:u.fund,asUser:u.id,asDuty:u.duty||'',...p})
  async function run(fn) {
    if(lock.current) return
    lock.current=true
    setBusy(true)
    setError('')
    try{ await fn() }
    catch(e){
      if(live.current) {
        setError(e.message)
        if(e.status===401) location.reload()
      }
    } finally {
      lock.current=false
      if(live.current) setBusy(false)
    }
  }
  const load = async()=>setCatalog(await call('overview',{asof}))
  function reset(next=null,edit=null) {
    setNote('')
    setError('')
    setView(next)
    setDraft(edit)
  }
  function toggle(){
    setOpen(!open)
    if(!open && !catalog) run(load)
  }
  function create(source){
    run(async()=>{
      const recent=catalog.batches.find(r=>r.status==='approved')
      const previous=source || (recent && (await call('detail',{id:recent.id})).data)
      reset(null,previous ? {...previous,day:asof,number:'',ref:''} : {
        day:asof,number:'',ref:'',vehicles:[blankVehicle(asof)],stakes:[],allocations:[blankLink()]
      })
    })
  }
  async function finish(next,message) {
    reset(next)
    setCatalog(c=>({...c,active:next.status==='approved' && next.day<=asof ? next.id : c.active,
      batches:[next,...c.batches.filter(b=>b.id!==next.id)]}))
    if(live.current) say?.(message)
  }
  const preview = ()=>run(async()=>setView(await call('preview',{data:draft})))
  const submit = ()=>run(async()=>finish(await call('submit',{data:view.data,signature:view.signature}),
    T('已提交载体方案','Plan submitted')))
  const decide = action=>run(async()=>{
    const first=action==='endorse'
    const result=await call(first?'endorse':'review',{id:view.id,stamp:view.stamp,note:note.trim(),
      ...(!first && {accept:action==='approve'})})
    await finish(result,first?T('已初审','First review recorded'):label(stages,result.status))
  })
  const download = ()=>run(()=>call('excel',{id:view.id,stamp:view.stamp,...(view.live && {asof})}))
  const pending = catalog?.batches.find(r=>r.status==='pending')
  const latest = catalog?.batches.find(r=>r.status==='approved')
  const canStart = u.role==='prepare' && catalog?.projects.length && !pending &&
    asof>catalog.cutoff && (!latest || asof>latest.day)
  const review = u.role==='review' && view?.status==='pending' && view.maker!==u.id
  const first = view?.required && !view?.first
  const within = u.limit==null || (view && u.limit>=view.exposure)
  const canExport = within && (u.limit==null || u.limit>=(view?.exportExposure??view?.exposure))
  return <section className="fh-vehicles">
    <div className="vh-bar">
      <button className="vh-switch" type="button" aria-expanded={open} aria-controls={region}
        data-vehicle="toggle" onClick={toggle} disabled={busy}>
        <span aria-hidden="true">{open?'−':'+'}</span>{T('投资载体与穿透','Vehicles & look-through')}<small>{asof}</small>
      </button>
      {open && !draft && !view && <B kind="plain" disabled={busy} onClick={()=>run(load)}>{T('刷新','Refresh')}</B>}
    </div>
    <div id={region} hidden={!open} aria-busy={busy}>
      <div tabIndex={-1} ref={heading} className="vh-caption">
        {error && <Note bad>{explain(error)}</Note>}
        {busy && <small role="status">{T('正在处理…','Working…')}</small>}
      </div>
      {catalog && <fieldset disabled={busy}>
        {!view && !draft && <>
          <div className="vh-bar">
            <div><b>{catalog.fundName}</b><small>{catalog.projects.length} {T('个已过账投资项目',catalog.projects.length===1?'posted investment':'posted investments')} · CNY</small></div>
            <div className="vh-actions">
              {catalog.active && <B data-vehicle="report" kind="ink" onClick={()=>run(async()=>reset(await call('report',{asof})))}>
                {T('查询日穿透报告','As-of report')}</B>}
              {!!canStart && <B data-vehicle="new" onClick={()=>create()}>{latest?T('沿用上版新建','New version'):T('新建方案','New plan')}</B>}
            </div>
          </div>
          <p>{T('按本基金的已过账项目分摊，仅供管理报告。金额沿用 FH 人民币口径，不做合并、换汇或过账。','For management reporting on posted projects in this fund. Amounts stay in FH CNY. No consolidation, conversion or posting.')}</p>
          {!catalog.projects.length && <Note>{T('查询日尚无已过账交割。','No purchases posted by this date.')}</Note>}
          {u.role==='prepare' && !!catalog.projects.length && !canStart && <Note>
            {pending?T('已有方案待复核。退回后可复制修订。','One plan is pending. Returned plans can be copied for revision.'):
              T('请将运营查询日调至锁期和最近核准日之后。','Choose a date after the lock and the latest approval.')}
          </Note>}
          <h3>{T('方案记录','Plan history')}</h3>
          {!catalog.batches.length && <small>{T('暂无方案','No plans yet')}</small>}
          {catalog.batches.map(b=><div className="vh-record" key={b.id}>
            <B kind="link" data-vehicle="detail" onClick={()=>run(async()=>reset(await call('detail',{id:b.id})))}>
              {b.number} · {b.day}</B>
            <span>{sample(b.makerName,demo)} {b.reviewerName && ' → '+sample(b.reviewerName,demo)}</span>
            <span className={b.status==='approved'?'vh-ok':'vh-status'}>{label(stages,b.status)}</span>
          </div>)}
        </>}
        {!view && draft && <Editor {...{draft,setDraft,catalog,preview,B}} cancel={()=>reset()}/>}
        {view && <>
          <div className="vh-bar">
            {draft?<B data-vehicle="edit" kind="link" onClick={()=>reset(null,draft)}>{T('返回修改','Edit inputs')}</B>:
              <B kind="link" data-vehicle="back" onClick={()=>{reset();run(load)}}>{T('返回方案记录','Back to plans')}</B>}
            {view.status==='approved' && u.role!=='read' &&
              <B data-vehicle="excel" disabled={!canExport} onClick={download}>{T('导出穿透报告','Export report')} · XLSX</B>}
            {view.status==='approved' && u.role!=='read' && !canExport &&
              <Note bad>{T('当前穿透金额超过授权额度，无法导出。','Export unavailable. Exposure exceeds your delegated limit.')}</Note>}
            {view.status==='returned' && !!canStart &&
              <B onClick={()=>create(view.data)}>{T('复制修订','Revise copy')}</B>}
          </div>
          <Report {...{view,demo}}/>
          {draft && <div className="vh-actions">
            <B kind="ink" data-vehicle="submit" onClick={submit}>{T('提交独立复核','Submit for review')}</B>
          </div>}
          {review && <div className="vh-review">
            {!within && <Note bad>{T('超出本次授权额度','Above your delegated limit')}</Note>}
            {view.first?.reviewer===u.id && <Note>{T('请由另一位复核人终审。','Another reviewer must approve.')}</Note>}
            <label>{T('复核意见 · 退回必填','Review note · Required for return')}
              <input name="note" value={note} onChange={e=>setNote(e.target.value)} maxLength={240}/></label>
            <div className="vh-actions">
              <B data-vehicle="return" disabled={!note.trim() || !within} onClick={()=>decide('return')}>{T('退回','Return')}</B>
              <B kind="ink" data-vehicle={first?'endorse':'approve'} disabled={!within || view.first?.reviewer===u.id}
                onClick={()=>decide(first?'endorse':'approve')}>{first?T('确认初审','First review'):T('核准方案','Approve plan')}</B>
            </div>
          </div>}
        </>}
      </fieldset>}
    </div>
  </section>
}


function Totals({rows,group}) {
  const sums = new Map()
  for(const r of rows) {
    const target=r[group]
    if(!target) continue
    const [whole,part='']=r.percent.split('.')
    const value=/^\d{1,3}(\.\d{1,6})?$/.test(r.percent) ? Number(whole)*1e6+Number(part.padEnd(6,'0')) : NaN
    sums.set(target,(sums.get(target)??0)+value)
  }
  return <div className="vh-actions">{Array.from(sums,([target,n])=>
    <small key={target} className={n===1e8?'vh-ok':'vh-status'}>
      {target} · {Number.isFinite(n)?n/1e6+'%':T('待补','Incomplete')} / 100%
    </small>)}</div>
}

function Editor({draft,setDraft,catalog,preview,cancel,B}) {
  const {vehicles,stakes,allocations} = draft
  const holders=vehicles.filter(v=>v.code.trim())
  const options=holders.map(v=>[v.code,v.code+' · '+v.name])
  const spvs=holders.filter(v=>v.kind==='spv').map(v=>[v.code,v.code+' · '+v.name])
  const projects=catalog.projects.map(p=>[p.id,projectName(p)])
  const names=new Map(projects)
  function update(group,i,field,value){
    const next = {...draft,[group]:draft[group].map((r,j)=>j===i?{...r,[field]:value}:r)}
    const old = vehicles[i]?.code
    if(group==='vehicles' && field==='code' && old && holders.filter(v=>v.code===old).length===1) {
      const rename = s=>s===old ? value : s
      next.stakes=stakes.map(e=>({...e,owner:rename(e.owner),target:rename(e.target)}))
      next.allocations=allocations.map(a=>({...a,vehicle:rename(a.vehicle)}))
    }
    setDraft(next)
  }
  function add(group,row) {
    setDraft({...draft,[group]:[...draft[group],row]})
  }
  function remove(group,i) {
    const next={...draft,[group]:draft[group].filter((_,j)=>i!==j)}
    if(group==='vehicles'){
      const clear=s=>s===vehicles[i].code?'':s
      next.stakes=stakes.map(e=>({...e,owner:clear(e.owner),target:clear(e.target)}))
      next.allocations=allocations.map(a=>({...a,vehicle:clear(a.vehicle)}))
    }
    setDraft(next)
  }
  function line(group,i) {
    const row=draft[group][i]
    return {
      field:(k,title,props={})=><label>{title}
        <input name={k} required value={row[k]} onChange={e=>update(group,i,k,e.target.value)} {...props}/></label>,
      choose:(k,title,opts)=><label>{title}
        <select required name={k} value={row[k]} onChange={e=>update(group,i,k,e.target.value)}>
          <option value="">{T('请选择','Choose')}</option>
          {opts.map(([id,name],j)=><option key={j} value={id}>{name}</option>)}
        </select></label>,
      drop:<B kind="plain" aria-label={T('移除第','Remove row ')+(i+1)+T('行','')}
        onClick={()=>remove(group,i)}>{T('移除','Remove')}</B>
    }
  }
  return <form onSubmit={e=>{e.preventDefault();preview()}}>
    <div className="vh-bar"><h3>{T('载体方案','Vehicle plan')} · {draft.day}</h3>
      <B kind="plain" onClick={cancel}>{T('取消','Cancel')}</B></div>
    <small>{T('运营查询日为生效日。新版本须保留已关联的项目。','The operations date is the effective date. Retain all previously linked projects.')}</small>
    <div className="vh-grid">
      <label>{T('方案编号','Plan number')}
        <input name="number" required maxLength={40} value={draft.number} onChange={e=>setDraft({...draft,number:e.target.value})}/></label>
      <label>{T('分摊依据 · 文件及页码','Allocation evidence · File and page')}
        <input name="ref" required maxLength={240} value={draft.ref} onChange={e=>setDraft({...draft,ref:e.target.value})}/></label>
    </div>
    <div className="vh-bar"><h3>1 · {T('载体','Vehicles')}</h3>
      <B data-vehicle="add-vehicle" onClick={()=>add('vehicles',blankVehicle(draft.day))}>{T('添加载体','Add vehicle')}</B></div>
    {vehicles.map((v,i)=>{
      const {field,choose,drop}=line('vehicles',i)
      return <div className="vh-line vh-master" key={i}>
        {field('code',T('编号','Code'),{maxLength:40})}
        {field('name',T('名称','Name'),{maxLength:100})}
        {choose('kind',T('类型','Type'),Object.keys(kinds).map(k=>[k,label(kinds,k)]))}
        {field('currency',T('币种','Currency'),{maxLength:3,pattern:'[A-Za-z]{3}'})}
        {field('day',T('日期','Date'),{type:'date',name:'vehicleDay',max:draft.day})}
        {field('ref',T('登记依据','Evidence'),{name:'vehicleRef',maxLength:240})}{drop}
      </div>
    })}
    <div className="vh-bar"><h3>2 · {T('多级持股','SPV ownership')}</h3>
      <B disabled={!spvs.length || holders.length<2} data-vehicle="add-stake" onClick={()=>add('stakes',blankStake())}>
        {T('添加持股','Add stake')}</B></div>
    <small>{T('持有人 → 被持有的 SPV。每个有上层持有人的 SPV 合计须为 100%。无上层持有人的载体即为穿透终点。','Holder → owned SPV. Each owned SPV must total 100%. The chain stops at a holder with no parent.')}</small>
    {stakes.map((e,i)=>{
      const {field,choose,drop}=line('stakes',i)
      return <div className="vh-line" key={i}>
        {choose('owner',T('持有人','Holder'),options)}
        {choose('target',T('被持有 SPV','Owned SPV'),spvs)}
        {field('percent',T('持股比例 %','Ownership %'),{name:'stakePercent',inputMode:'decimal',maxLength:10})}{drop}
      </div>
    })}
    <Totals rows={stakes} group="target"/>
    <div className="vh-bar"><h3>3 · {T('项目直接权益','Direct project interests')}</h3>
      <B data-vehicle="add-link" onClick={()=>add('allocations',blankLink())}>{T('关联项目','Link project')}</B></div>
    <small>{T('可多行关联同一项目，直接权益须合计 100%。比例最多六位小数。穿透比例按路径连乘。','Use multiple rows per project. Direct interests must total 100%. Enter up to six decimals. Effective interests multiply along each path.')}</small>
    {allocations.map((a,i)=>{
      const {field,choose,drop}=line('allocations',i)
      return <div className="vh-line" key={i}>
        {choose('project',T('已过账项目','Posted project'),projects)}
        {choose('vehicle',T('直接持有人','Direct holder'),options)}
        {field('percent',T('直接权益 %','Direct %'),{inputMode:'decimal',maxLength:10})}{drop}
      </div>
    })}
    <Totals rows={allocations.map(a=>({...a,project:names.get(a.project)}))} group="project"/>
    <div className="vh-actions"><button type="submit" className="b ink" data-vehicle="preview"
      disabled={!vehicles.length || !allocations.length}>{T('试算并核对','Preview and reconcile')}</button></div>
  </form>
}


function Matrix({rows,heads,children}) {
  return <div className="vh-scroll" tabIndex={0}>
    <table><thead><tr>{heads.map((s,i)=><th scope="col" key={i}>{s}</th>)}</tr></thead>
      <tbody>{rows.map(children)}</tbody></table>
  </div>
}

function Amounts({rows,byVehicle=false}) {
  const prefix=byVehicle?[T('穿透载体','Ultimate vehicle')]:[T('权益路径','Ownership path'),T('比例','Interest')]
  return <Matrix heads={[...prefix,...keys.map(k=>label(metrics,k))]} rows={rows}>
    {r=><tr key={r.vehicle}>
      <th scope="row">{byVehicle?r.vehicle:r.path.join(' → ')}</th>
      {!byVehicle && <td>{r.percent}%</td>}
      {keys.map(k=><td key={k}>{cash(r.amounts[k])}
        {!!r.tail?.[k] && <sup title={T('余分调整','Rounding adjustment')}>{r.tail[k]>0?'+1':'−1'}</sup>}</td>)}
    </tr>}
  </Matrix>
}

function Bridge({rows}) {
  if(!rows?.length) return null
  const adjustments=rows.flatMap(r=>keys.filter(k=>r.difference?.[k]).map(k=>({
    code:r.vehicle,metric:k,delta:r.difference[k],direct:r.direct[k],rolled:r.amounts[k]
  })))
  return <details data-vehicle="bridge">
    <summary>{T('SPV 逐层汇总与尾差','SPV roll-up and rounding')} · {rows.length}</summary>
    <small>{T('按最终持有人金额向上汇总，各层不相加。仅直接持有项目的 SPV 比较尾差。','Roll up final allocations without adding levels. Only direct SPVs have a rounding comparison.')}</small>
    <Amounts rows={rows}/>
    {adjustments.length?<Matrix rows={adjustments} heads={['SPV',T('指标','Metric'),T('直接','Direct'),
      T('穿透汇总','Roll-up'),T('尾差 · 分','Delta · cents')]}>
      {r=><tr key={r.code+' '+r.metric}><th scope="row">{r.code}</th><td>{label(metrics,r.metric)}</td>
        <td>{cash(r.direct)}</td><td>{cash(r.rolled)}</td><td>{r.delta>0?'+':''}{r.delta}</td></tr>}
    </Matrix>:<small>{T('穿透汇总与直接分摊无尾差。','No differences between roll-up and direct attribution.')}</small>}
  </details>
}

function Project({p,first}) {
  return <details open={first} className="vh-project">
    <summary>{projectName(p)} · {T('成本','Cost')} {cash(p.amounts.cost)} · {T('估值','Value')} {cash(p.amounts.value)}</summary>
    <div className="vh-section"><b>{T('穿透经济权益','Effective interests')}</b>
      {p.amounts.value==null?<span className="vh-status">{T('缺少估值','Missing mark')}</span>:
        p.valuation && <small>{T('估值日','Mark date')} · {p.valuation}</small>}</div>
    <Amounts rows={p.ultimate}/>
    <div className="vh-section"><b>{T('直接权益','Direct interests')}</b></div>
    <Amounts rows={p.direct}/>
    <Bridge rows={p.bridge}/>
    <div className="vh-section"><b>{T('逐项勾稽','Reconciliation')}</b>
      <span className="vh-ok">{T('有金额的项目指标差额均为零','All available amounts reconcile')}</span></div>
    <Matrix rows={keys} heads={[T('指标','Metric'),'FH',T('直接合计','Direct'),T('直接差额','Direct Δ'),
      T('穿透合计','Ultimate'),T('穿透差额','Ultimate Δ')]}>
      {k=><tr key={k}><th scope="row">{label(metrics,k)}</th><td>{cash(p.amounts[k])}</td>
        {['direct','ultimate'].map(level=><React.Fragment key={level}>
          <td>{p.amounts[k]==null?'—':cash(p[level].reduce((n,r)=>n+BigInt(r.amounts[k]),0n))}</td>
          <td className="vh-ok">{cash(p[level+'Difference'][k])}</td>
        </React.Fragment>)}</tr>}
    </Matrix>
    <details><summary>{T('项目来源与过账序号','Source events & posting numbers')} · {p.source.length}</summary>
      <Matrix rows={p.source} heads={[T('事项','Reference'),T('类型','Event'),T('日期','Date'),T('金额','Amount'),T('凭证','Journal')]}>
        {r=><tr key={r.id}><th scope="row">{r.number} · R{r.version}</th><td>{label(eventNames,r.type)}</td>
          <td>{r.day}</td><td>{r.type==='project'?'—':cash(r.amount)}</td>
          <td>{r.seq?'JE-'+String(r.seq).padStart(6,'0'):T('核准事项','Approved event')}</td></tr>}
      </Matrix>
    </details>
  </details>
}

function Report({view,demo}) {
  const {report,data,status}=view
  const witness=name=>sample(name,demo)
  return <div className="vh-report" data-vehicle="report-body">
    <div className="vh-bar">
      <h3>{data.number} · {view.live?T('查询日重算','As-of report'):view.id?T('提交快照','Submission snapshot'):T('试算','Preview')}</h3>
      {status && <span data-vehicle={status} className={status==='approved'?'vh-ok':'vh-status'}>{view.live?T('结构已核准','Plan approved'):label(stages,status)}</span>}
    </div>
    <div className="vh-facts">
      <div><small>{T('基金 / 报告日','Fund / report date')}</small>{report.fundName} · {report.asof}</div>
      <div><small>{T('生效日','Effective date')}</small>{data.day}</div>
      <div><small>{T('方案审批金额','Review exposure')}</small>CNY {cash(view.exposure)}</div>
      {view.required && <div><small>{T('复核要求','Review policy')}</small>{T('初审及独立终审','Two reviewers')}</div>}
    </div>
    {view.live && view.sourceChanged && <p className="vh-status">{T('项目来源已变化。此表按查询日重算，核准时的金额可在方案记录查看。','Sources changed after approval. These amounts are remeasured. See plan history for the signed amounts.')}</p>}
    {data.ref && <p>{T('依据','Evidence')} · {data.ref}</p>}
    {view.id && <div className="vh-history">
      <small>{T('经办','Prepared')} · {witness(view.makerName)} · {dateTime(view.created)}</small>
      {view.endorsements?.map(e=><small key={e.id}>{T('初审','First review')} · {witness(e.name)} · {dateTime(e.decided)} {e.note}</small>)}
      {view.reviewerName && <small>{T('复核','Reviewed')} · {witness(view.reviewerName)} · {dateTime(view.decided)} {view.note}</small>}
    </div>}
    <details><summary>{T('载体登记与持股依据','Register and ownership')} · {data.vehicles.length}</summary>
      <Matrix rows={data.vehicles} heads={[T('编号','Code'),T('名称','Name'),T('类型','Type'),T('币种','Currency'),T('日期','Date'),T('依据','Reference')]}>
        {v=><tr key={v.code}><th scope="row">{v.code}</th><td>{v.name}</td><td>{label(kinds,v.kind)}</td>
          <td>{v.currency}</td><td>{v.day}</td><td>{v.ref || '—'}</td></tr>}
      </Matrix>
      {data.stakes.map(e=><p key={e.owner+' '+e.target}>{e.owner} → {e.target} · {e.percent}%</p>)}
    </details>
    <div className="vh-section"><b>{T('穿透汇总','Ultimate totals')} · CNY</b>
      <small>{report.projects.length} {T('个项目已关联',report.projects.length===1?'linked project':'linked projects')}</small></div>
    <Amounts rows={report.totals} byVehicle/>
    {!!report.unassigned.length && <details open className="vh-status">
      <summary>{T('未纳入的项目','Unassigned projects')} · {report.unassigned.length}</summary>
      {report.unassigned.map(p=><small key={p.id}>{projectName(p)} · {T('成本','Cost')} {cash(p.amounts.cost)}</small>)}
    </details>}
    <p>{T('直接层和穿透层分别核对，不相加。空估值以横线显示。上标为补差分，按绝对值余数从大到小分配，同余时按载体编号升序，最后恢复正负号。',
      'Direct and ultimate views reconcile separately. Dashes show missing marks. Superscripts show residual cents assigned by largest absolute remainder, then vehicle code, with the sign restored.')}</p>
    {report.projects.map((p,i)=><Project key={p.id} p={p} first={i===0}/>)}
    <small className="vh-hash">{T('快照校验','Snapshot')} · SHA-256 · {view.signature}</small>
    {view.live && <small>{T('查询日报告','As-of report')} · SHA-256 · {view.reportHash}</small>}
  </div>
}
