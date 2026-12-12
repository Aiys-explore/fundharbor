import React, {useEffect, useMemo, useRef, useState} from 'react'
import {english, explain, sample, useLanguage} from './i18n.jsx'
import './native_books.css'

const T = (zh,en) => english() ? en : zh
const labels = {
  verified:['已核期初','Verified opening'], source_final:['定稿期末承接','Archived closing'],
  previous_seal:['封存期末承接','Sealed closing'], unavailable:['缺期初，仅列发生','No opening TB · activity only'],
  incomplete_final:['定稿参考不完整，按已核期初滚动','Incomplete final reference. Rolled forward from opening.'],
  missing_opening:['缺少有效期初，余额留空','No valid opening TB. Balances are blank.'],
  outside_opening:['期初表未列','Outside opening TB'], missing_chart:['缺参考科目','Missing chart code'],
  missing_reference:['缺同期参考','Missing reference'], reference_difference:['参考差异','Reference variance'],
  missing_currency:['缺币种','Missing currency'], missing_native:['缺原币','Missing original amount'],
  split_native:['原币拆分','Split original'], report_only:['仅报告币','Reporting only'],
  adjustment:['调整','Adjustment'], unbalanced_usd:['凭证 USD 不平','Unbalanced USD voucher'],
  unbalanced_native:['凭证原币不平','Unbalanced original amounts'],
  unbalanced_opening:['期初不平','Unbalanced opening'], cash:['银行及业务','Cash / business'],
  investment:['投资','Investment'], automatic:['自动','Automatic'], historical:['历史导入','Historical'],
  manual:['手工','Manual'], rows:['科目余额','Trial balance'], entries:['序时账','Journal'],
  native:['原币发生','By currency'], carry:['期前明细','Prior activity']
}
const word = k => labels[k] ? T(...labels[k]) : k

// Format the integer as digits. Dividing a large JS safe integer by 100 can lose a cent.
function amount(n) {
  if (!Number.isSafeInteger(n)) return '—'
  const digits = String(Math.abs(n)).padStart(3,'0')
  return (n<0?'−':'') + digits.slice(0,-2).replace(/\B(?=(\d{3})+(?!\d))/g,',') + '.' + digits.slice(-2)
}
function monthRange(value) {
  const today = new Date()
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(value) ? value :
    today.getFullYear()+'-'+String(today.getMonth()+1).padStart(2,'0')
  const [y,m] = month.split('-').map(Number)
  return [month+'-01',month+'-'+new Date(Date.UTC(y,m,0)).getUTCDate()]
}

export function NativeBooks(props) {
  const {u,month} = props
  useLanguage()
  if (!['prepare','review','read'].includes(u?.role) || (u.scope && !['all','ledger'].includes(u.scope))) return null
  const identity = JSON.stringify([u.id,u.fund,u.duty,u.role,u.scope,month])
  return <BookPanel key={identity} {...props}/>
}
export default NativeBooks

function BookPanel({u, request, month, demo=false, say, books, bookId, onBookChange, start, end, onRangeChange, revision}) {
  const [catalog,setCatalog] = useState(books || null)
  const [selected,setSelected] = useState('')
  const [range,setRange] = useState(()=>monthRange(month))
  const [report,setReport] = useState(null)
  const [error,setError] = useState('')
  const [job,setJob] = useState('')
  const serial = useRef(0)
  const client = useRef(request)
  client.current = request
  const list = books ?? catalog
  const current = list?.some(x=>String(x.id)===selected) ? selected : list?.[0]?.id
  const chosen = String(bookId ?? current ?? '')
  const from = start ?? range[0], through = end ?? range[1]
  const valid = !!(chosen && list?.some(x=>String(x.id)===chosen) && from && through && from<=through)
  const matches = valid && report && String(report.book_id)===chosen && report.start===from && report.end===through
  const authorized = matches && u.role!=='read' && report.canExport
  const initial = useRef(true)
  const external = JSON.stringify([bookId,start,end,revision])
  const previousBooks = useRef(books)
  const previous = useRef(external)

  function reset() {
    serial.current++
    setReport(null)
    setError('')
    setJob('')
  }
  async function run(action) {
    const n = ++serial.current
    setJob(action)
    setError('')
    if (action!=='excel') setReport(null)
    try {
      if (action==='list') {
        const res = await client.current('native_trial',{catalog:true})
        if (n===serial.current) setCatalog(res.books)
        return
      }
      const p = {book_id:chosen,start:from,end:through}
      if (action==='excel') {
        if (!authorized) return
        await client.current('native_excel',{...p,revision:report.revision})
        if (n===serial.current) say?.(T('已生成完整期间的账簿，请查看下载文件。','Full-period workbook created. Check your downloads.'))
      } else {
        const res = await client.current('native_trial',p)
        if (n===serial.current) setReport(res)
      }
    } catch(e) {
      if(n===serial.current) {
        setError(e.message)
        if ([401,403,409].includes(e.status)) setReport(null)
      }
    } finally {
      if(n===serial.current) setJob('')
    }
  }
  useEffect(()=>{
    initial.current=true
    if (!books) run('list')
    return ()=>{serial.current++}
  },[])
  useEffect(()=>{
    // Accounting replaces the books array on refresh, even for an unchanged entity.
    if (external!==previous.current || previousBooks.current!==books) {
      previousBooks.current=books
      previous.current=external
      if (list) reset()
      initial.current=true
    }
    if (valid && initial.current) {
      initial.current=false
      run('trial')
    }
  },[valid,list,external,books])

  function changeRange(i,value) {
    const next = [from,through]
    next[i] = value
    reset()
    setRange(next)
    onRangeChange?.({start:next[0],end:next[1]})
  }
  return <section className="native-books" aria-label={T('JE 多币种账簿','JE multi-currency books')}>

    <div className="nb-heading">
      <div><h3>{T('多币种账簿','Multi-currency books')}</h3>
        <p>{T('JE 0092 原版工作底稿 · USD 全科目试算，独立于 FundHarbor 人民币已过账总账。',
              'JE 0092 working papers · Full USD trial balance, separate from the posted FundHarbor CNY ledger.')}</p></div>
      {authorized && <button type="button" disabled={!!job} onClick={()=>run('excel')}>
        {job==='excel'?T('生成中…','Preparing…'):T('导出完整账簿','Export full workbook')} · XLSX</button>}
    </div>
    <div className="nb-controls">
      <label>{T('核算主体','Entity')}
        <select name="book_id" value={chosen} disabled={!list?.length || (bookId!=null&&!onBookChange) || job==='excel'}
          onChange={e=>{reset();setSelected(e.target.value);onBookChange?.(e.target.value)}}>
          {!chosen&&<option value="">{T('请选择','Select')}</option>}
          {list?.map(b=><option key={b.id} value={b.id}>{sample(b.name,demo)}</option>)}
        </select>
      </label>
      <label>{T('起日','From')}<input name="start" type="date" required value={from} max={through}
        disabled={(start!=null&&!onRangeChange)||job==='excel'} onChange={e=>changeRange(0,e.target.value)}/></label>
      <label>{T('止日','Through')}<input name="end" type="date" required value={through} min={from}
        disabled={(end!=null&&!onRangeChange)||job==='excel'} onChange={e=>changeRange(1,e.target.value)}/></label>
      <button type="button" className="nb-primary" onClick={()=>run('trial')} disabled={!valid||!!job}>
        {job==='trial'?T('查询中…','Loading…'):T('查询','Run report')}</button>
      {!books&&<button type="button" disabled={!!job} onClick={()=>{initial.current=true;run('list')}}>
        {T('刷新主体','Reload entities')}</button>}
    </div>
    <div aria-live="polite">
      {job==='list' && <p>{T('正在读取核算主体…','Loading entities…')}</p>}
      {list?.length>0 && chosen && !list.some(x=>String(x.id)===chosen) &&
        <p className="nb-warning">{T('所选主体不在当前基金中。','This entity is unavailable in the selected fund.')}</p>}
      {list?.length===0 && <p>{T('本基金暂无 JE 核算主体。','No JE entities in this fund.')}</p>}
      {from>through&&through&&<p className="nb-warning">{T('起日不能晚于止日。','From must be on or before Through.')}</p>}
      {error && <p role="alert" className="nb-warning">{explain(error)}</p>}
    </div>
    {matches && <Results data={report} demo={demo}/>}
  </section>
}

function Flags({row}) {
  return <span className="nb-flags">{row.flags.map(k=><span key={k}>{word(k)}</span>)}</span>
}
function Money({n}) {
  return <td className="nb-number">{amount(n)}</td>
}

function Results({data:r, demo}) {
  const [view,setView] = useState('rows')
  const [code,setCode] = useState('')
  const [ccy,setCcy] = useState('')
  const [q,setQ] = useState('')
  const [flagged,setFlagged] = useState(false)
  const [page,setPage] = useState(0)
  const detail = view==='entries'||view==='carry'
  const focused = code && r.rows.find(x=>x.code===code)
  const rows = useMemo(()=>{
    const term=q.trim().toLowerCase()
    return r[view].filter(x=>(!code||code===x.code) && (!ccy||x.currency===ccy) &&
      (!flagged||x.flags.length) && (!term||[x.code,x.name,x.voucher,x.original_number,x.date,x.recordId,
        x.memo,x.project,x.source].join(' ').toLowerCase().includes(term)))
  },[r,view,code,ccy,q,flagged])
  const currencies = useMemo(()=>view==='rows'?[]:[...new Set(r[view].map(x=>x.currency).filter(Boolean))].sort(),[r,view])
  const count = 75
  const pages = Math.max(1, Math.ceil(rows.length/count))
  const sliced = rows.slice(page*count,(page+1)*count)
  const missing = useMemo(()=>r.entries.filter(l=>l.flags.includes('missing_native')||!l.currency).length,[r])
  function show(k,nextCode='',currency='') {
    setView(k);setPage(0);setCode(nextCode);setCcy(currency);setQ('');setFlagged(false)
  }
  const title = T('科目','Account')
  const header = view==='rows'
    ? [title,T('期初','Opening'),T('借','Debit'),T('贷','Credit'),T('期末','Closing'),
       T('同期参考','Reference'),T('差异','Variance'),T('标记与依据','Flags / basis')]
    : view==='native'
    ? [title,T('币种','Currency'),T('原币借','Debit'),T('原币贷','Credit'),T('净发生','Net change'),
       T('缺失行','Missing'),T('标记','Flags')]
    : [T('日期 / 凭证','Date / voucher'),title,T('币种','Currency'),T('方向','Side'),T('原币','Original'),
       T('原币累计净发生','Currency change to date'),T('借 USD','Debit USD'),T('贷 USD','Credit USD'),
       T('余额 USD','Balance USD'),T('标记与溯源','Flags / trace')]
  return <>
    <div className="nb-summary">
      <strong className={r.balanced?'nb-ok':'nb-warning'}>{r.balanced===null?T('余额未核验','Balances unavailable'):
        r.balanced?T('USD 借贷平衡','USD balanced'):T('USD 借贷不平','USD out of balance')}</strong>
      <span>R{r.revision} · {word(r.basis.kind)} {r.basis.date}</span>
      <span>{T('本期借','Debit')} {amount(r.totals.debit)}　{T('贷','Credit')} {amount(r.totals.credit)}</span>
      <span>{r.entries.length} {T('行分录','lines')} · {T('缺原币或币种','Missing amount / currency')} {missing}</span>
    </div>
    <p>{T('按凭证日期，含起止日。余额借正贷负，空缺显示 —。筛选不改变累计数和整期导出。',
      'Inclusive voucher dates. Debit balances are positive. — means unavailable. Filters keep running amounts and the full export intact.')}</p>
    {!!r.issues.length&&<details className="nb-issues">
      <summary>{T('核对事项','Checks')} · {r.issues.length}</summary>
      {r.issues.map((x,i)=><div key={i}>{word(x.kind)}　{x.code||x.voucher} {x.date} {x.recordId}
        {x.difference!=null&&' · '+amount(x.difference)}</div>)}
    </details>}
    <div className="nb-tabs">{['rows','native','entries','carry'].map(k=>
      <button key={k} type="button" aria-pressed={view===k} onClick={()=>show(k)}>
        {word(k)} <span>{r[k].length}</span></button>)}</div>

    {view!=='rows'&&<p>{T('原币按科目、币种分别累计本表净发生。USD 期初没有原币拆分，原币余额留空。',
       'Original amounts accumulate separately by account and currency within this tab. The USD opening has no original-currency split.')}</p>}
    {view==='carry'&&r.basis.date&&<p>{T('期前明细从基准日次日起滚入所选期初，不计入本期发生。',
      'Prior activity rolls from the day after the basis into opening balances only.')}</p>}
    <div className="nb-filters">
      <input type="search" value={q} onChange={e=>{setPage(0);setQ(e.target.value)}}
        aria-label={T('筛选','Filter')} placeholder={detail?T('科目、凭证号、摘要或来源','Account, voucher, memo or source'):T('科目代码或名称','Account code or name')}/>
      {view!=='rows'&&<select aria-label={title} value={code} onChange={e=>{setPage(0);setCode(e.target.value)}}>
        <option value="">{T('全部科目','All accounts')}</option>
        {r.rows.map(x=><option key={x.code} value={x.code}>{x.code}　{x.name}</option>)}
      </select>}
      {currencies.length>0&&<select aria-label={T('币种','Currency')} value={ccy} onChange={e=>{setPage(0);setCcy(e.target.value)}}>
        <option value="">{T('全部币种','All currencies')}</option>
        {currencies.map(x=><option key={x} value={x}>{x}</option>)}
      </select>}
      <label><input type="checkbox" checked={flagged} onChange={e=>{setPage(0);setFlagged(e.target.checked)}}/>
        {T('仅看标记','Flagged only')}</label>
      <span>{rows.length} / {r[view].length}</span>
    </div>
    {focused&&view!=='carry'&&<p className="nb-focus">
      <span>{focused.code}　{focused.name} · USD</span>
      <span>{T('期初','Opening')} {amount(focused.opening)}</span>
      <span>{T('借','Debit')} {amount(focused.debit)}</span>
      <span>{T('贷','Credit')} {amount(focused.credit)}</span>
      <span>{T('期末','Closing')} {amount(focused.closing)}</span>
    </p>}
    {!sliced.length?<p className="nb-empty">{T('没有符合条件的记录。','No matching records.')}</p>:
      <div className="nb-scroll" tabIndex={0} role="region" aria-label={word(view)}>
      <table><thead><tr>{header.map((h,i)=><th key={h} scope="col"
        className={i>=(detail?4:view==='native'?2:1)&&i<header.length-1?'nb-number':''}>{h}</th>)}</tr></thead>
        <tbody>{sliced.map(x=><tr key={JSON.stringify([view,x.code,x.currency,x.recordId,x.line])}>
          {detail?<><td><b>{x.date}</b><small>{x.voucher} · #{x.line}</small></td>
            <td>{x.code}<small>{x.name}</small></td>
            <td>{x.currency||'—'}</td><td>{x.side==='D'?T('借','Dr'):T('贷','Cr')}</td>
            <Money n={x.amount_cents}/><Money n={x.native_running}/><Money n={x.debit}/><Money n={x.credit}/><Money n={x.balance}/>
            <td><Flags row={x}/><details>
              <summary>{T('溯源','Trace')} · {word(x.mode)}</summary>
              <div className="nb-trace">
                <div>{word(x.family)} · {x.recordId} · #{x.line}</div>
                {x.original_number&&<div>{T('原凭证号','Original voucher')}　{x.original_number}</div>}
                {x.value_date&&<div>{T('价值日','Value date')}　{x.value_date}</div>}
                {x.memo&&<div>{sample(x.memo,demo)}</div>}{x.project&&<div>{x.project}</div>}
                {x.reason&&<div>{T('依据','Reason')}　{x.reason}</div>}
                {x.source&&<div>{T('来源','Source')}　{x.source}</div>}
              </div>
            </details></td></>:<>
            <td><button type="button" className="nb-code" onClick={()=>show('entries',x.code,x.currency||'')}>{x.code}</button>
              <small>{x.name}</small></td>
            {view==='native'?<><td>{x.currency||'—'}</td>
              <Money n={x.debit}/><Money n={x.credit}/><Money n={x.net}/><td className="nb-number">{x.missing}</td><td><Flags row={x}/></td></>
            :<>{['opening','debit','credit','closing','reference','difference'].map(k=><Money key={k} n={x[k]}/>)}
              <td><Flags row={x}/>
                <details><summary>{T('期初依据','Opening basis')}</summary>
                  <div className="nb-trace">{word(r.basis.kind)} {r.basis.date} · USD {amount(x.base)}
                    <div>{T('期前借','Prior debit')} {amount(x.priorDebit)}　{T('贷','Credit')} {amount(x.priorCredit)}</div>
                    {x.flags.includes('outside_opening')&&<div>{T('原版将已核期初表外的新增科目从零起算。',
                      'JE starts new accounts outside a verified TB at zero.')}</div>}
                    {x.source&&<div>{x.source}</div>}
                    {!!r.carry.length&&<button type="button" onClick={()=>show('carry',x.code)}>{T('查看期前分录','Trace prior activity')}</button>}
                  </div>
                </details>
              </td></>}
          </>}
        </tr>)}</tbody>
      </table></div>}
    {pages>1&&<div className="nb-pages">
      <button type="button" disabled={page===0} onClick={()=>setPage(v=>v-1)}>{T('上一页','Previous')}</button>
      <span>{page+1} / {pages}</span>
      <button type="button" disabled={page+1===pages} onClick={()=>setPage(v=>v+1)}>{T('下一页','Next')}</button>
    </div>}
  </>
}
