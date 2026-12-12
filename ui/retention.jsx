import React from 'react'
import {english} from './i18n.jsx'

const T=(zh,en)=>english()?en:zh
export const payable=r=>r.payableNow??r.remaining
export const capacity=(r,t)=>['hold_release','hold_return'].includes(t)?r.sourceHeld:t==='payout'?payable(r):r.recoverable
const percent=x=>(x/100).toFixed(2)+'%'

export function HoldTerms({terms}){
 if(!terms?.holdPct)return null
 return <small className="deal-line">{T('按所提 Carry 留存 ','Hold ')}{percent(terms.holdPct)}
  {T('，最早可于 ',' of Carry. Release on or after ')}{terms.releaseAfter}{T('申请解付。',' after approval.')}</small>
}

export function HoldQuote({v,ui}){
 if(!v.carryHeld)return null
 const {cash,Table}=ui
 return <div className="deal-schedule hold-quote">
  <div className="deal-line"><b>{T('决议日可付金额','Available at declaration')}</b>
   <b>{cash(v.amount-v.carryHeld)} · {T('合同留存','Held back')} {cash(v.carryHeld)}</b></div>
  <Table head={[T('获配账户','Agreement'),T('获配总额','Entitlement'),T('合同留存','Held back'),T('决议日可付','Available at declaration')]}>
   {v.rows.filter(r=>r.carryHeld).map(r=><tr key={r.interest}><td data-label={T('获配账户','Agreement')}>{r.code}</td><td data-label={T('获配总额','Entitlement')}>{cash(r.due)}</td><td data-label={T('合同留存','Held back')}>{cash(r.carryHeld)}</td><td data-label={T('决议日可付','Available at declaration')}>{cash(r.due-r.carryHeld)}</td></tr>)}
  </Table>
  {v.rows.filter(r=>r.heldFrom).map(r=><small key={r.interest}>{r.code} · {percent(r.holdPct)} · {cash(r.heldFrom)} · {T('最早解付 ','Earliest release ')}{r.releaseAfter}</small>)}
 </div>
}

export function HoldRegister({s,ui,prepare,start}){
 if(!s.retention)return null
 const {B,Table,cash}=ui
 const shifted=s.retention.rows.some(x=>x.transferred)
 const head=[T('批次 / 归属','Batch / source'),T('原留存','Held'),T('累计解付','Released'),T('未解付','Outstanding'),T('最早解付','Earliest release'),T('状态','Status')]
 if(shifted)head.push(T('转付 LP','Redirected to LP'))
 return <section className="je-desk"><div className="je-inner hold-quote hold-book">
  <div className="linehead"><h3>{T('Carry 留存台账','Carry holdbacks')}</h3><b>{T('未解付 ','Outstanding ')}{cash(s.retention.total)}</b></div>
  <p>{T('留存款计入应付。达到合同日期后，经复核过账，可解付给 GP 或依约转付来源 LP。实际付款另行登记。','Holdbacks remain liabilities. On or after the agreed date, approve a release to the GP or a contractual redirection to the source LP. Record the actual payment separately.')}</p>
  <Table head={head}>
   {s.distributions.flatMap(b=>b.rows.filter(r=>r.heldFrom>0).map(r=>{
    const gp=b.rows.find(x=>x.interest===r.gp)
    const status=!r.sourceHeld?r.transferred?T('已结清','Settled'):T('已解付','Released'):s.asof<r.releaseAfter?T('未到期','Not due'):prepare?
      <B kind="link" onClick={()=>start('hold_release',{interest:r.interest,distribution:b.id,amount:(r.sourceHeld/100).toFixed(2)})}>{T('申请解付','Request release')}</B>:T('已到期','Eligible')
    const values=[<span>{b.number}<small>{r.code} → {gp?.code}</small></span>,cash(r.heldFrom),cash(r.heldFrom-r.sourceHeld-(r.transferred||0)),cash(r.sourceHeld),r.releaseAfter,status]
    if(shifted)values.push(cash(r.transferred||0))
    return <tr key={b.id+r.interest}>{values.map((v,i)=><td key={i} data-label={head[i]}>{v}</td>)}</tr>
   }))}
  </Table>
 </div></section>
}

export function HoldInput({s,data,t,ui}){
 const {Note,cash}=ui
 if(t==='terms'||t==='deal_terms')return <small className="op-wide">{T('合同约定留存时，同时填写比例和最早解付日。比例按该 LP 产生的 Carry 计算。','For a contractual holdback enter both a rate and the earliest release date. The rate applies to Carry from this LP.')}</small>
 if(!['hold_release','hold_return','payout','clawback'].includes(t))return null
 const batch=s.distributions.find(b=>b.id===data.distribution)
 const r=batch?.rows.find(x=>x.interest===data.interest)
 if(!r||batch.heldBalance==null)return null
 const heading=t==='hold_return'?T('可转付上限','Held for this LP'):t==='hold_release'?T('待解付','Awaiting release'):t==='payout'?T('当前可付','Available now'):T('实付可回拨','Paid and recoverable')
 return <Note>{r.code} · {heading} {cash(capacity(r,t)??0)} {t==='hold_release'&&(' → '+batch.rows.find(x=>x.interest===r.gp)?.code+' · '+T('最早解付 ','Earliest release ')+r.releaseAfter)}
  {t==='hold_return'&&(' · '+batch.rows.find(x=>x.interest===r.gp)?.code+' → '+r.code+' · '+T('最早转付 ','Earliest redirection ')+r.releaseAfter)}
  {t==='payout'&&r.retained>0&&(' · '+T('仍留存 ','Still held ')+cash(r.retained))}</Note>
}

export function CarryReview({s,ui,canExport}){
 const review=s.carryReview
 if(!review)return null
 const {Table,cash}=ui
 const {rows,trace,totals,issues}=review
 const money=n=>n==null?T('待核','Unverified'):cash(n)
 const cards=[
   ['whole',T('整基金情景','Whole-fund scenario')],['projected',T('逐项目情景','Deal scenario')],
   ['excess',T('已宣告超额','Declared excess')],['paidRisk',T('已付超额','Paid above scenario')]]
 const check=[
   ['whole',T('整基金','Whole fund')],['declared',T('累计宣告','Declared')],['refunded',T('已退回及转付','Recovered or redirected')],
   ['excess',T('已宣告超额','Declared excess')],['paid',T('净实付','Net paid')],['paidRisk',T('已付超额','Paid above scenario')]]
 const provision=[['residual',T('剩余估算','Remaining target')],['projected',T('逐项目情景','Deal scenario')],
   ['held',T('当前留存','Held')],['heldRisk',T('超额中的留存','Held within excess')]]
 const line=[['funded',T('累计实缴','Paid in')],['gross',T('毛分配','Gross')],['principal',T('返本','Capital')],
   ['preferred',T('优先回报','Preference')],['catchup',T('追补','Catch-up')],['residual',T('剩余基数','Residual base')],['carry','Carry']]
 function table(cols,replay=false){
   const label=replay?T('来源 / 日期','Source / date'):T('合同 / GP','Agreement / GP')
   const body=replay?trace:[...rows,{...totals,code:T('合计','Total')}]
   return <div className="hold-quote"><Table head={[label,...cols.map(x=>x[1])]}>
    {body.map((x,i)=><tr key={i}>
     <td data-label={label}><span>{x.code}
      {replay?<small>{x.day} · {x.batch==='Residual'?T('期末假设清算','Residual'):x.batch}</small>:
      x.fundGP&&<small>{x.fundGP}{x.mixed?' / '+x.gp.join(', '):''}</small>}</span></td>
     {cols.map(([k,l])=><td key={k} data-label={l} className={k==='paidRisk'&&x[k]>0?'risk':undefined}>{money(x[k])}</td>)}
    </tr>)}
   </Table></div>
 }
 return <details className="carry-review">
  <summary>{T('逐户回拨复核','Clawback review by LP')} · {review.asof} · {T('假设清算','Hypothetical liquidation')}</summary>
  <p>{T('逐户以各次决议日毛分配和期末剩余价值，按截止日的整基金条款重算。超额取各户正差，不跨户抵销。仅作测算，未计税费、利息或法定上限，不会自动追索或入账。','Replay each LP’s gross awards by declaration date and the remaining value at cutoff under the fund agreement. Positive excess is measured separately for each LP. No tax, interest or legal caps are applied. This creates no claim or posting.')}</p>
  {issues.map((x,i)=><p role="status" key={i}>{x.split(' / ')[english()?0:1]||x}</p>)}
  {totals&&<>
   <div className="carry-cards">{cards.map(([k,l])=><div key={k}><small>{l}</small><b>{money(totals[k])}</b></div>)}</div>
   <h3>{T('已宣告与已付 · CNY','Declared and paid · CNY')}</h3>
   <p>{T('累计宣告扣除已收回款及已转付 LP 的留存后，再与整基金情景相比。已付超额只看 GP 实收净额。','Compare declarations net of recoveries and holdbacks redirected to LPs with the scenario. Paid exposure uses net GP cash only.')}</p>
   {table(check)}
   <h3>{T('项目剩余估算与留存','Residual estimate and holdbacks')}</h3>
   <p>{T('逐项目情景等于净宣告额加剩余估算。超额中的留存取该户留存与已宣告超额中的较小值。','The deal scenario adds remaining Carry to net declarations. Held within excess is the smaller of the holdback and the LP’s declared excess.')}</p>
   {table(provision)}
   {trace.length>0&&<details><summary>{T('整基金分配重算明细','Whole-fund replay detail')}</summary>{table(line,true)}</details>}
   {canExport&&<small>{T('在「业绩报表」中导出 Excel，可查看逐户测算、逐次分配和计算依据。','The performance workbook includes LP comparisons, dated awards and methodology.')}</small>}
  </>}
 </details>
}
