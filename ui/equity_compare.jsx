import React, {useEffect, useId, useRef, useState} from 'react'
import {ChevronDown, Download, FileSpreadsheet, Upload} from 'lucide-react'
import {english, explain, sample, useLanguage} from './i18n.jsx'
import './equity_compare.css'

const T = (zh, en) => english() ? en : zh
const status = {
  match: ['相符', 'Match'], difference: ['差异', 'Difference'], missing: ['缺失', 'Missing'],
  no_basis: ['无依据', 'No basis'], not_applicable: ['不适用', 'N/A']
}
const reason = {
  no_source: ['缺外部出处', 'No reference'], no_row: ['缺整行', 'Row absent'],
  no_amount: ['未填核准数', 'No external amount'], no_running: ['运行缺取数依据', 'No system basis'],
  unexpected: ['不适用却填有金额', 'Unexpected amount on N/A row']
}
const issue = row => !['match', 'not_applicable'].includes(row.status)

function money(value) {
  if (!Number.isSafeInteger(value)) return '—'
  const digits = String(Math.abs(value)).padStart(3, '0')
  return (value < 0 ? '−' : '') + digits.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + digits.slice(-2)
}

function read(file) {
  if (!file?.size || file.size > 10000000 || !/\.xlsx$/i.test(file.name))
    throw Error('Choose a non-empty XLSX up to 10 MB / 请选择不超过 10 MB 的非空 XLSX')
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = reader.onabort = () => reject(Error('Could not read file / 无法读取文件'))
    reader.onload = () => resolve({filename:file.name, file:String(reader.result).split(',')[1]})
    reader.readAsDataURL(file)
  })
}

export default function EquityCompare({u, ui, request, demo, say, month}) {
  useLanguage()
  if (u?.admin || !['prepare','review'].includes(u?.role) || !['reporting','all'].includes(u.scope)) return null
  const identity = JSON.stringify([u.id, u.fund, u.role, u.scope, u.duty, month])
  return <Panel key={identity} {...{ui, request, demo, say, month}}/>
}

function Panel({ui, request, demo, say, month}) {
  const region = useId()
  const [open, setOpen] = useState(false)
  const [period, setPeriod] = useState(month)
  return <section className="je-desk eq-compare">
    <div className="je-head">
      <button type="button" className="je-title" aria-expanded={open} aria-controls={region} onClick={()=>setOpen(!open)}>
        <FileSpreadsheet size={17}/><span>{T('历史 LP/GP 权益与净值核对','Historical LP/GP equity and NAV')}</span>
        <small>{period}</small><ChevronDown size={16}/>
      </button>
      <small>{T('月末逐户核对 · 不入账、不审批','Month-end comparison · No posting or approval')}</small>
    </div>
    <div id={region} hidden={!open}>
      {open && <Workpaper key={period} month={period} {...{ui, request, demo, say, setPeriod}}/>}
    </div>
  </section>
}

function Workpaper({ui, request, demo, say, month, setPeriod}) {
  const {B, Note} = ui
  const [file, setFile] = useState(null)
  const [preview, setPreview] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const alive = useRef(true), lock = useRef(false), picker = useRef(null)
  useEffect(()=>{
    alive.current = true
    return () => {alive.current = false}
  }, [])
  async function run(path) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError('')
    if (path !== 'equity_book') setPreview(null)
    try {
      const data = {month}
      if (path !== 'equity_template') Object.assign(data, await read(file))
      if (path === 'equity_book') data.signature = preview.signature
      if (!alive.current) return
      const result = await request(path, data)
      if (!alive.current) return
      if (path === 'equity_preview') setPreview(result)
      else say(path === 'equity_template' ? T('模板已下载','Template downloaded') : T('核对清单已导出','Comparison exported'))
    } catch (e) {
      if (alive.current) {
        setPreview(null)
        setError(e.message)
      }
    } finally {
      lock.current = false
      if (alive.current) setBusy(false)
    }
  }
  function select(e) {
    const next = e.target.files?.[0]
    e.target.value = ''
    if (!next) return
    setFile(next)
    setPreview(null)
    setError('')
  }
  return <div className="je-inner">
    <fieldset disabled={busy} aria-busy={busy}>
      <div className="eq-actions">
        <label>{T('核对月份','Month end')}
          <input type="month" value={month} min="2000-01" max="2099-12" onChange={e=>{if(e.target.value) setPeriod(e.target.value)}}/>
        </label>
        <B i={Download} onClick={()=>run('equity_template')}>{T('下载模板','Download template')}</B>
      </div>
      <p>{T('在 Equity 页逐户填写 G 列外部核准数和 H 列底稿出处，合计也要单独填写。F 列为运行数。零填 0，缺失或不适用留空。请粘贴值，勿填公式。',
        'In Equity, enter approved amounts in G and supporting references in H, including independent totals. F shows system figures. Enter 0 for zero. Leave missing or N/A blank. Paste values only.')}</p>
      <div className="eq-actions">
        <input hidden ref={picker} type="file" accept=".xlsx" aria-label={T('外部核准底稿','Approved workpaper')} onChange={select}/>
        <B i={Upload} onClick={()=>picker.current?.click()}>{T('选择底稿','Choose workbook')}</B>
        <small className="eq-file">{file?.name || 'XLSX · ≤ 10 MB'}</small>
        <B kind="ink" disabled={!file} onClick={()=>run('equity_preview')}>{T('开始核对','Compare')}</B>
        {preview && <B i={Download} onClick={()=>run('equity_book')}>{T('导出核对清单','Export comparison')}</B>}
      </div>
      {busy && <p role="status">{T('处理中…','Working…')}</p>}
      {error && <Note bad>{explain(error)}</Note>}
    </fieldset>
    {preview && <Results data={preview} {...{ui, demo}}/>}
  </div>
}

function Results({data, ui, demo}) {
  const {B, Note} = ui
  const {counts, checks} = data
  const exceptions = counts.missing + counts.difference + counts.no_basis
  const [filter, setFilter] = useState(exceptions ? 'issues' : 'FUND')
  const [page, setPage] = useState(0)
  const list = data.rows.filter(r=>filter==='issues' ? issue(r) : filter==='all' || r.kind===filter)
  const size = 30
  const headings = [T('合伙人 / 指标','Partner / metric'), T('运行数','System'), T('外部核准数','Approved'),
    T('差额','Delta'), T('核对结果','Result'), T('外部出处','Reference')]
  const options = {issues:T('差异与缺项','Exceptions'), FUND:T('基金','Fund'), TOTAL:T('合计','Totals'),
    LP:'LP', GP:'GP', all:T('全部','All')}
  return <div className="eq-result">
    <div className="fin-caption">
      <b>{sample(data.fundName,demo)} · {data.end} · CNY</b>
      <small role="status">{data.allMatch ? T('数据相符','Figures match') : T('待核查','Review needed')}</small>
    </div>
    <div className="stats">{Object.keys(status).map(k=><div key={k}>
      <small>{T(...status[k])}</small><b className={counts[k] && issue({status:k}) ? 'hot' : ''}>{counts[k]}</b>
    </div>)}</div>
    {data.blockers.length>0 && <Note bad>{data.blockers.map(explain).join(' · ')}</Note>}
    {checks.length>0 && <details className="fin-layout eq-checks" open>
      <summary>{T('勾稽差异','Failed ties')} · {checks.length}</summary>
      {checks.map((x,i)=><small key={i}>{x.side==='running'?T('运行','System'):T('外部','External')} · {x.key} · {x.metric} · {x.formula}
        {'　'}{money(x.left)} − {money(x.right)} = {money(x.delta)}</small>)}
    </details>}
    <div className="tabs">{Object.entries(options).map(([k,text])=>
      <button type="button" key={k} aria-pressed={filter===k} onClick={()=>{setFilter(k);setPage(0)}}>{text}</button>)}</div>
    <small>{T('差额为运行数减外部核准数。净权益不含 GP 模拟所得，业绩净值含分配未付。未提供单位净值。',
      'Delta is system less approved. Closing equity excludes GP Carry. Performance NAV includes unpaid distributions. No per-unit NAV supplied.')}</small>
    {list.length ? <div className="eq-grid"><table>
      <thead><tr>{headings.map(h=><th scope="col" key={h}>{h}</th>)}</tr></thead>
      <tbody>{list.slice(page*size,(page+1)*size).map(r=>
        <tr key={JSON.stringify([r.key,r.metric])}>
          <td><b>{r.kind==='TOTAL'?T('合计','Total')+' · '+r.code:r.kind==='FUND'?T('基金','Fund'):r.code+' · '+sample(r.name,demo)}</b>
            <small>{T(r.zh,r.en)}</small><small>{r.origin}</small></td>
          {[r.running,r.external,r.delta].map((n,i)=><td key={i} data-label={headings[i+1]}>{money(n)}</td>)}
          <td data-label={headings[4]}><span className={issue(r)?'hot':''}>{T(...status[r.status])}</span>
            {r.reason && <small>{T(...reason[r.reason])}</small>}</td>
          <td data-label={headings[5]}>{r.source || '—'}{r.row && <small>Equity!G{r.row}</small>}</td>
        </tr>)}</tbody>
    </table></div> : <p>{T('此筛选下没有记录','No records in this view')}</p>}
    {list.length>size && <div className="flex eq-pages">
      <B disabled={!page} onClick={()=>setPage(page-1)}>{T('上一页','Previous')}</B>
      <small>{page+1} / {Math.ceil(list.length/size)}</small>
      <B disabled={(page+1)*size>=list.length} onClick={()=>setPage(page+1)}>{T('下一页','Next')}</B>
    </div>}
    <details className="fin-layout">
      <summary>{T('取数与文件签名','Source fingerprints')}</summary>
      <small>{T('报表','Report')} · {data.reportSignature}</small>
      <small>{data.filename} · {data.sha256}</small>
      <small>{T('本次核对','Comparison')} · {data.signature}</small>
    </details>
  </div>
}
