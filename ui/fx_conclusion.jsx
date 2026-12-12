import React,{useState} from 'react'
import {account,english,explain,sample} from './i18n.jsx'
const T=(zh,en)=>english()?en:zh

export default function FxConclusion({u,record,request,demo,say,ui,after,refresh,amount}) {
  const {B,Note,Table}=ui
  const [reason,edit]=useState('')
  const [intent,choose]=useState(null)
  const [busy,wait]=useState(false)
  const [error,show]=useState('')
  const r=record
  const canReview=r.status==='pending' && u.role==='review' && u.id!==r.maker
  const labels={
    pending:T('待复核','In review'),
    approved:T('已核准','Approved'),
    returned:T('已退回','Returned')
  }
  async function sign(){
    if(busy||intent===null)return
    wait(true)
    show('')
    try{
      await request('basis_decide',{id:r.id,signature:r.signature,accept:intent,note:intent?'':reason.trim()})
      choose(null)
      say(intent?T('无汇差核对已核准','No FX adjustment approved'):T('核对已退回','Review returned'))
      await refresh()
      await after?.()
    }catch(e){show(e.message)}
    finally{wait(false)}
  }
  return <details className="basis-import" open={canReview||undefined}>
    <summary>{T('无汇差核对','No FX adjustment')} · {r.number} · {labels[r.status]}
      {!r.current && T(' · 余额已更新',' · Balances changed')}</summary>
    <p>{r.day} · {r.basis.eventDate&&T('业务日 · ','Event date · ')}{sample(r.author,demo)}{r.checker?' → '+sample(r.checker,demo):''} · {r.basis.source}</p>
    {r.note && <Note>{r.note}</Note>}
    <Table head={[T('科目','Account'),T('原币','Original'),'CNY',T('汇率或排除依据','Rate or exclusion'),T('汇差','FX effect')]}>
      {r.basis.rows.map(row=>{
        const b=r.basis.evidence[row.key]
        return <tr key={row.key}>
          <td>{b.code} · {account(b.account,demo)}</td>
          <td>{b.currency} {amount(b.native)}</td>
          <td>{amount(b.cny)}</td>
          <td>{row.monetary?row.rate:row.reasons}</td>
          <td>{row.monetary?'0.00':'—'}</td>
        </tr>
      })}
    </Table>
    <small>{T('只保留签核记录，不生成凭证。','The review is recorded without a journal.')}</small>
    {canReview && (intent===null ? <div className="basis-actions">
      <B disabled={busy} onClick={()=>choose(false)}>{T('退回','Return')}</B>
      <B kind="ink" disabled={!r.current||busy} onClick={()=>choose(true)}>{T('核准无汇差','Approve no adjustment')}</B>
    </div> : <>
      {intent?<Note>{T('已复核原币、汇率、余额和所有排除依据。','I checked currencies, rates, balances and exclusions.')}</Note>:
        <label>{T('退回原因','Reason for return')}<input maxLength={200} value={reason} onChange={e=>edit(e.target.value)}/></label>}
      <div className="basis-actions">
        <B disabled={busy} onClick={()=>choose(null)}>{T('取消','Cancel')}</B>
        <B kind="ink" disabled={busy||(!intent&&!reason.trim())} onClick={sign}>{intent?T('确认核准','Confirm approval'):T('确认退回','Confirm return')}</B>
      </div>
    </>)}
    {error && <Note bad>{explain(error)}</Note>}
  </details>
}
