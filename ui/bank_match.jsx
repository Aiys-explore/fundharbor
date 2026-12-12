import React, {useEffect, useId, useRef, useState} from 'react'
import * as AlertDialog from '@radix-ui/react-alert-dialog'
import {ChevronDown, FileSpreadsheet, Landmark, RefreshCw} from 'lucide-react'
import {account, english, explain, sample, useLanguage} from './i18n.jsx'
import './bank_match.css'

const T = (zh,en) => english() ? en : zh
const fields = {
  account:['账户','Account','银行账户','Account number'],
  day:['日期','Date','交易日期','记账日期','Transaction date'],
  currency:['币种','Currency','原币','CCY'],
  amount:['金额','Amount','交易金额','原币金额'],
  inflow:['收入','Inflow','收款','贷方发生额'],
  outflow:['支出','Outflow','付款','借方发生额'],
  reference:['引用','Reference','流水号','交易编号','Ref'],
  balance:['期末余额','Closing balance','月末余额']
}
const labels = {
  pending:['待复核','In review'], approved:['已核签','Signed'], returned:['已退回','Returned'],
  open:['未达','Outstanding'], reversal:['冲销分录','Reversal'], reversing:['申请冲销','Reversal pending'],
  reversed:['已冲销','Reversed'], cleared:['此前已核销','Previously cleared'], zero:['原币零额','Zero original']
}
const label = key => T(...labels[key])
const voucher = e => 'JE-'+String(e.seq).padStart(6,'0')+' / '+e.line
const entity = a => a.book ? a.entity+' · '+a.book : T('FH 运营账','FH operations')
function cash(n) {
  if (!Number.isSafeInteger(n)) return '—'
  const digits = String(Math.abs(n)).padStart(3,'0')
  return (n<0?'−':'')+digits.slice(0,-2).replace(/\B(?=(\d{3})+(?!\d))/g,',')+'.'+digits.slice(-2)
}
function readFile(file) {
  if (!file?.size || file.size>10000000) throw Error(T('请选择不超过 10 MB 的文件','Choose a file up to 10 MB'))
  return new Promise((resolve,reject)=>{
    const reader = new FileReader()
    reader.onload = ()=>resolve({filename:file.name,file:String(reader.result).split(',')[1]})
    reader.onerror = reader.onabort = ()=>reject(Error(T('文件读取失败','Could not read file')))
    reader.readAsDataURL(file)
  })
}

export default function BankMatch({u,request,month,demo,say,ui}) {
  useLanguage()
  if (u?.admin || !['prepare','review','read'].includes(u?.role) ||
      (u.scope && !['ledger','all'].includes(u.scope))) return null
  const identity = JSON.stringify([u.id,u.fund,u.role,u.duty,u.scope,month])
  return <Panel key={identity} {...{u,request,month,demo,say,ui}}/>
}

function Panel({u,request,month,demo,say,ui}) {
  const {B,Note} = ui
  const prepare = u.role==='prepare'
  const [open,setOpen] = useState(false)
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const [catalog,setCatalog] = useState(null)
  const [mode,setMode] = useState(prepare?'new':'history')
  const [report,setReport] = useState(null)
  const [input,setInput] = useState(null)
  const [choices,setChoices] = useState({})
  const [note,setNote] = useState('')
  const [ack,setAck] = useState(false)
  const region = useId()
  const lock = useRef(false)
  const live = useRef(true)
  useEffect(()=>{live.current=true;return ()=>{live.current=false}},[])

  async function run(fn) {
    if (lock.current) return
    lock.current=true
    setBusy(true)
    setError('')
    try { await fn() }
    catch(e) {
      if(live.current) {
        setError(e.message)
        if(e.status===401) location.reload()
      }
    } finally {
      lock.current=false
      if(live.current) setBusy(false)
    }
  }
  function reset(next, data=null) {
    setMode(next)
    setReport(data)
    setInput(null)
    setChoices({})
    setNote('')
    setAck(false)
    setError('')
  }
  async function refresh() {
    setCatalog(await request('bank_overview',{month}))
    reset(mode)
  }
  function toggle() {
    setOpen(!open)
    if(!open && !catalog) return run(refresh)
  }
  async function preview(p) {
    const trial = await request('bank_preview',p)
    setInput(p)
    setReport(trial)
    setChoices(Object.fromEntries(trial.rows.filter(r=>!r.candidates.length).map(r=>[r.key,''])))
  }
  function finish(data, message) {
    reset('history',data)
    setCatalog(c=>({...c,batches:[data,...c.batches.filter(b=>b.id!==data.id)]}))
    if(live.current) say?.(message)
  }
  const submit = ()=>run(async()=>{
    const data = await request('bank_submit',{...input,choices,signature:report.signature,note:note.trim()})
    finish(data,T('已提交独立复核','Submitted for independent review'))
  })
  const review = accept=>run(async()=>{
    const data = await request('bank_review',{id:report.id,signature:report.signature,accept,note:note.trim(),ack})
    finish(data,accept?T('对账记录已核签','Reconciliation signed'):T('已退回经办','Returned to preparer'))
  })
  return <section className="bank-match">
    <div className="flex apart">
      <button type="button" className="bm-toggle" data-bank="toggle" aria-expanded={open}
        aria-controls={region} disabled={busy} onClick={toggle}>
        <Landmark size={17}/>{T('银行对账','Bank reconciliation')}<small>{month}</small><ChevronDown size={16}/>
      </button>
      {open && <div className="flex">
        {prepare && <B i={FileSpreadsheet} disabled={busy} data-bank="template"
          onClick={()=>run(()=>request('bank_template',{month,lang:english()?'en':'zh'}))}>
          {T('下载样表','Download template')}</B>}
        <B kind="plain" i={RefreshCw} disabled={busy || !!input} onClick={()=>run(refresh)}>
          {T('刷新','Refresh')}</B>
      </div>}
    </div>
    <div id={region} hidden={!open} aria-busy={busy}>
      {catalog && <fieldset disabled={busy}>
        {prepare && <div className="tabs">
          <button type="button" aria-pressed={mode==='new'} onClick={()=>mode!=='new' && reset('new')}>
            {T('导入流水','Import statement')}</button>
          <button type="button" aria-pressed={mode==='history'} onClick={()=>mode!=='history' && reset('history')}>
            {T('对账记录','Batches')} · {catalog.batches.length}</button>
        </div>}
        {mode==='new' && <div hidden={!!input}><ImportForm {...{catalog,month,demo,ui,run,request,preview}}/></div>}
        {mode==='history' && !report && <History {...{catalog,demo,ui}}
          choose={id=>run(async()=>reset('history',await request('bank_detail',{id})))}/>}
        {report && <>
          <div className="flex apart bm-caption">
            <B kind="link" onClick={()=>reset(mode)}>{input?T('重新选择','Change inputs'):T('返回记录','Back to batches')}</B>
            {!input && u.role!=='read' && <B i={FileSpreadsheet} data-bank="excel"
              onClick={()=>run(()=>request('bank_excel',{id:report.id,signature:report.signature}))}>
              {T('导出对账底稿','Export workpaper')}</B>}
          </div>
          <Report key={report.id || report.signature}
            {...{report,u,ui,demo,choices,setChoices,note,setNote,ack,setAck,submit,review,busy}}/>
        </>}
      </fieldset>}
      {busy && <small role="status">{T('正在处理…','Working…')}</small>}
      {error && <Note bad>{explain(error)}</Note>}
    </div>
  </section>
}

function History({catalog,demo,ui,choose}) {
  const {Table,B} = ui
  if (!catalog.batches.length) return <p>{T('本月暂无对账记录。可切换总账月份查询。','No batches for this month. Select another ledger month.')}</p>
  return <div className="bm-scroll"><Table head={[T('批次','Batch'),T('提交时间','Submitted'),
    T('经办','Preparer'),T('复核','Reviewer'),T('状态','Status')]}>
    {catalog.batches.map(b=><tr key={b.id}>
      <td><B kind="link" data-bank="detail" onClick={()=>choose(b.id)}>{b.id.slice(0,8)}</B></td>
      <td>{b.created.slice(0,19).replace('T',' ')}</td><td>{sample(b.makerName,demo)}</td>
      <td>{sample(b.reviewerName,demo) || '—'}</td><td>{label(b.status)}</td>
    </tr>)}
  </Table></div>
}

function ImportForm({catalog,month,demo,ui,request,run,preview}) {
  const {B,Table,Note} = ui
  const [aliases,setAliases] = useState({})
  const [file,setFile] = useState(null)
  const [headers,setHeaders] = useState([])
  const [mapping,setMapping] = useState({})
  const [split,setSplit] = useState(false)
  if (!catalog.accounts.length) return <Note>{T(
    '截至本月没有已过账现金科目。请先在总账核对科目分类和过账状态。',
    'No posted cash accounts through this month. Check classifications and posting status in the ledger.')}</Note>
  const accounts = catalog.accounts.filter(a=>Object.hasOwn(aliases,a.id)).map(a=>({id:a.id,alias:aliases[a.id].trim()}))
  const keys = ['account','day','currency',...(split?['inflow','outflow']:['amount']),'reference','balance']
  const columns = Object.fromEntries(keys.filter(k=>mapping[k]).map(k=>[k,mapping[k]]))
  const ready = file && accounts.length>0 && accounts.length<=50 && accounts.every(a=>a.alias)
    && keys.every(k=>k==='balance' || columns[k]) && new Set(Object.values(columns)).size===Object.keys(columns).length

  function read(e) {
    const upload = e.target.files[0]
    setFile(null)
    setHeaders([])
    setMapping({})
    if (!upload) return
    return run(async()=>{
      const source = await readFile(upload)
      const {headers} = await request('bank_columns',source)
      const found = Object.fromEntries(Object.entries(fields).map(([key,labels])=>[
        key, headers.find(x=>labels.some(l=>l.toLowerCase()===x.toLowerCase())) || ''
      ]))
      setFile(source)
      setHeaders(headers)
      setMapping(found)
      setSplit(!found.amount && !!found.inflow && !!found.outflow)
    })
  }
  return <>
    <p>{T('勾选已过账现金科目，填入文件中的账户名称或账号。同一币种下名称须唯一。',
      'Select posted cash accounts. Enter the statement account name or number, unique within each currency.')}</p>
    <div className="bm-scroll"><Table head={[T('主体与科目','Entity and cash account'),T('原科目','JE code'),
      T('原币','Currency'),T('当月行数','Lines'),T('账面期末','Book balance'),T('流水账户','Statement account')]}>
      {catalog.accounts.map(a=>{
        const checked = Object.hasOwn(aliases,a.id)
        const name = entity(a)+' · '+account(a.account,demo)
        return <tr key={a.id}>
          <td><label className="tick"><input data-bank="account" type="checkbox" checked={checked}
            onChange={e=>{
              const next={...aliases}
              if(e.target.checked) next[a.id]=a.code || a.account
              else delete next[a.id]
              setAliases(next)
            }}/>{name}</label></td>
          <td>{a.code || '—'}</td><td>{a.currency}</td><td>{a.count}</td><td className="bm-money">{cash(a.closing)}</td>
          <td>{checked && <input data-bank="alias" aria-label={T('流水账户','Statement account')+' '+name+' '+a.code+' '+a.currency}
            value={aliases[a.id]} maxLength={128} onChange={e=>setAliases({...aliases,[a.id]:e.target.value})}/>}</td>
        </tr>
      })}
    </Table></div>
    <label className="bm-file">{T('选择本机文件','Choose local file')}
      <input type="file" data-bank="file" accept=".csv,.xlsx" onChange={read}/>
    </label>
    <small>{T('CSV 或单表 XLSX，首行为列名，最多 10 MB、1,000 行。收入正、支出负，或分列填写正数。每户期末余额只填一次。',
      'CSV or one-sheet XLSX with headers, up to 10 MB and 1,000 rows. Use signed amounts or separate positive inflows and outflows. Enter one closing balance per account.')}</small>
    {file && <>
      <div className="flex bm-caption">
        <strong>{T('核对列名','Map columns')}</strong>
        <label className="tick"><input type="checkbox" checked={split} onChange={e=>setSplit(e.target.checked)}/>
          {T('收入、支出分列','Separate inflows and outflows')}</label>
      </div>
      <div className="bm-columns">{keys.map(k=><label className="opt" key={k}>
        {T(...fields[k])}{k==='balance'?T('（可选）',' (optional)'):''}
        <select value={mapping[k]} onChange={e=>setMapping({...mapping,[k]:e.target.value})}>
          <option value="">{T('选择列','Choose column')}</option>
          {headers.map(h=><option key={h} value={h}>{h}</option>)}
        </select>
      </label>)}</div>
      <div className="flex bm-caption">
        <B kind="ink" data-bank="preview" disabled={!ready} onClick={()=>run(()=>preview({month,...file,columns,accounts}))}>
          {T('试算','Preview')}</B>
        <small>{T('已选账户','Accounts selected')} · {accounts.length} / 50</small>
      </div>
    </>}
  </>
}

function Amounts({data,ui,demo}) {
  const {Table} = ui
  return <>
    <div className="bm-scroll"><Table head={[T('账户与主体','Account and entity'),T('现金科目','Cash account'),
      T('原币','Currency'),T('期初','Opening'),T('账面期末','Book closing'),T('银行期末','Bank closing'),
      T('余额差','Difference')]}>
      {data.accounts.map(a=><tr key={a.id}>
        <td>{a.alias}<small>{entity(a)}</small></td>
        <td>{account(a.account,demo)}<small>{a.code}</small></td><td>{a.currency}</td>
        <td className="bm-money">{cash(a.opening)}</td><td className="bm-money">{cash(a.closing)}</td>
        <td className="bm-money">{a.bank==null?T('未提供','Missing'):cash(a.bank)}</td>
        <td className="bm-money" data-gap={a.difference!==0}>{cash(a.difference)}</td>
      </tr>)}
    </Table></div>
    <small>{T('余额差为银行期末减账面期末。账面仅含 FH 已过账原币行，借正贷负。',
      'Difference = bank closing less book closing. Only posted FH lines in original currency, debit positive.')}</small>
  </>
}

function PageTable({rows,head,render,ui}) {
  const {B,Table} = ui
  const [page,setPage] = useState(0)
  const size=40, total=Math.ceil(rows.length/size)
  const current=Math.max(0,Math.min(total-1,page))
  if (!rows.length) return null
  return <>
    <div className="bm-scroll" key={current}>
      <Table head={head}>{rows.slice(current*size,(current+1)*size).map(render)}</Table>
    </div>
    {total>1 && <div className="flex end">
      <B kind="plain" disabled={!current} onClick={()=>setPage(current-1)}>{T('上一页','Previous')}</B>
      <small>{current+1} / {total}</small>
      <B kind="plain" disabled={current+1===total} onClick={()=>setPage(current+1)}>{T('下一页','Next')}</B>
    </div>}
  </>
}

function Report({report:r,u,demo,ui,choices,setChoices,note,setNote,ack,setAck,submit,review,busy}) {
  const {B,Note} = ui
  const editing = !r.id
  const reviewing = r.status==='pending' && u.role==='review' && r.maker!==u.id
  const picks = editing?choices:Object.fromEntries(r.rows.map(row=>[row.key,row.selected]))
  const entries = new Map(r.entries.map(e=>[e.id,e]))
  const accounts = new Map(r.accounts.map(a=>[a.id,a]))
  const chosen = new Set(Object.values(picks).filter(Boolean))
  const missing = r.rows.filter(row=>picks[row.key]==='').length
  const undecided = r.rows.length - Object.keys(picks).length
  const outstanding = r.entries.filter(e=>e.state==='open' && !chosen.has(e.id))
  const gaps = missing>0 || outstanding.length>0 || r.accounts.some(a=>a.difference!==0)
  const exposure = [...chosen].reduce((n,id)=>n+Math.abs(entries.get(id).cny),0)
  const over = reviewing && u.limit!=null && r.exposure>u.limit
  const acct = id=>{
    const a=accounts.get(id)
    return (a.alias || entity(a)+' · '+(a.code || account(a.account,demo)))+' · '+a.currency
  }
  const describe = id=>{
    const e=entries.get(id)
    return [voucher(e),e.source,e.number].filter(Boolean).join(' · ')
  }
  return <>
    {!editing && <div className="bm-record">
      <strong>{label(r.status)} · {r.id.slice(0,8)}</strong>
      <small>{sample(r.makerName,demo)} · {r.created}
        {r.reviewerName && ' / '+sample(r.reviewerName,demo)+' · '+r.decided}</small>
      {r.note && <p>{T('经办说明','Preparer')} · {r.note}</p>}
      {r.reviewNote && <p>{T('复核说明','Reviewer')} · {r.reviewNote}</p>}
    </div>}
    {r.filename && <details className="bm-source">
      <summary>{r.filename}</summary>
      <small>SHA-256 · {r.sha256}</small>
      <small>{Object.entries(r.columns).map(([k,v])=>T(...fields[k])+' → '+v).join('  /  ')}</small>
    </details>}
    {r.stale && <Note bad>{T('账务已变化，请退回并重新试算。','Ledger changed. Return this batch for another preview.')}</Note>}
    {!!r.reversals?.length && <Note bad>{T('以下分录已冲销或正在申请冲销，请核查原核销记录。',
      'Reversal posted or pending. Check the original matches.')} {r.reversals.map(describe).join(', ')}</Note>}
    <Amounts data={r} {...{demo,ui}}/>
    <div className="flex apart bm-caption">
      <strong>{T('银行流水','Statement rows')} · {r.rows.length}</strong>
      <span>{T('已选','Selected')} {chosen.size}　{T('未匹配','Unmatched')} {missing}
        {editing && '　'+T('待选','Undecided')+' '+undecided}</span>
    </div>
    {editing && <small>{T('逐行确认同日同额的分录。唯一候选也须选择，无法确定时保留未匹配。',
      'Choose each same-day, same-amount entry, including single candidates. Leave uncertain rows unmatched.')}</small>}
    <PageTable ui={ui} rows={r.rows} head={[T('文件行与引用','Row and reference'),T('账户','Account'),
      T('日期','Date'),T('原币金额','Original'),T('候选','Candidates'),T('选定凭证 / 行','Voucher / line')]}
      render={row=>{
        const picked=picks[row.key], count=row.candidates.length
        return <tr key={row.key}>
          <td>#{row.row} {row.reference}</td><td>{acct(row.accountId)}</td>
          <td>{row.day}</td><td className="bm-money">{cash(row.amount)}</td>
          <td data-gap={count!==1}>{count>1?T('多笔','Multiple')+' · '+count:count}</td>
          <td>{editing && count>0?
            <select data-bank={'row-'+row.row} aria-label={T('文件行','File row')+' '+row.row}
              value={picked===undefined?'?':picked}
              onChange={e=>setChoices({...choices,[row.key]:e.target.value})}>
              <option value="?" disabled>{T('请选择','Select')}</option>
              <option value="">{T('保留未匹配','Leave unmatched')}</option>
              {row.candidates.map(id=><option key={id} value={id} disabled={chosen.has(id)&&id!==picked}>
                {describe(id)}</option>)}
            </select>:
            <span data-gap={!picked}>{picked?describe(picked):T('未匹配','Unmatched')}</span>}
            {picked && <small className="bm-money">CNY {cash(entries.get(picked).cny)}</small>}
            {!editing && count>1 && <details><summary>{T('查看候选','All candidates')}</summary>
              {row.candidates.map(id=><small key={id}>{describe(id)}</small>)}</details>}
          </td>
        </tr>
      }}/>
    <div className="flex apart bm-caption">
      <strong>{T('总账分录','Posted ledger lines')} · {r.entries.length}</strong>
      <span data-gap={!!outstanding.length}>{T('未达','Outstanding')} {outstanding.length}</span>
    </div>
    <PageTable ui={ui} rows={[...outstanding,...r.entries.filter(e=>e.state!=='open'||chosen.has(e.id))]}
      head={[T('凭证 / 行','Voucher / line'),T('账户','Account'),T('日期','Date'),T('原币金额','Original'),'CNY',T('状态','Status')]}
      render={e=><tr key={e.id}>
        <td>{voucher(e)}<small>{[e.source,e.number].filter(Boolean).join(' · ')}</small></td>
        <td>{acct(e.accountId)}</td><td>{e.day}</td><td className="bm-money">{cash(e.amount)}</td><td className="bm-money">{cash(e.cny)}</td>
        <td data-gap={e.state==='open'&&!chosen.has(e.id)}>{chosen.has(e.id)?T('已选','Selected'):label(e.state)}</td>
      </tr>}/>
    <div className="flex apart bm-caption">
      <strong>{T('选定分录人民币绝对额合计','Gross value selected')} · CNY {cash(exposure)}</strong>
    </div>
    {gaps && <Note>{T('未达、未匹配、余额差或缺失余额会保留。核签只核销选定行。',
      'Outstanding entries, unmatched rows and missing or different balances stay open. Signing clears only selected lines.')}</Note>}
    {over && <Note bad>{T('超过当前复核额度。','This exceeds your current review limit.')}</Note>}
    {(editing||reviewing) && <label className="opt bm-caption">
      {editing ? (gaps?T('差异说明（必填）','Explanation of open items (required)'):T('经办说明','Preparer note')):
        T('复核意见（退回必填）','Review note (required for return)')}
      <textarea data-bank="note" rows={2} maxLength={500} value={note} onChange={e=>setNote(e.target.value)}/>
    </label>}
    {editing && <B kind="ink" data-bank="submit" disabled={!!undecided || (gaps&&!note.trim())}
      onClick={submit}>{!chosen.size && !undecided?T('仅提交差异','Submit differences only'):T('提交复核','Submit for review')}</B>}
    {reviewing && <>
      {r.gaps && <label className="tick bm-caption">
        <input type="checkbox" data-bank="ack" checked={ack} onChange={e=>setAck(e.target.checked)}/>
        {T('已核对差异并保留未处理项','I checked the differences and will keep unresolved items open')}
      </label>}
      <div className="flex">
        <B disabled={over || !note.trim()} data-bank="return" onClick={()=>review(false)}>{T('退回','Return')}</B>
        <AlertDialog.Root>
          <AlertDialog.Trigger asChild>
            <B kind="ink" disabled={busy || over || r.stale || (r.gaps&&!ack)}>{T('核签','Sign off')}</B>
          </AlertDialog.Trigger>
          <AlertDialog.Portal>
            <AlertDialog.Overlay className="veil"/>
            <AlertDialog.Content className="confirm">
              <AlertDialog.Title>{chosen.size?T('确认核销选定行','Confirm selected matches'):T('仅确认差异','Confirm differences only')}</AlertDialog.Title>
              <AlertDialog.Description>
                {r.month} · {chosen.size} {T('笔','matches')} · CNY {cash(r.exposure)}{' · '}
                {chosen.size?T('核签后来源和分录不能再次核销。','Signed sources and ledger lines cannot be cleared again.'):
                  T('本次保留全部差异，不核销流水或分录。','All differences remain open. No rows will be cleared.')}
              </AlertDialog.Description>
              <div className="flex end">
                <AlertDialog.Cancel asChild><B>{T('取消','Cancel')}</B></AlertDialog.Cancel>
                <AlertDialog.Action asChild><B data-bank="approve" kind="ink"
                  disabled={busy || over || r.stale || (r.gaps&&!ack)}
                  onClick={()=>review(true)}>{T('确认核签','Confirm sign-off')}</B></AlertDialog.Action>
              </div>
            </AlertDialog.Content>
          </AlertDialog.Portal>
        </AlertDialog.Root>
      </div>
    </>}
  </>
}
