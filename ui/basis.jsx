import React, {useEffect, useRef, useState} from 'react'
import {account, english, explain, sample, useLanguage} from './i18n.jsx'
import './basis.css'
import FxConclusion from './fx_conclusion.jsx'

const T = (zh,en) => english() ? en : zh
const title = kind => kind==='opening' ? T('期初建账','Opening balances') : T('期末外币重估','Period-end FX revaluation')
const historyState = item => item.status==='reversed' ? 'reversed' : item.posted ? 'posted' : item.status
const status = item => ({
  reversed:T('已冲销','Reversed'), posted:T('已过账','Posted'),
  pending:T('待复核','In review'), approved:T('待过账','Approved'), returned:T('已退回','Returned'), void:T('已撤销','Voided')
})[historyState(item)] || item.status
const issueText = issue => typeof issue==='string' ? explain(issue) : T(issue.zh,issue.en) || issue.zh || issue.en
const validCents = n => typeof n==='bigint' || Number.isSafeInteger(n)
function amount(n,group=true) {
  if (!validCents(n)) return '—'
  const digits = (n<0 ? -n : n).toString().padStart(3,'0')
  const whole = digits.slice(0,-2)
  return (n<0?'-':'')+(group ? whole.replace(/\B(?=(\d{3})+(?!\d))/g,',') : whole)+'.'+digits.slice(-2)
}
function monthEnd(month,previous=false) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return ''
  const [year,m] = month.split('-').map(Number)
  return new Date(Date.UTC(year,m-(previous?1:0),0)).toISOString().slice(0,10)
}

export default function Basis({u,request,month,demo,say,ui,book,books,after}) {
  useLanguage()
  if (u?.admin || !['prepare','review','read'].includes(u?.role) ||
      (u.scope && !['all','ledger'].includes(u.scope))) return null
  const selected = books?.find(b=>String(b.id)===String(book) && book!=null && book!=='')
  const identity = JSON.stringify([u.id,u.fund,u.duty,u.role,u.scope,month,book,!!selected])
  return <Panel key={identity} {...{u,request,month,demo,say,ui,book,selected,after}}/>
}

function Panel({u,request,month,demo,say,ui,book,selected,after}) {
  const [open,setOpen] = useState(null)
  const [kind,setKind] = useState('opening')
  const [eventMode,setEventMode]=useState(false)
  const eventDate=eventMode&&kind==='fx'
  const [days,setDays] = useState(()=>({opening:monthEnd(month,true),fx:monthEnd(month)}))
  const [version,reload] = useState(0)
  const [submitting,setSubmitting] = useState(false)
  const day = days[kind]
  const opening = kind==='opening'
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(day) && (opening || eventDate || monthEnd(day.slice(0,7))===day)
  const following = valid && opening ? new Date(Date.parse(day+'T00:00:00Z')+86400000).toISOString().slice(0,10) : ''
  const {B,Note} = ui
  return <section className="fh-basis">
    <button type="button" className="basis-title" aria-expanded={!!open} onClick={()=>setOpen(!open)}>
      <span>{T('期初建账与期末外币重估','Opening balances and period-end FX')}</span>
      {selected && <small>{sample(selected.name,demo)}</small>}
    </button>
    {open!==null && <div hidden={!open}>
      {!selected ? <Note>{T('请先在会计页选择核算主体。','Select an entity on the accounting page first.')}</Note> : <>
        <div className="basis-toolbar">
          <div className="tabs" role="group" aria-label={T('业务类型','Transaction type')}>
            {['opening','fx'].map(k=><button type="button" key={k} aria-pressed={k===kind}
              disabled={submitting} onClick={()=>setKind(k)}>{title(k)}</button>)}
          </div>
          <label>{opening ? T('期初承接截止日','Opening cutoff') : T('重估日','Revaluation date')}
            <input type="date" value={day} disabled={submitting} required
              onChange={e=>setDays({...days,[kind]:e.target.value})}/>
          </label>
          <B disabled={!valid || submitting} onClick={()=>reload(v=>v+1)}>{T('重新读取','Reload')}</B>
        </div>
        {!opening && <label className="tick"><input type="checkbox" checked={eventDate} disabled={submitting} onChange={e=>setEventMode(e.target.checked)}/>{T('按业务日重估，用于 Carry 计提或分配','Event-date FX for a Carry accrual or distribution')}</label>}
        {valid && <small>{opening ? T('承接截止日的已核准 USD 余额，作为 '+following+' 的期初。','Use verified cutoff USD balances to open on '+following+'.')
          : eventDate ? T('使用业务日的已核准汇率。月中核对后，月末仍需核对。','Use approved rates at the event date. Month-end review is still required.') : T('按月末逐币种重估已过账的货币性项目。','Revalue posted monetary items by currency at month-end.')}
          {u.role==='prepare' && T(' 切换业务、日期或重新读取会重置输入。',' Switching workflows, changing dates or reloading resets your entries.')}</small>}
        {!valid ? <Note bad>{opening ? T('请选择截止日。','Choose a cutoff date.') : T('重估日必须为月末。','Select the last day of the month.')}</Note> :
          <Sheet eventDate={eventDate} key={JSON.stringify([kind,day,eventDate,version])} {...{u,request,demo,say,ui,book,day,kind,after,setSubmitting}}/>}
      </>}
    </div>}
  </section>
}

function Sheet({u,request,demo,say,ui,book,day,kind,after,setSubmitting,eventDate}) {
  const [state,setState] = useState(null)
  const [error,setError] = useState('')
  const [downloading,download] = useState(false)
  const [sent,setSent] = useState(false)
  const client = useRef(request)
  client.current = request
  const live = useRef(false)
  const {B,Table,Note} = ui
  useEffect(()=>{
    let active = true
    live.current = true
    async function read() {
      try {
        const next = await client.current('basis_state',{book,day,kind,eventDate})
        if (!active) return
        if (String(next.book)!==String(book) || next.day!==day || next.kind!==kind) {
          setError('The entity, date or type changed. Reload. / 主体、日期或类型不一致，请重新读取。')
          return
        }
        setState(next)
      } catch (e) { if (active) setError(e.message) }
    }
    read()
    return ()=>{active=false; live.current=false}
  },[book,day,kind,eventDate])
  async function excel() {
    download(true)
    setError('')
    try {
      await request('basis_excel',{book,day,kind,eventDate,signature:state.signature})
      if (live.current) say(T('已下载工作底稿','Working paper downloaded'))
    } catch (e) { if (live.current) setError(e.message) }
    finally { if (live.current) download(false) }
  }
  if (!state) return error ? <Note bad>{explain(error)}</Note> : <p role="status">{T('正在读取…','Loading…')}</p>
  const {rows=[],holdings=[],history=[],issues=[]} = state
  const reader = u.role==='read'
  return <>
    {!sent && <div className="basis-overview">
      <b>{T('汇总','Summary')}</b>
      <span>{sample(state.entity,demo)} · R{state.revision}</span>
      {!reader && !issues.length && <>
        <span>{T('余额行','Balances')} {rows.length}</span>
        {kind==='opening' && <span>{T('持仓','Holdings')} {holdings.length}</span>}
      </>}
      <span>{T('主体历史记录','Entity history')} {history.length}</span>
      {['pending','approved','posted','reversed','returned','void'].map(key=>{
        const count = history.filter(h=>historyState(h)===key).length
        return count>0 && <span key={key}>{status({status:key})} {count}</span>
      })}
      {!reader && <B disabled={!state.signature || downloading} onClick={excel}>{T('下载底稿','Download working paper')}</B>}
    </div>}
    {!sent && error && <Note bad>{explain(error)}</Note>}
    {!reader && <>
      {(state.certificates||[]).map(record=><FxConclusion key={record.id} {...{record,u,request,demo,say,ui,after,amount}}
        refresh={async()=>{const next=await request('basis_state',{book,day,kind,eventDate});if(live.current)setState(next)}}/>)}
      {!!issues.length && <Note bad>{issues.map((s,i)=><div key={i}>{issueText(s)}</div>)}</Note>}
      {!rows.length ? !issues.length && <Note>{kind==='opening' ? T('截止日没有非零试算余额，请核对主体与截止日。','No non-zero trial balances. Check the entity and cutoff.')
        : T('当日没有待重估的外币项目。','No foreign currency items on this date.')}</Note> :
        u.role==='review' ? <ReadOnly {...{state,kind,demo,Table}}/> :
        <Editor {...{state,request,book,day,kind,ui,demo,say,after,setSubmitting,live,sent,setSent}}/>}
      {!sent && !!history.length && <div className="basis-history">
        <b>{T('历史记录','History')}</b>
        <Table head={[T('编号','Number'),T('日期','Date'),T('业务','Type'),'CNY',T('状态','Status')]}>
          {history.map((h,i)=><tr key={i}><td>{h.number}</td><td>{h.day}</td><td>{title(h.kind)}</td>
            <td>{amount(h.amount)}</td><td>{status(h)}</td></tr>)}
        </Table>
      </div>}
    </>}
  </>
}

function ReadOnly({state,kind,demo,Table}) {
  if (kind==='fx') return <FxTable rows={state.rows} {...{demo,Table}}/>
  return <>
    <Table head={[T('原科目','JE account'),T('名称','Name'),'USD']}>
      {state.rows.map(r=><tr key={r.code}><td>{r.code}</td><td>{r.name}</td><td>{amount(r.usd)}</td></tr>)}
    </Table>
    {!!state.holdings?.length && <Table head={[T('持仓','Holding'),T('建议科目','Suggested account'),T('数量','Quantity'),T('币种','Currency'),'USD']}>
      {state.holdings.map(h=><tr key={h.asset}><td><b>{h.name}</b><small>{h.asset}</small></td>
        <td>{h.code||'—'}</td><td>{h.qty}</td><td>{h.currency}</td><td>{amount(h.usd)}</td></tr>)}
    </Table>}
  </>
}

function FxTable({rows,Table,demo,choices,edit}) {
  const page = usePage(rows,T('重估项目','FX balances'))
  return <>{page.nav}<Table key={page.offset} head={[T('基金科目','Fund account'),T('原币','Original'),'USD','CNY',T('重估范围','Classification'),...(edit?[T('排除说明','Exclusion reason')]:[])]}>
    {page.visible.map((r,index)=>{
      const i = page.offset+index
      const choice = choices?.[i]
      return <tr key={r.key}>
        <td><b>{account(r.account,demo)}</b><small>{r.code} · {r.key}</small></td>
        <td>{r.currency} {amount(r.native)}</td><td>{amount(r.usd)}</td><td>{amount(r.cny)}</td>
        <td>{r.mandatory ? T('现金 · 必须重估','Cash · Required') : !edit ? T('待确认','To classify') :
          <select aria-label={T('重估范围','Classification')+' '+r.key} value={choice.monetary}
            onChange={e=>edit(i,{monetary:e.target.value,reasons:''})}>
            <option value="">{T('请选择','Choose')}</option>
            <option value="yes">{T('货币性','Monetary')}</option>
            <option value="no">{T('非货币性','Non-monetary')}</option>
          </select>}</td>
        {edit && <td>{choice.monetary==='no' ? <input aria-label={T('排除说明','Exclusion reason')+' '+r.key}
          maxLength={160} value={choice.reasons} onChange={e=>edit(i,{reasons:e.target.value})}/> : '—'}</td>}
      </tr>
    })}
  </Table></>
}

// Parse base-ten text without converting money to binary floating point.
function cents(text) {
  const m = /^([+-]?)(\d{1,12})(?:\.(\d{1,2}))?$/.exec(text.trim())
  if (!m) return null
  return BigInt(m[2]+(m[3]||'').padEnd(2,'0')) * (m[1]==='-' ? -1n : 1n)
}
const money = text => amount(cents(text),false)
const currencyOK = code => /^[A-Z]{3}$/.test(code)
const rateOK = value => /^\d{1,5}(?:\.\d{1,8})?$/.test(value) && /[1-9]/.test(value)
function rateDigits(raw) {
  const [whole,fraction=''] = raw.split('.')
  return BigInt(whole+fraction.padEnd(8,'0'))
}
const replaceAt = (items,i,patch) => items.map((v,j)=>i===j ? {...v,...patch} : v)
const openingRow = (code,account='',usd='') => ({code,account,currency:'USD',native:usd,usd,cny:''})

function initialForm(state) {
  if (state.kind==='fx') return {
    choices:state.rows.map(r=>({key:r.key,monetary:r.mandatory?'yes':'',reasons:''})), rates:{}
  }
  const names = new Set(state.accounts.map(a=>a.name))
  const codes = new Set(state.rows.map(r=>String(r.code)))
  return {
    rows:state.rows.map(r=>openingRow(String(r.code),names.has(r.name)?r.name:'',amount(r.usd,false))),
    holdings:(state.holdings||[]).map(h=>({asset:h.asset,code:codes.has(String(h.code))?String(h.code):'',cny:''}))
  }
}

function openingCheck(state,form) {
  const groups = new Map(state.rows.map(r=>[String(r.code),{
    source:r,parts:[],currencies:new Set(),usd:0n,cny:0n,count:0,heldUSD:0n,heldCNY:0n
  }]))
  let net = 0n, debits = 0n, credits = 0n, incomplete = false, error = ''
  const accounts = new Map(state.accounts.map(a=>[a.name,a]))
  form.rows.forEach((row,i)=>{
    const g = groups.get(row.code)
    g.parts.push(i)
    const native = cents(row.native), usd = cents(row.usd), cny = cents(row.cny)
    if (!accounts.has(row.account)) error ||= row.code+T(' 请选择基金科目。',' · Select a fund account.')
    if (!currencyOK(row.currency)) error ||= row.code+T(' 请填三位币种代码。',' · Enter a three-letter currency.')
    if (g.currencies.has(row.currency) || row.account!==form.rows[g.parts[0]].account) {
      error ||= row.code+T(' 请统一基金科目映射，币种不可重复。',' · Use one mapping and distinct currencies.')
    }
    g.currencies.add(row.currency)
    if (native===null || usd===null || cny===null) {
      error ||= row.code+T(' 请填写金额，整数最多 12 位，小数最多 2 位。',' · Enter amounts with up to 12 integer digits and two decimals.')
    } else if ([native,usd,cny].some(n=>n===0n || (n>0n)!==(g.source.usd>0))) {
      error ||= row.code+T(' 金额须非零且与原科目借贷方向一致。',' · Amounts must have the same sign as the original balance.')
    } else if ((row.currency==='USD' && native!==usd) || (row.currency==='CNY' && native!==cny)) {
      error ||= row.code+T(' 请核对原币与同币种金额。',' · Match the original amount to its currency column.')
    }
    if (usd===null) g.usd=null
    else if (g.usd!==null) g.usd+=usd
    if (cny===null) {g.cny=null; incomplete=true}
    else {
      if (g.cny!==null) g.cny+=cny
      net+=cny
      if (cny>0n) debits+=cny
      else credits-=cny
    }
  })
  form.holdings.forEach((row,i)=>{
    const g = groups.get(row.code), cost = cents(row.cny), h = state.holdings[i]
    if (!g || !validCents(h.usd)) {
      error ||= h.asset+T(' 请核对成本科目和美元成本。',' · Check the cost account and USD cost.')
      return
    }
    const target = accounts.get(form.rows[g.parts[0]]?.account)
    if ((h.code && String(h.code)!==row.code) || target?.category!=='asset' || target.cash) {
      error ||= h.asset+T(' 请核对原成本科目及非现金资产映射。',' · Check the JE cost account and non-cash asset mapping.')
    }
    g.count++
    g.heldUSD+=BigInt(h.usd)
    if (cost===null || cost<=0n) {
      error ||= h.asset+T(' 持仓成本须为正数，最多两位小数。',' · Enter a positive holding cost with up to two decimals.')
      g.heldCNY=null
    } else if (g.heldCNY!==null) g.heldCNY+=cost
  })
  for (const [code,g] of groups) {
    g.diff = g.usd===null || !validCents(g.source.usd) ? null : g.usd-BigInt(g.source.usd)
    if (!g.parts.length || g.diff!==0n) error ||= code+T(' 美元拆分与原科目不符。',' · USD splits differ from the trial balance.')
    if (g.count) {
      g.diffUSD = g.usd===null ? null : g.heldUSD-g.usd
      g.diffCNY = g.cny===null || g.heldCNY===null ? null : g.heldCNY-g.cny
      if (g.diffUSD!==0n || g.diffCNY!==0n) error ||= code+T(' 持仓成本与原科目不符。',' · Holding costs differ from the account.')
    }
  }
  if (net!==0n) error ||= T('请核对人民币借贷差额。','Check the CNY imbalance.')
  if (new Set(form.rows.map(r=>r.account)).size<2) error ||= T('请核对借贷科目映射。','Check debit and credit account mappings.')
  return {groups,net,debits,credits,incomplete,error}
}

function AmountInput({label,value,onChange}) {
  return <input type="text" inputMode="decimal" className="basis-number" aria-label={label} value={value}
    aria-invalid={!!value && cents(value)===null} placeholder="0.00" onChange={e=>onChange(e.target.value)}/>
}

// Page the editable controls only. Validation and submission always use all rows.
function usePage(items,label) {
  const [page,setPage] = useState(0)
  const size = 25
  const offset = page*size
  const end = Math.min(items.length,offset+size)
  const nav = items.length>size && <div className="basis-pages">
    <span>{label}　{offset+1}–{end} / {items.length}</span>
    <button type="button" disabled={!page} aria-label={T('上页','Previous')+' · '+label}
      onClick={()=>setPage(page-1)}>{T('上页','Previous')}</button>
    <button type="button" disabled={end===items.length} aria-label={T('下页','Next')+' · '+label}
      onClick={()=>setPage(page+1)}>{T('下页','Next')}</button>
  </div>
  return {nav,offset,visible:items.slice(offset,end)}
}

function Opening({state,form,change,check,demo,Table}) {
  const edit = (i,patch) => change({rows:replaceAt(form.rows,i,patch)})
  const {groups,net,debits,credits} = check
  const balances = usePage([...groups],T('原科目','JE accounts'))
  const positions = usePage(form.holdings,T('持仓','Holdings'))
  function split(i) {
    const rows = form.rows.slice()
    rows.splice(i+1,0,openingRow(rows[i].code,rows[i].account))
    change({rows})
  }
  return <>
    <p>{T('借正贷负，金额最多两位小数。按原科目核对 USD，按历史账面金额填写 CNY。','Debits are positive and credits negative. Use up to two decimals. Reconcile USD by account and enter historical CNY amounts.')}</p>
    {balances.nav}
    <Table key={balances.offset} head={[T('原科目 · TB / USD','JE account · TB / USD'),T('基金科目','Fund account'),T('币种','CCY'),T('原币金额','Original'),'USD',T('历史 CNY','Historical CNY'),T('USD 差额','USD variance'),T('拆分','Splits')]}>
      {balances.visible.map(([code,g])=>g.parts.map((index,j)=>{
        const r = form.rows[index], suffix = ' '+code+' #'+(j+1)
        const input = (key,label) => <AmountInput label={label+suffix} value={r[key]} onChange={v=>edit(index,{[key]:v})}/>
        return <tr key={index}>
          <td>{code} <b>{g.source.name}</b><small>{amount(g.source.usd)}</small></td>
          <td><select aria-label={T('基金科目','Fund account')+suffix} value={r.account}
              onChange={e=>edit(index,{account:e.target.value})}>
            <option value="">{T('选择科目','Select account')}</option>
            {state.accounts.map(a=><option value={a.name} key={a.name}>{a.code} · {account(a.name,demo)}</option>)}
          </select></td>
          <td><input className="basis-ccy" aria-label={T('币种','Currency')+suffix} value={r.currency}
            aria-invalid={!currencyOK(r.currency)} onChange={e=>edit(index,{currency:e.target.value.toUpperCase()})}/></td>
          <td>{input('native',T('原币金额','Original amount'))}</td>
          <td>{input('usd',T('美元金额','USD amount'))}</td>
          <td>{input('cny',T('历史人民币','Historical CNY'))}</td>
          <td className={g.diff!==0n?'basis-diff':''}>{j===0 && amount(g.diff)}</td>
          <td>{j===0 ? <button type="button" className="basis-link" aria-label={T('拆分','Split')+' '+code}
              onClick={()=>split(g.parts.at(-1))}>{T('拆分','Split')}</button> :
            <button type="button" className="basis-link" aria-label={T('移除','Remove')+suffix}
              onClick={()=>change({rows:form.rows.filter((_,i)=>i!==index)})}>{T('移除','Remove')}</button>}</td>
        </tr>
      }))}
    </Table>
    <div className="basis-totals" aria-live="polite">
      <span>{T('人民币借方','CNY debits')} {amount(debits)}</span>
      <span>{T('贷方','Credits')} {amount(credits)}</span>
      <b className={net!==0n?'basis-diff':''}>{check.incomplete ? T('已填差额','Entered difference') : T('借贷差额','Net difference')} {amount(net)}</b>
    </div>
    {!!form.holdings.length && <>
      <h3>{T('持仓成本核对','Holding costs')}</h3>
      {positions.nav}
      <Table key={positions.offset} head={[T('持仓','Holding'),T('数量','Quantity'),T('在仓成本 USD','Replayed USD cost'),T('原成本科目','JE cost account'),T('历史成本 CNY','Historical cost CNY')]}>
        {positions.visible.map((r,index)=>{
          const i = positions.offset+index
          const h = state.holdings[i]
          const editHolding = patch => change({holdings:replaceAt(form.holdings,i,patch)})
          return <tr key={r.asset}>
            <td><b>{h.name}</b><small>{h.asset} · {h.currency}</small></td>
            <td>{h.qty}</td><td>{amount(h.usd)}</td>
            <td><select aria-label={T('成本科目','Cost account')+' '+r.asset} value={r.code}
                onChange={e=>editHolding({code:e.target.value})}>
              <option value="">{T('选择原科目','Select JE account')}</option>
              {state.rows.map(a=><option key={a.code} value={a.code}>{a.code} · {a.name}</option>)}
            </select></td>
            <td><AmountInput label={T('持仓人民币','Holding CNY')+' '+r.asset} value={r.cny}
              onChange={v=>editHolding({cny:v})}/></td>
          </tr>
        })}
      </Table>
      <div className="basis-cost-summary">
      {[...groups].filter(([,g])=>g.count).map(([code,g])=><div key={code} className="basis-totals">
        <span>{code} · {T('持仓合计','Holdings total')}　USD {amount(g.heldUSD)} / CNY {amount(g.heldCNY)}</span>
        <b className={g.diffUSD!==0n || g.diffCNY!==0n?'basis-diff':''}>{T('成本差额','Cost variance')}　USD {amount(g.diffUSD)} / CNY {amount(g.diffCNY)}</b>
      </div>)}
      </div>
    </>}
  </>
}

function Preview({preview,Table,demo}) {
  if(preview.noEntry) return <div className="basis-preview">
    <h3>{T('无汇差 · 本次不生成凭证','No FX difference · No journal')}</h3>
    <p>{T('请核对上方汇率及排除依据，再提交独立复核。','Check rates and exclusions above, then submit for independent review.')}</p>
  </div>
  return <div className="basis-preview">
    <h3>{T('试算分录','Preview entries')} · {preview.day} · CNY {amount(preview.amount)}</h3>
    <p>{preview.memo}</p>
    <Table head={[T('科目','Account'),T('方向','Side'),T('原币','Original'),'USD','CNY']}>
      {preview.lines.map((l,i)=><tr key={i}>
        <td>{account(l.account,demo)}<small>{l.native_code}</small></td>
        <td>{l.dr_cr}{l.dr_cr==='D' ? T(' · 借',' · Debit') : l.dr_cr==='C' ? T(' · 贷',' · Credit') : ''}</td>
        <td>{l.native_currency} {amount(l.native_cents)}</td>
        <td>{amount(l.usd_cents)}</td><td>{amount(l.amount_cents)}</td>
      </tr>)}
    </Table>
  </div>
}

function payloadLines(form,kind,state) {
  if (kind==='opening') return {
    rows:form.rows.map(r=>({...r,native:money(r.native),usd:money(r.usd),cny:money(r.cny)})),
    holdings:form.holdings.map(r=>({...r,cny:money(r.cny)}))
  }
  return {
    rows:form.choices.map((r,i)=>{
      const monetary = r.monetary==='yes'
      return {key:r.key,monetary,rate:monetary?form.rates[state.rows[i].currency]:'',reasons:monetary?'':r.reasons.trim()}
    }),
    holdings:[]
  }
}

function Editor({state,request,book,day,kind,ui,demo,say,after,setSubmitting,live,sent,setSent}) {
  const {B,Table,Note} = ui
  const [form,setForm] = useState(()=>({...initialForm(state),number:'',source:'',paste:{}}))
  const [preview,setPreview] = useState(null)
  const [error,setError] = useState('')
  const [busy,setBusy] = useState(false)
  const working = useRef(false)
  const opening = kind==='opening'
  const check = opening ? openingCheck(state,form) : fxCheck(state,form)
  const problem = Object.values(form.paste).some(Boolean) ? T('请应用或取消粘贴内容。','Apply or cancel the pending paste.') : check.error || (!form.number.trim() || !form.source.trim() ? T('请填写编号和依据。','Enter a number and source.') : '')
  const blocked = !!(state.issues?.length || problem || !state.signature)
  const confirmed = sent==='noEntry'||preview?.noEntry?T('已送审，请复核人回到期末外币重估核准无汇差，不生成凭证。','Submitted. Review this conclusion under period-end FX. No journal will be created.'):T('已送审，请到「制单复核总账」完成独立复核和过账。','Submitted. Complete independent review and posting in the general ledger.')
  function change(patch) {
    setForm(prev=>({...prev,...patch}))
    setPreview(null)
    setError('')
  }
  async function send(submit) {
    if (blocked || sent || working.current || (submit && !preview?.signature)) return
    working.current = true
    setBusy(true)
    setError('')
    if (submit) setSubmitting(true)
    try {
      const p = {book,day,kind,eventDate:!!state.eventDate,signature:state.signature,number:form.number.trim(),source:form.source.trim(),...(!opening?{confirmNoChange:true}:{}),...payloadLines(form,kind,state)}
      if (!submit) {
        const result = await request('basis_preview',p)
        if (!live.current) return
        if (!result?.signature || result.day!==day || !validCents(result.amount) ||
          !Array.isArray(result.lines) || (!result.lines.length && !(result.noEntry && result.amount===0 && !opening))) {
          setError('Incomplete preview. Try again. / 试算结果不完整，请重试。')
          return
        }
        setPreview(result)
        return
      }
      await request('basis_submit',{...p,previewSignature:preview.signature})
      if (!live.current) return
      setSent(preview.noEntry?'noEntry':true)
      setPreview(null)
      say(confirmed)
      await after?.()
    } catch (e) {
      if (live.current) {
        setPreview(null)
        setError(e.message)
      }
    } finally {
      working.current=false
      if (live.current) {
        setBusy(false)
        if (submit) setSubmitting(false)
      }
    }
  }
  if (sent) return <><Note>{confirmed} {T('重新读取可查看最新状态。','Reload to view the latest status.')}</Note>
    {error && <Note bad>{T('已送审，刷新失败。请重新读取。','Submitted. Refresh failed. Reload the page.')} {explain(error)}</Note>}</>
  return <fieldset disabled={busy} aria-busy={busy}>
    <details className="basis-import">
      <summary>{T('粘贴 TSV','Paste TSV')}</summary>
      <small>{T('按模板整表粘贴，制表符分列，可省略表头。应用后替换对应表格。','Paste a complete tab-separated table with or without its header. Apply replaces that table.')}</small>
      <small>{opening ? T('科目使用基金账原名或编码，拆分时重复原科目编码。金额单位为元。','Use original fund account names or codes. Repeat the JE code for splits. Enter amounts in major currency units.')
        : T('货币性填 true，非货币性填 false。同币种汇率至少填一处，排除项只填说明。','Use true for monetary and false for non-monetary. Supply each rate at least once. Excluded rows take only a reason.')}</small>
      <div className="basis-pastes">
        <Paste type={opening?'rows':'fx'} {...{state,form,change,B}}/>
        {opening && !!form.holdings.length && <Paste type="holdings" {...{state,form,change,B}}/>}
      </div>
    </details>
    {opening ? <Opening {...{state,form,change,check,demo,Table}}/> : <Fx {...{state,form,change,check,demo,Table}}/>}
    <div className="je-filter basis-source">
      <label>{T('编号','Number')}<input maxLength={40} value={form.number} onChange={e=>change({number:e.target.value})}/></label>
      <label>{T('依据','Source')}<input maxLength={160} value={form.source} onChange={e=>change({source:e.target.value})}/></label>
    </div>
    {preview && <Preview {...{preview,Table,demo}}/>}
    {error && <Note bad>{explain(error)}</Note>}
    <div className="basis-actions">
      {preview ? <B key="submit" kind="ink" disabled={blocked || busy} onClick={()=>send(true)}>{T('确认送审','Submit for review')}</B> :
        <B key="preview" kind="ink" disabled={blocked || busy} onClick={()=>send(false)}>{T('试算分录','Preview entries')}</B>}
      <small role="status">{busy ? T('处理中…','Processing…') : state.issues?.length ? T('请先处理上方问题。','Resolve the issues above first.') :
        !state.signature ? T('缺少状态签名，请重新读取。','Missing state signature. Reload.') : problem ||
        (preview ? T('请核对分录，修改后需重新试算。','Check the entries. Changes require a new preview.') : '')}</small>
    </div>
  </fieldset>
}

function fxCheck(state,form) {
  const currencies = new Set()
  let error = ''
  form.choices.forEach((choice,i)=>{
    const row = state.rows[i]
    if (choice.monetary==='yes') currencies.add(row.currency)
    else if (row.mandatory || choice.monetary!=='no') error ||= row.code+T(' 请选择重估范围。',' · Classify the balance.')
    else if (!choice.reasons.trim()) error ||= row.code+T(' 请填写排除说明。',' · Explain the exclusion.')
  })
  for (const code of currencies) {
    if (!rateOK(form.rates[code]||'')) error ||= code+T(' 请填正汇率，整数最多 5 位，小数最多 8 位。',' · Use a positive rate with up to 5 integer digits and 8 decimals.')
  }
  return {currencies,error}
}

function Fx({state,form,change,check,demo,Table}) {
  const {choices,rates} = form
  const edit = (i,patch) => change({choices:replaceAt(choices,i,patch)})
  return <>
    <p>{T('现金必须重估。其他项目逐行判断是否为货币性，排除时填写说明。','Cash is always revalued. Classify each other item and explain any exclusions.')}</p>
    <FxTable rows={state.rows} {...{Table,demo,choices,edit}}/>
    {!!check.currencies.size && <>
      <h3>{T('期末汇率','Closing rates')}</h3>
      <small>{T('每单位原币折合人民币，同币种共用，最多八位小数。','CNY per unit of foreign currency. One rate per currency, up to eight decimals.')}</small>
      <div className="je-filter basis-rates">
        {[...check.currencies].map(code=><label key={code}>{code} → CNY
          <input type="text" inputMode="decimal" aria-label={T('期末汇率','Closing rate')+' '+code}
            value={rates[code]||''} aria-invalid={!!rates[code] && !rateOK(rates[code])}
            onChange={e=>change({rates:{...rates,[code]:e.target.value}})}/>
        </label>)}
      </div>
    </>}
  </>
}

const columns = {
  rows:['code','account','currency','native','usd','cny'],
  holdings:['asset','code','cny'],
  fx:['key','monetary','rate','reasons']
}
function template(type,form,state) {
  const keys = columns[type]
  const data = type==='fx' ? form.choices.map((r,i)=>({
    key:r.key,monetary:({yes:'true',no:'false'})[r.monetary]||'',
    rate:r.monetary==='yes' ? form.rates[state.rows[i].currency] : '',reasons:r.reasons
  })) : form[type]
  return [keys,...data.map(r=>keys.map(k=>r[k]))].map(row=>row.join('\t')).join('\n')
}

// Build the replacement in isolation so a bad line can never apply a partial paste.
function parseTable(text,type,state) {
  const keys = columns[type]
  const expected = new Map((type==='holdings'?state.holdings:state.rows).map(r=>[String(r[keys[0]]),r]))
  const codes = new Set(state.rows.map(r=>String(r.code)))
  const byKey = new Map(), rates = {}, parts = new Map()
  const lines = text.replace(/^\uFEFF/,'').split(/\r\n?|\n/)
  let first = true
  for (const [i,line] of lines.entries()) {
    if (!line.trim()) continue
    const fields = line.split('\t').map(v=>v.trim())
    const header = first && fields.join('\t').toLowerCase()===keys.join('\t')
    first = false
    if (header) continue
    const fail = (zh,en) => { throw Error('Line '+(i+1)+' · '+en+' / 第 '+(i+1)+' 行 · '+zh) }
    if (type==='fx' && fields.length===3) fields.push('')
    if (fields.length!==keys.length) fail('请按模板列数粘贴。','Use the columns shown in the template.')
    const id = fields[0], original = expected.get(id)
    if (!original) fail('找不到对应记录，请核对标识。','Unknown row identifier.')
    if (type!=='rows' && byKey.has(id)) fail('记录重复。','Duplicate row.')
    if (type==='rows') {
      const [code,target,ccy,native,usd,cny] = fields
      const currency = ccy.toUpperCase()
      const matches = state.accounts.filter(a=>a.name===target || String(a.code)===target)
      if (!target || matches.length!==1) fail('请使用唯一的基金科目名称或编码。','Supply a unique fund account name or code.')
      if (!currencyOK(currency) || [native,usd,cny].some(v=>cents(v)===null)) {
        fail('币种须为三位字母，金额最多两位小数。','Use a three-letter currency and amounts with up to two decimals.')
      }
      const account = matches[0].name
      const items = parts.get(code)||[]
      if (items.some(r=>r.currency===currency || r.account!==account)) fail('同一科目须映射一致且币种不得重复。','Use a single mapping and distinct currencies for this account.')
      items.push({code,account,currency,native,usd,cny})
      parts.set(code,items)
    } else if (type==='holdings') {
      const [,code,cny] = fields
      if (!codes.has(code) || cents(cny)===null) fail('核对原科目编码与历史成本。','Check the JE account code and historical cost.')
      byKey.set(id,{asset:original.asset,code,cny})
    } else {
      const [key,flag,rate,reasons] = fields
      const value = flag.toLowerCase()
      const yes = ['true','1','货币性','monetary'].includes(value)
      if (!yes && !['false','0','非货币性','non-monetary'].includes(value)) fail('请选择货币性或非货币性。','Choose monetary or non-monetary.')
      if (!yes && (original.mandatory || rate || !reasons || reasons.length>160)) fail('现金必须重估，排除项只填说明。','Cash is required. For exclusions, supply a reason and no rate.')
      if (yes && (reasons || (rate && !rateOK(rate)))) fail('货币性项目只填有效汇率。','Monetary items take a valid rate and no reason.')
      if (yes && rate) {
        const prior = rates[original.currency]
        if (prior && rateDigits(prior)!==rateDigits(rate)) fail('同币种汇率冲突。','Conflicting rates for one currency.')
        rates[original.currency] ||= rate
      }
      byKey.set(id,{key,monetary:yes?'yes':'no',reasons})
    }
  }
  for (const [id,row] of expected) {
    if (!(type==='rows'?parts:byKey).has(id)) throw Error('Missing row · '+id+' / 缺少记录 · '+id)
    if (type==='fx' && byKey.get(id).monetary==='yes' && !rates[row.currency]) {
      throw Error('Missing closing rate · '+row.currency+' / 缺少期末汇率 · '+row.currency)
    }
  }
  const ids = [...expected.keys()]
  if (type==='rows') return {rows:ids.flatMap(id=>parts.get(id))}
  const items = ids.map(id=>byKey.get(id))
  return type==='holdings' ? {holdings:items} : {choices:items,rates}
}

function Paste({type,state,form,change,B}) {
  const [error,setError] = useState('')
  const name = {rows:T('期初','Opening'),holdings:T('持仓','Holdings'),fx:T('重估','FX')}[type]
  const value = form.paste[type]||''
  function update(text,patch={}) {
    setError('')
    change({...patch,paste:{...form.paste,[type]:text}})
  }
  function apply() {
    try { update('',parseTable(value,type,state)) }
    catch (e) { setError(e.message) }
  }
  return <div className="basis-paste">
    <label>{name} TSV
      <small>{columns[type].join('　')}</small>
      <textarea aria-label={name+' TSV'} rows={4} spellCheck={false} wrap="off"
        value={value} onChange={e=>update(e.target.value)}/>
    </label>
    <div className="basis-actions">
      <B onClick={()=>update(template(type,form,state))} disabled={!!value}>
        {T('载入'+name+'模板','Load '+name+' template')}
      </B>
      <B onClick={apply} disabled={!value.trim()}>{T('应用'+name,'Apply '+name)}</B>
      {value && <B onClick={()=>update('')}>{T('取消粘贴','Cancel paste')}</B>}
    </div>
    {error && <small className="basis-diff" role="alert">{explain(error)}</small>}
  </div>
}
