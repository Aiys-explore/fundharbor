import React, {useEffect, useId, useRef, useState} from 'react'
import {english, explain, sample, useLanguage} from './i18n.jsx'
import './signing.css'

const T = (zh, en) => english() ? en : zh
const kinds = {
  contract:['已签主合同','Signed agreement'],
  addendum:['补充协议','Addendum'],
  kyc:['KYC 证明','KYC evidence']
}
const states = {
  pending:['待复核','Pending review'], approved:['已核准','Approved'], returned:['已退回','Returned']
}
const size = n => n < 1000 ? n+' B' : n < 1000000 ? (n/1000).toFixed(1)+' KB' : (n/1000000).toFixed(2)+' MB'
const label = row => T(...kinds[row.kind])+(row.kind==='contract'?'':' · '+row.series)+' · V'+row.version
const identity = (u, month) => JSON.stringify([u.id,u.fund,u.role,u.duty,u.scope,u.limit,month])

export default function Signing({u,request,month,demo,say,ui}) {
  useLanguage()
  if (!u?.fund || u.admin || !['prepare','review','read'].includes(u.role) ||
      (u.scope && !['all','investor'].includes(u.scope))) return null
  return <Panel key={identity(u,month)} {...{u,request,demo,say,ui}}/>
}

function Panel(props) {
  const [open,setOpen] = useState(false)
  const id = useId()
  return <section className="fh-signing">
    <button type="button" className="sg-toggle" aria-expanded={open} aria-controls={id} onClick={()=>setOpen(!open)}>
      <span>{T('LP 签约与 KYC 归档','LP agreements & KYC archive')}</span>
      <span aria-hidden="true">{open?'−':'+'}</span>
    </button>
    <div id={id} hidden={!open}>{open && <Archive {...props}/>}</div>
  </section>
}

function Archive({u,request,demo,say,ui}) {
  const {B,Note} = ui
  const [data,setData] = useState(null)
  const [interest,select] = useState('')
  const [editing,edit] = useState(null)
  const [busy,setBusy] = useState(false)
  const [error,fail] = useState('')
  const live = useRef(true)
  const lock = useRef(false)
  const prepare = u.role==='prepare'
  const read = u.role==='read'
  const contract = data?.contracts.find(c=>c.id===interest)
  const rows = data?.rows.filter(r=>r.interest===interest) || []
  const byId = new Map(rows.map(r=>[r.id,r]))
  const pending = new Map()
  for (const row of data?.rows || []) if (row.status==='pending')
    pending.set(row.interest,(pending.get(row.interest)||0)+1)

  async function refresh(preferred=interest) {
    const next = await request('signing_overview',{})
    if (!live.current) return
    const keep = next.contracts.some(c=>c.id===preferred)
    const reviewable = next.rows.find(r=>r.canReview)
    select(keep?preferred:reviewable?.interest||next.contracts[0]?.id||'')
    setData(next)
    edit(null)
  }
  async function run(fn) {
    if (lock.current) return
    lock.current=true
    setBusy(true)
    fail('')
    try { await fn() }
    catch (e) {
      if (!live.current) return
      if ([401,403,409].includes(e.status)) {setData(null);edit(null)}
      fail(e.message)
    } finally {
      lock.current=false
      if (live.current) setBusy(false)
    }
  }
  useEffect(()=>{
    live.current=true
    run(()=>refresh())
    return ()=>{live.current=false}
  },[])

  function perform(path,params,success) {
    return run(async()=>{
      await request(path,params)
      if (!live.current) return
      say?.(success)
      if (path!=='signing_download') {
        edit(null)
        setData(null)
        await refresh()
      }
    })
  }
  function change(id) {select(id);edit(null);fail('')}
  const name = c => [c.code,sample(c.name,demo)].filter(Boolean).join(' · ')
  return <div className="sg-body" aria-busy={busy}>
    <div className="sg-bar">
      {data?.contracts.length ? <label>{T('已核准 LP 合同','Approved LP agreement')}
        <select name="interest" value={interest} disabled={busy} onChange={e=>change(e.target.value)}>
          {data.contracts.map(c=><option key={c.id} value={c.id}>{name(c)}
            {pending.has(c.id)?' · '+pending.get(c.id)+T(' 待审',' pending'):''}</option>)}
        </select>
      </label> : <span>{busy?T('正在读取档案…','Loading archive…'):T('LP 合同目录','LP directory')}</span>}
      <div className="sg-actions">
        <B disabled={busy} onClick={()=>run(()=>refresh())}>{T('刷新','Refresh')}</B>
        {prepare && contract && !editing && <B kind="ink" disabled={busy} onClick={()=>edit({})}>
          {T('新增归档','New document')}</B>}
      </div>
    </div>
    {error && <Note bad>{explain(error)}</Note>}
    {data && !contract && <p>{T('请先录入并核准 LP 投资关系。','First approve an LP investment agreement.')}</p>}
    {contract && <>
      <div className="sg-context">
        <b>{name(contract)}</b>
        <span>{T('合同生效','Agreement effective')} {contract.effective}</span>
        <span>{T('最新核准','Current approvals')} {rows.filter(r=>r.current).length}</span>
        <span>{T('待审','Pending')} {pending.get(interest)||0}</span>
      </div>
      <small>{T('本页登记线下签署和 KYC 证明，不执行签章、身份认证或准入审批。',
                'This archive records offline signatures and KYC evidence. It does not sign, authenticate identity or grant clearance.')}</small>
      {read ? <small>{T('只读岗仅可查看档案目录。','Read-only access covers directory metadata only.')}</small> :
        <small>{T('原件由当前 Windows 用户的 DPAPI 加密。恢复依赖原电脑、用户配置和密钥，单独备份数据库无法保证恢复。',
          'DPAPI protects originals under the current Windows user. Recovery depends on the original PC, user profile and keys. A database backup alone may be insufficient.')}</small>}
      {editing && <Upload key={editing.id||'new'} {...{contract,rows,busy,ui,perform}} base={editing.id?editing:null}
        limit={data.maxBytes} today={data.today} cancel={()=>edit(null)}/>}
      {!editing && !rows.length && <p>{T('该合同尚无归档。','No documents for this agreement.')}</p>}
      {!editing && rows.map(row=><Record key={row.signature||row.id} {...{u,row,read,prepare,ui,busy,perform,demo}}
        today={data.today} previous={byId.get(row.previous)} replace={()=>edit(row)}/>)}
    </>}
  </div>
}

async function readOriginal(file,limit) {
  if (!file?.size || file.size>limit) throw Error('Choose a non-empty file up to 10 MB / 请选择不超过 10 MB 的非空原件')
  if (!globalThis.crypto?.subtle) throw Error('Local SHA-256 unavailable / 当前浏览器无法核验文件摘要')
  const bytes = new Uint8Array(await file.arrayBuffer())
  const hash = await crypto.subtle.digest('SHA-256',bytes)
  const sha256 = Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,'0')).join('')
  let value = ''
  for (let i=0;i<bytes.length;i+=32768) value+=String.fromCharCode(...bytes.subarray(i,i+32768))
  return {filename:file.name,mime:file.type,file:btoa(value),sha256}
}

function Upload({contract,rows,base,limit,today,busy,perform,cancel,ui}) {
  const {B,Note} = ui
  const [kind,setKind] = useState(base?.kind||'contract')
  const [series,setSeries] = useState(base?.series||'')
  const [file,setFile] = useState(null)
  const [error,fail] = useState('')
  const [reading,setReading] = useState(false)
  const sequence = useRef(0)
  const code = kind==='contract'?'MAIN':series.toUpperCase()
  const existing = !base && rows.find(r=>r.latest && r.kind===kind && r.series===code)
  async function choose(value) {
    const seq=++sequence.current
    setFile(null);fail('');setReading(!!value)
    if (!value) return
    try {
      const source=await readOriginal(value,limit)
      if (sequence.current===seq) setFile(source)
    } catch(e) {if (sequence.current===seq) fail(e.message)}
    finally {if (sequence.current===seq) setReading(false)}
  }
  function submit(e) {
    e.preventDefault()
    if (busy || existing || !file || reading) return
    const form = new FormData(e.currentTarget)
    perform('signing_submit',{...file,interest:contract.id,contractStamp:contract.stamp,kind,series:code,
      previous:base?.id||'',signed:form.get('signed'),parties:form.get('parties').trim(),
      effective:form.get('effective'),expires:form.get('expires')},T('原件已提交复核','Submitted for independent review'))
  }
  return <form className="sg-edit" onSubmit={submit}>
    <h3>{base?label(base)+' → V'+(base.version+1):T('新增归档','New document')}</h3>
    {base && <small>{T('引用上版','Previous version')} · {base.filename} · {base.id}
      <br/>{T('核准后更新归档版本，历次原件保留。','Approval updates the archive version and retains earlier originals.')}</small>}
    <div className="sg-grid">
      <label>{T('资料类型','Document type')}
        <select name="kind" value={kind} disabled={busy||!!base} onChange={e=>setKind(e.target.value)}>
          {Object.entries(kinds).map(([key,titles])=><option key={key} value={key}>{T(...titles)}</option>)}
        </select>
      </label>
      {kind!=='contract' && <label>{T('独立档号 · 勿填证件号','Series ID · no personal IDs')}
        <input name="series" value={series} onChange={e=>setSeries(e.target.value)} maxLength={40} required
          placeholder={kind==='kyc'?'KYC-01':'ADD-01'} disabled={busy||!!base} pattern="[A-Za-z0-9][A-Za-z0-9_\-]{0,39}"/>
      </label>}
      <label className="sg-span">{T('签署方或出具方','Signatories or issuer')}
        <input name="parties" maxLength={240} defaultValue={base?.parties||''} disabled={busy} required/></label>
      <label>{T('签署日或出具日','Signed or issued on')}
        <input name="signed" type="date" max={today} defaultValue={base?.signed||''} disabled={busy} required/></label>
      <label>{T('生效日','Effective from')}
        <input key={kind} name="effective" type="date" defaultValue={base?.effective||(kind==='contract'?contract.effective:'')}
          disabled={busy} required/></label>
      <label>{T('到期日 · 无固定期限可留空','Expiry · blank if open-ended')}
        <input name="expires" type="date" defaultValue={base?.expires||''} disabled={busy}/></label>
      <label className="sg-span">{T('原件 · 无宏 PDF、DOCX，或 PNG、JPEG 影像，最大 10 MB',
                                            'Original · macro-free PDF, DOCX, PNG or JPEG, up to 10 MB')}
        <input type="file" name="original" accept=".pdf,.docx,.jpg,.jpeg,.png" onChange={e=>choose(e.target.files?.[0])} disabled={busy} required/>
      </label>
    </div>
    {reading && <small role="status">{T('正在计算文件摘要…','Computing file digest…')}</small>}
    {file && <small>SHA-256 <code>{file.sha256}</code></small>}
    {error && <Note bad>{explain(error)}</Note>}
    {existing && <Note bad>{existing.status==='pending'?T('该档案正在复核。','Review in progress.'):
      T('档号已存在，请取消后从末版选择“新版本”。','Series already exists. Cancel and use New version on its latest entry.')}</Note>}
    <div className="sg-actions">
      <B disabled={busy} onClick={cancel}>{T('取消','Cancel')}</B>
      <button className="b ink" type="submit" disabled={busy||!!existing||!file||reading}>
        {T('提交复核','Submit for review')}</button>
    </div>
  </form>
}


function Record({u,row,previous,read,prepare,ui,busy,perform,demo,today,replace}) {
  const {B} = ui
  const [confirm,setConfirm] = useState(false)
  const [ack,setAck] = useState(false)
  const [note,setNote] = useState('')
  const ref = {id:row.id,signature:row.signature}
  function decide(accept) {
    perform('signing_review',{...ref,accept,note:note.trim()},
      accept?T('已核准归档','Archive approved'):T('已退回并保留记录','Returned with history retained'))
  }
  function download() {
    setConfirm(false)
    perform('signing_download',ref,T('已请求下载，操作已记录','Download requested and logged'))
  }
  function reset() {setConfirm(false);setAck(false);setNote('')}
  const dates = row.effective+' — '+(row.expires||T('无固定期限','Open-ended'))
  return <details className="sg-record" onToggle={e=>{if (!e.currentTarget.open) reset()}}>
    <summary>
      <span>
        <b>{label(row)}</b>
        <small>{dates}{row.expired?T(' · 已到期',' · Expired'):row.effective>today?T(' · 尚未生效',' · Future'):''}</small>
      </span>
      <span className="sg-state">
        {row.status==='approved' && <small>{row.current?T('最新核准','Current approval'):T('历史版本','Superseded')}</small>}
        <span className={'tag '+(row.status==='approved'?'ok':row.status==='returned'?'off':'')}>
          <i/>{T(...states[row.status])}
        </span>
      </span>
    </summary>
    <div className="sg-detail">
      <dl>
        {!read && <><dt>{T('文件名','Filename')}</dt><dd>{row.filename}</dd>
          <dt>{T('签署方或出具方','Signatories or issuer')}</dt><dd>{row.parties}</dd></>}
        <dt>{T('签署或出具','Signed or issued')}</dt><dd>{row.signed}</dd>
        <dt>{T('档案编号','Archive ID')}</dt><dd>{row.id}</dd>
        {previous && <><dt>{T('引用上版','Previous version')}</dt><dd>V{previous.version} · {row.previous}</dd></>}
        <dt>SHA-256</dt><dd><code>{row.sha256}</code> · {size(row.size)}</dd>
        <dt>{T('经办提交','Submitted')}</dt><dd>{!read && sample(row.makerName,demo)} {row.created}
          {row.duty && <small>{T('临时授权','Delegation')} · {row.duty}</small>}</dd>
        {row.decided && <><dt>{T('复核决定','Reviewed')}</dt><dd>{!read && sample(row.reviewerName,demo)} {row.decided}
          {row.reviewDuty && <small>{T('临时授权','Delegation')} · {row.reviewDuty}</small>}</dd></>}
        {row.note && <><dt>{T('复核意见','Review note')}</dt><dd>{row.note}</dd></>}
      </dl>
      {prepare && row.latest && row.status!=='pending' &&
        <B disabled={busy} onClick={replace}>{T('新版本','New version')}</B>}
      {u.role==='review' && !row.canDownload && row.status!=='returned' &&
        <small>{row.maker===u.id?T('经办人不可自行复核或下载。','The preparer cannot review or download this original.'):
          T('认缴额超过当前授权上限。','Commitment exceeds your delegated limit.')}</small>}
      {row.canDownload && (confirm?<div className="sg-confirm">
        <span>{T('下载后为本地明文，服务端会记录本次提取。请妥善保管。',
                  'This download creates a local plaintext copy. Retrieval is logged. Store it securely.')}</span>
        <div className="sg-actions">
          <B disabled={busy} onClick={()=>setConfirm(false)}>{T('取消','Cancel')}</B>
          <B kind="ink" disabled={busy} onClick={download}>{T('确认下载','Confirm download')}</B>
        </div>
      </div>:<B disabled={busy} onClick={()=>setConfirm(true)}>{T('下载原件','Download original')}</B>)}
      {row.canReview && <div className="sg-review">
        <label>{T('复核意见 · 退回必填','Review note · required for return')}
          <input name="note" value={note} onChange={e=>setNote(e.target.value)} disabled={busy} maxLength={500}/>
        </label>
        <label className="sg-check">
          <input type="checkbox" checked={ack} disabled={busy} onChange={e=>setAck(e.target.checked)}/>
          {T('已核对合同归属、原件、日期和版本。','I checked the agreement, original, dates and version.')}
        </label>
        <div className="sg-actions">
          <B disabled={busy||!note.trim()} onClick={()=>decide(false)}>{T('退回','Return')}</B>
          <B kind="ink" disabled={busy||!ack} onClick={()=>decide(true)}>{T('核准归档','Approve archive')}</B>
        </div>
      </div>}
    </div>
  </details>
}
