import React, {useEffect, useRef, useState} from 'react'
import {account, english, explain, sample, useLanguage} from './i18n.jsx'
import './security_marks.css'

const T = (zh,en) => english() ? en : zh
const missing = () => T('缺失','Missing')
const notLoaded = () => T('未取数','Not loaded')
const present = s => s!=null && String(s).trim()!==''
const issueText = x => typeof x==='string' ? explain(x) : T(x?.zh,x?.en) || x?.zh || x?.en
const asCents = n => typeof n==='bigint' ? n : Number.isSafeInteger(n) ? BigInt(n) : null
function money(n) {
  const value = asCents(n)
  if (value===null) return missing()
  const digits = (value<0n ? -value : value).toString().padStart(3,'0')
  return (value<0n?'-':'')+digits.slice(0,-2).replace(/\B(?=(\d{3})+(?!\d))/g,',')+'.'+digits.slice(-2)
}
function sum(rows,field) {
  let total = 0n
  for (const row of rows) {
    const n = asCents(row[field])
    if (n===null) return null
    total+=n
  }
  return total
}
function monthEnd(month) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return ''
  const date = new Date(month+'-01T00:00:00Z')
  date.setUTCMonth(date.getUTCMonth()+1,0)
  return date.toISOString().slice(0,10)
}
const markMemo = memo => memo.startsWith('证券估值 / Securities · ') ?
  memo.replace('证券估值 / Securities',T('证券估值','Securities valuation')) : explain(memo)
const maxCents=BigInt(Number.MAX_SAFE_INTEGER)
const methodName = method => ({
  usd:T('美元总市值','USD market value'),cny:T('人民币总市值','CNY market value'),cost:T('按成本持有','At cost')
})[method] || missing()
const navNote = () => T('估值利得或损失过账后影响基金净值，请勿重复手工调整。',
  'Posted valuation gains or losses affect NAV. Do not book the same adjustment manually.')

// Keep both monetary values and FX rates in base ten until the last half-up rounding to cents.
function decimal(text,places) {
  const s = text.trim()
  if (!/^\d+(\.\d+)?$/.test(s)) return null
  const [whole,fraction=''] = s.split('.')
  return whole.length>(places===8?5:12) || fraction.length>places ? null : BigInt(whole+fraction.padEnd(places,'0'))
}
function calculate(row,choice) {
  const {method} = choice
  const reason = choice.reason.trim()
  const input = {key:row.key,method,reason}
  let target = null, error = ''
  if (!method) error=T('请选择估值方法。','Select a valuation method.')
  else if (method==='cost') {
    target=asCents(row.cny)
    if (!reason) error=T('按成本持有须说明原因。','Explain why this holding is carried at cost.')
  } else {
    input.value=choice.value.trim()
    const value=decimal(input.value,2)
    if (value===null) error=T('总市值须非负，整数最多 12 位，小数最多 2 位。','Use a non-negative total with up to 12 integer digits and 2 decimals.')
    if (method==='usd') {
      input.rate=choice.rate.trim()
      const rate=decimal(input.rate,8)
      if (!rate) error ||= T('汇率须为正数，整数最多 5 位，小数最多 8 位。','Use a positive rate with up to 5 integer digits and 8 decimals.')
      else if (value!==null) target=(value*rate+50000000n)/100000000n
    } else target=value
    if (value===0n && !reason) error ||= T('零市值须说明原因。','Explain the zero valuation.')
  }
  if (target!==null && target>maxCents) error=T('目标估值超限。','Target value exceeds the limit.')
  if (reason.length>160) error=T('行依据限 160 字。','Limit each reason to 160 characters.')
  const carrying=asCents(row.carrying)
  const delta=target===null || carrying===null ? null : target-carrying
  if (['usd','cny','carrying','adjustment'].some(k=>asCents(row[k])===null)) {
    error=T('余额缺失，请重新读取。','Balances are missing. Reload.')
  }
  return {input,target,delta,error}
}

function validPreview(p,state,payload,calcs) {
  if (!present(p?.signature) || p.day!==payload.day || !Number.isSafeInteger(p.amount) ||
      !Array.isArray(p.lines) || typeof p.noEntry!=='boolean') return false
  const s=p.security
  if (!s || String(s.book)!==String(payload.book) || s.day!==payload.day || s.signature!==payload.signature ||
      s.number!==payload.number || s.source!==payload.source || s.revision!==state.revision ||
      !Array.isArray(s.rows) || s.rows.length!==calcs.length) return false
  const evidence=new Map(s.rows.map(r=>[r.key,r]))
  if (!calcs.every(({input,target,delta},i)=>{
    const r=evidence.get(input.key)
    return r && r.method===input.method && asCents(r.target)===target && asCents(r.delta)===delta &&
      (r.reason||'')===input.reason && (r.rate||'')===(input.rate||'') &&
      (typeof r.value==='number' ? !!input.value && asCents(r.value)===decimal(input.value,2) : (r.value||'')===(input.value||'')) &&
      ['usd','cny','adjustment','carrying','asset','code','account','currency','quantity','name'].every(k=>r[k]===state.rows[i][k])
  })) return false
  const flat=calcs.every(c=>c.delta===0n)
  if (p.noEntry!==flat || flat!==(p.lines.length===0)) return false
  if (flat) return p.amount===0
  // A balanced journal can still assign an adjustment to the wrong security.
  const remaining=new Map()
  calcs.forEach(({delta},i)=>{
    const asset=state.rows[i].asset
    const sides=remaining.get(asset) || {D:0n,C:0n}
    const change=delta<0n ? -delta : delta
    sides.D+=change
    sides.C+=change
    remaining.set(asset,sides)
  })
  let debit=0n
  for (const l of p.lines) {
    const n=asCents(l.amount_cents)
    if (!n || n<0n || !['D','C'].includes(l.dr_cr) || !present(l.account)) return false
    const sides=remaining.get(l.asset)
    if (!sides || sides[l.dr_cr]<n) return false
    sides[l.dr_cr]-=n
    if (l.dr_cr==='D') debit+=n
  }
  return debit===asCents(p.amount) && [...remaining.values()].every(s=>s.D===0n && s.C===0n)
}

const grossAdjustment=calcs=>calcs.reduce((total,{delta})=>total+(delta<0n?-delta:delta),0n)

export default function SecurityMarks({u,request,month,book,books,demo,say,ui,after}) {
  useLanguage()
  if (u?.admin || !['prepare','review','read'].includes(u?.role) ||
      (u.scope && !['all','ledger'].includes(u.scope))) return null
  const selected=books?.find(b=>present(book) && String(b.id)===String(book))
  const identity=JSON.stringify([u.id,u.fund,u.duty,u.role,u.scope,month,book,!!selected])
  return <Panel key={identity} {...{u,request,month,book,selected,demo,say,ui,after}}/>
}

function Panel({u,request,month,book,selected,demo,say,ui,after}) {
  const {B,Note}=ui
  const [open,toggle]=useState(null)
  const [day,setDay]=useState(()=>monthEnd(month))
  const [version,reload]=useState(0)
  const [busy,setBusy]=useState(false)
  const valid=/^\d{4}-\d{2}-\d{2}$/.test(day) && day.slice(-2)!=='00' && day<=monthEnd(day.slice(0,7))
  return <section className="fh-marks">
    <button type="button" className="marks-title" aria-expanded={!!open} onClick={()=>toggle(!open)}>
      <span>{T('证券估值','Securities valuation')}</span>
      {selected && <small>{sample(selected.name,demo)}</small>}
    </button>
    {open!==null && <div hidden={!open}>
      {!selected ? <Note>{T('请先在会计页选择核算主体。','Select an entity on the accounting page first.')}</Note> : <>
        <div className="marks-tools">
          <label>{T('估值日','Valuation date')}
            <input type="date" required value={day} disabled={busy} onChange={e=>setDay(e.target.value)}/>
          </label>
          <B disabled={!valid || busy} onClick={()=>reload(n=>n+1)}>{T('重新读取','Reload')}</B>
          {u.role==='prepare' && <small>{T('切换主体、月份、估值日或重新读取会清空本次输入。',
            'Changing entity, month or date, or reloading clears your entries.')}</small>}
        </div>
        {valid ? <Sheet key={day+'-'+version} {...{u,request,book,day,demo,say,ui,after,busy,setBusy}}/> :
          <Note bad>{T('请选择有效估值日。','Select a valid valuation date.')}</Note>}
      </>}
    </div>}
  </section>
}

function Sheet({u,request,book,day,demo,say,ui,after,busy,setBusy}) {
  const {B,Note,Table}=ui
  const [state,setState]=useState(null)
  const [error,setError]=useState('')
  const [sent,setSent]=useState('')
  const [refreshFailed,setRefreshFailed]=useState(false)
  const client=useRef(request), live=useRef(false), locked=useRef(false)
  client.current=request
  async function read() {
    const next=await client.current('mark_state',{book,day})
    const historyOnly=u.role==='read' && next?.book==null && next?.day==null && Array.isArray(next?.history)
    if (!historyOnly && (String(next?.book)!==String(book) || next.day!==day)) {
      throw Error('Entity or date mismatch. Reload. / 主体或日期不一致，请重新读取。')
    }
    return next
  }
  useEffect(()=>{
    let active=true
    live.current=true
    read().then(next=>{if(active)setState(next)}).catch(e=>{if(active)setError(e.message)})
    return ()=>{active=false;live.current=false}
  },[book,day])
  async function run(task,fail=setError) {
    if (locked.current) return
    locked.current=true
    setBusy(true)
    setError('')
    try {await task()}
    catch (e) {if(live.current)fail(e.message)}
    finally {
      locked.current=false
      if (live.current) setBusy(false)
    }
  }
  async function download(data) {
    await request('mark_excel',data)
    if (live.current) say(T('已下载估值底稿','Valuation working paper downloaded'))
  }
  async function complete(kind) {
    if (!live.current) return
    const decision=kind==='approved' || kind==='returned'
    setSent(kind)
    say(confirmation(kind))
    if (decision) {
      try {
        const next=await read()
        if (live.current) {setState(next);setSent('')}
      } catch {if(live.current)setRefreshFailed(true)}
    }
    try {await after?.()}
    catch {if(live.current)setRefreshFailed(true)}
  }
  function confirmation(kind) {
    return {
      journal:T('估值凭证已送审，请在总账复核并过账。','Valuation submitted. Review and post in the general ledger.'),
      flat:T('免制证核对已送审，请由另一人在本面板复核。','Submitted without a journal. A different reviewer must check this panel.'),
      approved:T('免制证核对已核准。','No-entry review approved.'),
      returned:T('免制证核对已退回。','No-entry review returned.')
    }[kind]
  }
  if (!state) return error ? <Note bad>{explain(error)}</Note> :
    <p role="status">{T('正在读取估值余额…','Loading valuation balances…')}</p>
  const {rows,history,issues=[],certificates}=state
  const reader=u.role==='read'
  const common={ui,demo,request,run,complete,live,busy}
  const refreshNote=refreshFailed && <Note bad>{T('操作已完成，刷新失败，请重新读取。','Action completed. Refresh failed. Reload.')}</Note>
  if (sent) return <><Note>{confirmation(sent)}</Note>{refreshNote}</>
  return <>
    {refreshNote}
    {!reader && <>
      <div className="marks-bar">
        <b>{sample(state.entity,demo) || missing()}</b>
        {state.revision!=null && <span>R{state.revision}</span>}
        <span>{T('持仓','Holdings')} {Array.isArray(rows)?rows.length:notLoaded()}</span>
        <B onClick={()=>run(()=>download({book,day,signature:state.signature}))}
          disabled={busy || !present(state.signature)}>{T('下载余额底稿','Download balances')}</B>
      </div>
      {error && <Note bad>{explain(error)}</Note>}
      <p className="marks-notice">{navNote()}</p>
      {certificates?.map(c=><Certificate key={JSON.stringify([c.id,c.status,c.signature])} record={c} {...{u,book,day,...common}}/>)}
      {!!issues.length && <Note bad>{issues.map((s,i)=><div key={i}>{issueText(s)}</div>)}</Note>}
      {!present(state.signature) && <Note bad>{T('缺失余额签名，请重新读取。','Missing balance signature. Reload.')}</Note>}
      {!Array.isArray(rows) ? <Note bad>{T('持仓未取数，请重新读取。','Holdings not loaded. Reload.')}</Note> :
        !rows.length ? <Note>{T('估值日没有符合条件的已过账证券持仓。','No eligible posted securities on this date.')}</Note> :
        u.role==='review' ? <Positions {...{rows,demo}}/> :
          <Editor {...{book,day,state,download,...common}}/>}
    </>}
    <History {...{history,Table}}/>
  </>
}

function History({history,Table}) {
  const labels={
    pending:T('待复核','In review'),approved:T('待过账','Approved'),returned:T('已退回','Returned'),
    posted:T('已过账','Posted'),reversed:T('已冲销','Reversed'),void:T('已撤销','Voided')
  }
  return <div className="marks-history">
    <h3>{T('主体估值凭证历史','Entity valuation journals')}</h3>
    {!Array.isArray(history) ? <small>{notLoaded()}</small> :
      !history.length ? <small>{T('暂无估值凭证。','No valuation journals.')}</small> :
      <Table head={[T('编号','Number'),T('估值日','Date'),T('金额 · CNY','Amount · CNY'),T('状态','Status')]}>
        {history.map((h,i)=>{
          const status=h.reversed || h.status==='reversed' ? 'reversed' : h.posted ? 'posted' : h.status
          return <tr key={i}><td>{h.number}</td><td>{h.day}</td><td>{money(h.amount)}</td>
            <td>{labels[status] || status}</td></tr>
        })}
      </Table>}
  </div>
}

function Certificate({u,book,day,record:r,ui,request,run,complete,busy,demo}) {
  const {B,Note,Table}=ui
  const [intent,choose]=useState(null)
  const [note,edit]=useState('')
  const [error,show]=useState('')
  const status={pending:T('待复核','In review'),approved:T('已核准','Approved'),returned:T('已退回','Returned')}
  const pending=r.status==='pending' && u.role==='review'
  const self=String(u.id)===String(r.maker)
  const review=pending && !self && present(u.id) && present(r.maker) && present(r.id) && present(r.signature)
  const current=r.current && r.day===day && r.security?.day===day && String(r.security?.book)===String(book) &&
    r.security.rows?.length>0 && r.security.rows.every(row=>row.delta===0)
  function decide() {
    if (!review || intent===null || (intent?!current:!note.trim())) return
    show('')
    run(async()=>{
      await request('mark_decide',{id:r.id,signature:r.signature,accept:intent,note:intent?'':note.trim()})
      await complete(intent?'approved':'returned')
    },show)
  }
  return <details className="marks-certificate" open={review || undefined}>
    <summary>{T('免制证核对','No-entry review')} · {r.number} · {status[r.status]}
      {!r.current && T(' · 余额已更新',' · Balances changed')}</summary>
    <p>{r.day} · {T('经办','Preparer')} {sample(r.author,demo) || missing()}
      {r.checker && <> · {T('复核','Reviewer')} {sample(r.checker,demo)}</>}</p>
    {r.note && <Note>{r.note}</Note>}
    <MarkEvidence v={{security:r.security}} {...{demo,Table}}/>
    {pending && self && <Note>{T('原经办人不能自审，请交由另一名复核人。','The preparer cannot review their own record.')}</Note>}
    {pending && !self && (!review || !current) && <Note bad>{T('记录已过期或核对信息缺失，无法核准。','Stale or incomplete evidence. Approval is unavailable.')}</Note>}
    {review && <fieldset disabled={busy}>
      {intent===null ? <div className="marks-actions">
        <B onClick={()=>choose(false)}>{T('退回','Return')}</B>
        <B kind="ink" disabled={!current} onClick={()=>choose(true)}>{T('核准免制证','Approve no entry')}</B>
      </div> : <>
        {intent ? <Note>{T('确认已核对每只证券的余额和估值依据，全部无差额。本次不生成凭证。',
          'Confirm you checked every balance and valuation source. All differences are zero. No journal will be created.')}</Note> :
          <label>{T('退回原因','Reason for return')}<input required maxLength={200} value={note} onChange={e=>edit(e.target.value)}/></label>}
        <div className="marks-actions">
          <B onClick={()=>{choose(null);show('')}}>{T('取消','Cancel')}</B>
          <B kind="ink" disabled={intent?!current:!note.trim()} onClick={decide}>
            {intent?T('确认核准','Confirm approval'):T('确认退回','Confirm return')}</B>
        </div>
      </>}
      {error && <Note bad>{explain(error)}</Note>}
    </fieldset>}
  </details>
}

const metrics=()=>[
  ['usd',T('美元成本','USD cost')],['cny',T('人民币成本','CNY cost')],
  ['adjustment',T('已有调整','Prior adjustment')],['carrying',T('当前估值','Carrying value')],
  ['target',T('目标估值','Target value')],['delta',T('本次调整','Adjustment')]
]
function Amounts({row,estimate,total}) {
  return <dl className="marks-metrics">
    {metrics().slice(0,estimate?6:4).map(([key,label])=>{
      const projected=key==='target'||key==='delta'
      const n=(projected?estimate:row)[key]
      return <div key={key} className={projected?'marks-projected':''}>
        <dt>{label}</dt>
        <dd className={key==='delta' && n!=null && n!==0 && n!==0n ? (n<0?'marks-loss':'marks-gain') : undefined}>
          {projected && n==null && !total ? '—' : money(n)}
        </dd>
      </div>
    })}
  </dl>
}
function Totals({rows,calcs,evidence=false}) {
  const actual=Object.fromEntries(metrics().slice(0,4).map(([key])=>[key,sum(rows,key)]))
  const estimate=calcs && {target:sum(calcs,'target'),delta:sum(calcs,'delta')}
  return <div className="marks-totals">
    <div className="marks-caption">
      <b>{T('合计','Total')} · {rows.length}</b>
      <small>{T('除美元成本外，金额均为人民币元。','All amounts in CNY except USD cost.')}</small>
    </div>
    <Amounts row={actual} {...{estimate}} total={evidence}/>
  </div>
}
function Identity({row:r,demo}) {
  return <div className="marks-id">
    <b>{sample(r.name,demo) || r.asset}</b>
    <span>{r.asset} · {r.currency || missing()} · {T('数量','Quantity')} {r.quantity??missing()}</span>
    <small>{r.code || missing()} · {r.account?account(r.account,demo):missing()} · {r.key}</small>
  </div>
}
// Only page the view. All totals, validation, downloads and submissions use the full set.
function usePage(items,label='',size=25) {
  const [choice,setPage]=useState(0)
  const pages=Math.ceil(items.length/size)
  const page=Math.max(0,Math.min(choice,pages-1))
  const start=page*size,end=Math.min(start+size,items.length)
  const suffix=label?' · '+label:''
  const nav=pages>1 && <div className="marks-pages">
    <span>{start+1}–{end} / {items.length}</span>
    <button type="button" aria-label={T('上页','Previous')+suffix} disabled={!page}
      onClick={()=>setPage(page-1)}>{T('上页','Previous')}</button>
    <select aria-label={T('页码','Page')+suffix} value={page} onChange={e=>setPage(Number(e.target.value))}>
      {Array.from({length:pages},(_,i)=><option key={i} value={i}>{i+1} / {pages}</option>)}
    </select>
    <button type="button" aria-label={T('下页','Next')+suffix} disabled={end===items.length}
      onClick={()=>setPage(page+1)}>{T('下页','Next')}</button>
  </div>
  return {nav,start,visible:items.slice(start,end)}
}

function Positions({rows,demo,choices,calcs,edit}) {
  const {nav,start,visible}=usePage(rows)
  return <>
    {nav}
    {visible.map((r,j)=>{
      const i=start+j, choice=choices?.[i], estimate=calcs?.[i]
      return <div key={r.key} className="marks-position">
        <Identity row={r} demo={demo}/>
        <Amounts row={r} estimate={estimate}/>
        {choice && <Inputs row={r} choice={choice} estimate={estimate} change={patch=>edit(i,patch)}/>}
      </div>
    })}
    <Totals {...{rows,calcs}}/>
  </>
}
function Inputs({row,choice,estimate,change}) {
  const {method,value,rate,reason}=choice
  const usd=method==='usd'
  const price=usd || method==='cny'
  const reasonRequired=method==='cost' || (price && decimal(value,2)===0n)
  const label=(zh,en)=>T(zh,en)+' '+row.key
  const valueLabel=(usd?'USD':'CNY')+T(' 总市值',' market value')
  return <div className="marks-inputs">
    <label>{T('估值方法','Valuation method')}
      <select required aria-label={label('估值方法','Valuation method')} value={method}
        onChange={e=>change({method:e.target.value,value:'',rate:'',reason:''})}>
        <option value="">{T('请选择','Choose')}</option>
        {['usd','cny','cost'].map(m=><option key={m} value={m}>{methodName(m)}</option>)}
      </select>
    </label>
    {price && <label>{valueLabel}
      <input inputMode="decimal" required aria-label={valueLabel+' '+row.key} value={value} placeholder="0.00"
        aria-invalid={!!value && decimal(value,2)===null} onChange={e=>change({value:e.target.value})}/>
    </label>}
    {usd && <label>{T('每美元兑人民币','CNY per USD')}
      <input inputMode="decimal" required aria-label={label('每美元兑人民币','CNY per USD')} value={rate}
        aria-invalid={!!rate && !decimal(rate,8)} onChange={e=>change({rate:e.target.value})}/>
    </label>}
    {method && <label className="marks-reason">{T('行依据','Reason')}{reasonRequired?T('（必填）',' (required)'):T('（选填）',' (optional)')}
      <input required={reasonRequired} aria-label={label('行依据','Reason')} maxLength={160}
        value={reason} onChange={e=>change({reason:e.target.value})}/>
    </label>}
    {method && estimate.error && <small className="marks-error">{estimate.error}</small>}
  </div>
}

const headers=['key','method','value','rate','reason']
function parseQuotes(text,rows) {
  const index=new Map(rows.map(row=>[row.key,row])), parsed=new Map()
  const rates=new Set()
  const lines=text.replace(/^\uFEFF/,'').split(/\r\n?|\n/)
  for (const [i,line] of lines.entries()) {
    if (!line.trim()) continue
    const cells=line.split('\t').map(s=>s.trim())
    if (i===0 && cells.join('\t').toLowerCase()===headers.join('\t')) continue
    const [key,method,value,rate,reason='']=cells
    const at=T('第 '+(i+1)+' 行','Line '+(i+1))+' · '
    if (cells.length<4 || cells.length>5 || !index.has(key) || parsed.has(key)) {
      return {error:at+T('请核对列数和唯一持仓标识。','Check columns and unique holding keys.')}
    }
    if (!['usd','cny','cost'].includes(method) || (method!=='usd' && rate) || (method==='cost' && value)) {
      return {error:at+T('方法、市值或汇率列不符。','Check the method, value and rate columns.')}
    }
    const choice={method,value,rate,reason}
    const {error}=calculate(index.get(key),choice)
    if (error) return {error:at+error}
    if (method==='usd') rates.add(decimal(rate,8))
    if (rates.size>1) return {error:at+T('同批美元估值汇率须一致。','Use the same USD rate for all rows.')}
    parsed.set(key,choice)
  }
  const missingRow=rows.find(r=>!parsed.has(r.key))
  if (missingRow) return {error:T('缺少持仓','Missing holding')+' · '+missingRow.key}
  return {values:rows.map(r=>parsed.get(r.key))}
}

function Paste({rows,choices,text,update,apply,B,Note}) {
  const [failed,setFailed]=useState(false)
  function change(next) {setFailed(false);update(next)}
  // Insert multiline clipboard text once, instead of asking the browser to edit each line.
  function paste(e) {
    const value=e.clipboardData.getData('text/plain')
    if (!/[\r\n\t]/.test(value)) return
    const {selectionStart,selectionEnd}=e.currentTarget
    e.preventDefault()
    change(text.slice(0,selectionStart)+value.replace(/\r\n?/g,'\n')+text.slice(selectionEnd))
  }
  function template() {
    const lines=rows.map((r,i)=>[r.key,...headers.slice(1).map(k=>choices[i][k])])
    change([headers,...lines].map(cols=>cols.join('\t')).join('\n'))
  }
  function accept() {
    const next=parseQuotes(text,rows)
    if (next.error) setFailed(true)
    else {change('');apply(next.values)}
  }
  return <details className="marks-paste">
    <summary>{T('粘贴估值 TSV','Paste valuations (TSV)')}</summary>
    <small>{T('载入全表模板，按 key 对应每只证券。方法填 usd、cny 或 cost。仅 usd 填汇率，cost 留空市值。应用后替换全部行。',
      'Match all holdings by key. Use usd, cny or cost. Only usd takes a rate. Leave the value blank for cost. Applying replaces every row.')}</small>
    <label>{headers.join('　')}
      <textarea rows={4} wrap="off" spellCheck={false} aria-label={T('估值 TSV','Valuation TSV')}
        value={text} onPaste={paste} onChange={e=>change(e.target.value)}/>
    </label>
    <div className="marks-actions">
      <B disabled={!!text} onClick={template}>{T('载入模板','Load template')}</B>
      <B disabled={!text.trim()} onClick={accept}>{T('应用整表','Apply all rows')}</B>
      {!!text && <B onClick={()=>change('')}>{T('取消粘贴','Cancel paste')}</B>}
    </div>
    {failed && <Note bad>{parseQuotes(text,rows).error}</Note>}
  </details>
}

function Editor({book,day,state,demo,request,run,complete,download,ui,live,busy}) {
  const {B,Note,Table}=ui
  const {rows,signature}=state
  const [paste,setPaste]=useState('')
  const [number,setNumber]=useState('')
  const [source,setSource]=useState('')
  const [choices,setChoices]=useState(()=>rows.map(()=>({method:'',value:'',rate:'',reason:''})))
  const [preview,setPreview]=useState(null)
  const [error,setError]=useState('')
  function reset() {setPreview(null);setError('')}
  function edit(i,patch) {
    reset()
    setChoices(old=>old.map((c,j)=>i===j?{...c,...patch}:c))
  }
  const calcs=rows.map((row,i)=>calculate(row,choices[i]))
  const rates=new Set(calcs.filter(c=>c.input.method==='usd').map(c=>decimal(c.input.rate,8)))
  const first=calcs.findIndex(c=>c.error)
  const issue=paste ? T('请先应用整表或取消粘贴。','Apply the table or cancel the paste.') :
    state.issues?.length || !present(signature) ? T('请先处理上方问题。','Resolve the issues above.') :
    !number.trim() || number.length>40 || !source.trim() || source.length>160 ?
      T('请填写编号和总依据。','Enter a number and source.') :
      first>=0 ? '#'+(first+1)+' · '+rows[first].asset+' · '+calcs[first].error :
      rates.size>1 ? T('同批美元估值汇率须一致。','Use the same CNY per USD rate for all holdings.') :
      grossAdjustment(calcs)>maxCents ? T('借贷总额超限。','The journal exceeds the amount limit.') : ''
  const active=state.certificates?.filter(c=>c.current && c.status!=='returned') || []
  const duplicate=active.some(c=>c.status==='pending') ? T('存在待复核的免制证记录，请先完成复核。','A no-entry review is pending. Complete it first.') :
    preview?.noEntry && active.length ? T('本日已有生效的免制证核对。','A no-entry review is already effective for this date.') : ''
  const payload={book,day,signature,number:number.trim(),source:source.trim(),rows:calcs.map(c=>c.input)}
  const signed=()=>({...payload,previewSignature:preview.signature})
  function send(submit) {
    if (issue || busy || (submit && (!preview || duplicate))) return
    setError('')
    run(async()=>{
      if (!submit) {
        const p=await request('mark_preview',payload)
        if (!live.current) return
        if (!validPreview(p,state,payload,calcs)) {
          setError('Preview incomplete or inconsistent. Reload. / 试算结果不完整或不一致，请重新读取。')
          return
        }
        setPreview(p)
        return
      }
      const result=await request('mark_submit',signed())
      if (!live.current) return
      if (!present(result?.id) || !!result.noEntry!==preview.noEntry) {
        reset()
        setError('Submission unconfirmed. Reload to check the record. / 送审结果未确认，请重新读取核对记录。')
        return
      }
      await complete(preview.noEntry?'flat':'journal')
    },message=>{setPreview(null);setError(message)})
  }
  return <fieldset disabled={busy} aria-busy={busy}>
    <div className="marks-source">
      <label>{T('编号','Number')}<input required maxLength={40} value={number}
        onChange={e=>{reset();setNumber(e.target.value)}}/></label>
      <label>{T('总依据','Source')}<input required maxLength={160} value={source}
        onChange={e=>{reset();setSource(e.target.value)}}/></label>
    </div>
    <small>{T('逐只填写总市值，勿填单价。同批美元汇率须一致。按成本持有或市值为零须说明原因。本次调整 = 目标估值 − 当前估值。',
      'Enter total market values. Use one USD rate. Explain zero values and holdings at cost. Adjustment = target less carrying value.')}</small>
    <Paste {...{rows,choices,B,Note}} text={paste} update={text=>{reset();setPaste(text)}} apply={setChoices}/>
    <Positions {...{rows,demo,choices,calcs,edit}}/>
    {preview && <Preview {...{preview,Table,demo}}/>}
    {error && <Note bad>{explain(error)}</Note>}
    <div className="marks-actions">
      {preview ? <>
        <B key="submit" kind="ink" onClick={()=>send(true)} disabled={!!issue || !!duplicate || busy}>{T('确认送审','Submit for review')}</B>
        <B onClick={()=>{setError('');run(()=>download(signed()),setError)}}>{T('下载试算底稿','Download preview')}</B>
      </> : <B key="preview" kind="ink" disabled={!!issue || busy} onClick={()=>send(false)}>{T('试算','Preview')}</B>}
      <small role="status">{busy ? T('处理中…','Processing…') : issue ||
        (preview && (duplicate || T('修改输入后须重新试算。','Changes require a new preview.')))}</small>
    </div>
  </fieldset>
}

function Preview({preview:p,Table,demo}) {
  const [expanded,toggle]=useState(false)
  const page=usePage(p.lines,T('试算分录','Journal preview'),50)
  return <div className="marks-preview">
    <h3>{p.noEntry ? T('逐只无差额 · 免制证核对','All differences are zero · No-entry review') :
      T('试算分录','Journal preview')} · {p.day}</h3>
    {p.memo && <p>{markMemo(p.memo)}</p>}
    {p.noEntry ? <p>{T('送审后由另一名复核人在本面板核对，不生成凭证。',
      'Another reviewer checks this panel after submission. No journal will be created.')}</p> : <>
      <div className="marks-caption">
        <b>{T('借贷各计','Total per side')} · CNY {money(sum(p.lines.filter(l=>l.dr_cr==='D'),'amount_cents'))}</b>
        {sum(p.security.rows,'delta')===0n && <span>{T('净调整为零，逐只仍有差额，须制证。',
          'Net adjustment is zero. Individual differences still require a journal.')}</span>}
      </div>
      {page.nav}
      <Table key={page.start} head={[T('基金科目','Account'),T('证券','Security'),T('借方','Debit'),T('贷方','Credit')]}>
        {page.visible.map((l,i)=><tr key={i}>
          <td>{account(l.account,demo)}</td><td>{l.asset ?? missing()}</td>
          <td>{l.dr_cr==='D'?money(l.amount_cents):'—'}</td><td>{l.dr_cr==='C'?money(l.amount_cents):'—'}</td>
        </tr>)}
      </Table>
      <small>{T('送审后在总账复核并过账。','Review and post the journal in the general ledger after submission.')}</small>
    </>}
    <details onToggle={e=>toggle(e.currentTarget.open)}>
      <summary>{T('查看试算依据','View valuation evidence')}</summary>
      {expanded && <MarkEvidence v={{security:p.security}} {...{Table,demo}}/>}
    </details>
  </div>
}

function EvidenceInputs({row:r}) {
  const usd=r.method==='usd'
  return <div className="marks-evidence-input">
    <b>{methodName(r.method)}</b>
    {r.method!=='cost' && <span>{usd?'USD':'CNY'} {typeof r.value==='string' ? r.value || missing() : money(r.value)}</span>}
    {usd && <span>{T('每美元兑人民币','CNY per USD')} {r.rate ?? missing()}</span>}
    {r.reason && <span>{T('行依据','Reason')} · {r.reason}</span>}
  </div>
}

export function MarkEvidence({v,demo=false,Table}) {
  useLanguage()
  const s=v?.security || v?.reverse_security
  const page=usePage(s?.rows || [],T('估值依据','Valuation evidence'))
  if (!s) return null
  const reversed=!v.security && !!v.reverse_security
  return <section className="je-evidence fh-mark-evidence">
    <b>{reversed ? T('冲销 · 原证券估值依据','Reversal · Original valuation evidence') :
      T('证券估值依据','Securities valuation evidence')}</b>
    <div>{sample(s.entity,demo) || missing()} · {s.book} · {s.number} · {s.day}</div>
    <div>{T('总依据','Source')} · {s.source || missing()}</div>
    {s.rows?.length ? <>
      {page.nav}
      <Table key={page.start} head={[T('证券与科目','Security and account'),T('估值输入','Inputs'),T('余额与调整','Balances and adjustment')]}>
        {page.visible.map(r=><tr key={r.key}>
          <td><Identity row={r} demo={demo}/></td>
          <td><EvidenceInputs row={r}/></td>
          <td><Amounts row={r} estimate={r} total/></td>
        </tr>)}
      </Table>
      <Totals rows={s.rows} calcs={s.rows} evidence/>
    </> : <small>{notLoaded()}</small>}
    <small className="je-hash">R{s.revision ?? '—'} · {T('签名','Signature')} {s.signature || missing()}</small>
    <small>{navNote()}</small>
  </section>
}
