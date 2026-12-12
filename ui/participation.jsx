import React from 'react'
import {english,sample} from './i18n.jsx'
import {TierSchedule,hasBreakdown,memberKey,DealRows,poolName} from './deals.jsx'
const L=s=>s?.split('|')[english()?1:0]??s
const pct=n=>n==null?'—':(n/100).toFixed(2)+'%'
export const ruleFields={
 returnFees:'返还管理费实缴额|Return management fee contributions',
 prefFees:'管理费计入优先基数|Fees earn preferred return',
 repayOrder:'返还顺序|Return order',paymentOrder:'部分到账分配顺序|Receipt order',
 dayCount:'计日基础|Day count',interestMode:'优先收益计息方式|Preference method',
 code:'科目编码|Account code',cash:'计入可用资金|Cash account'
}
export function ruleOptions(t){
 const yn=[['yes',L('是|Yes')],['no',L('否|No')]]
 const priority=[['pro_rata',L('按比例|Pro rata')],['investment_first',L('投资优先|Investment first')],['fee_first',L('管理费优先|Fees first')]]
 const days=[['ACT365','ACT / 365'],['ACT360','ACT / 360'],['ACTACT','ACT / ACT']]
 if(t==='account_rule')return {category:[['asset',L('资产|Asset')],['liability',L('负债|Liability')],['capital',L('权益|Capital')],['income',L('收入|Income')],['expense',L('费用|Expense')]],cash:yn}
 if(t==='fee_rule')return {dayCount:[['QUARTER',L('年率 ÷ 4，按季内天数折算|Quarter prorated by days')],...days],paymentOrder:priority,
   base:[['commitment',L('认缴|Committed capital')],['invested',L('累计投资实缴|Paid-in for investment')],['unfunded',L('认缴减投资实缴|Commitment less paid-in investment')]]}
 return {dayCount:days,returnFees:yn,prefFees:yn,repayOrder:priority,interestMode:[['simple',L('单利|Simple')],['compound',L('复利 · 年有效利率|Compound · effective annual rate')]]}
}
const readable=(t,k,v)=>ruleOptions(t)[k]?.find(([id])=>id===v)?.[1]||v
export function CarrySummary({v,names,ui,s,demo}){
 const {Row,Table,cash,Note}=ui
 const detailed=hasBreakdown(v)
 const byProject=v.policyId||v.project||v.rows.some(r=>r.project)
 const shortfalls=new Map(v.rows.filter(r=>r.project&&r.sharedCost>0).map(r=>[r.project,r]))
 return <div className="basis-box">
   <h3>{L('业绩报酬变动|Change in accrued Carry')}</h3>
   {byProject&&<small>{v.project?poolName(s,v.project,v.poolName):L('全部项目|All projects')} · CNY</small>}
   <Row k={byProject?L('基金计提前净资产|Fund NAV before Carry'):L('计提前净资产|NAV before Carry')} v={v.nav==null?'—':cash(v.nav)}/>
   {byProject&&v.pool!=null&&<>
    {[...shortfalls.values()].map(r=><Row key={r.project} k={poolName(s,r.project,r.poolName)+' · '+L('分摊共用缺口|Project shortfall')} v={cash(r.sharedCost)}/>)}
    <Row k={L('所选项目分摊后余额|Selected projects after sharing')} v={cash(v.pool)}/>
   </>}
   <Row k={L('原计提余额|Previously accrued')} v={cash(v.prior)}/>
   {byProject&&<Row k={L('过账金额 · 各户变动绝对值合计|Posting amount · Sum of absolute changes')} v={cash(v.amount)}/>}
   <Row k={byProject?L('净变动|Net change'):L('本次调整|Adjustment')} v={cash(v.delta)}/>
   <Row k={L('调整后余额|Closing accrual')} v={cash(v.target)}/>
   {detailed?<DealRows {...{s,v,names,ui,demo}} movement/>:<>
   <Table head={['合同|Agreement','收款 GP|Recipient GP','原余额|Opening','调整|Change','目标|Target'].map(L)}>{v.rows.map(r=><tr key={memberKey(r)}><td><b>{r.code}</b><small>{names[r.terms]}</small></td><td>{names[r.gp]}</td><td>{cash(r.prior)}</td><td>{cash(r.delta)}</td><td>{cash(r.target)}</td></tr>)}</Table>
   {v.pool!=null&&<details><summary>{L('按户追溯优先收益与分成|Trace preference and Carry by investor')}</summary>
    {v.rows.map(r=><Row key={memberKey(r)} k={r.code}><span>{cash(r.prefBase||0)} × {pct(r.hurdle)} · {L('累计优先 |Earned ')}{cash(r.accrued||0)}</span>
    <small>{L('应返本金 / 优先 / 追补层 / 剩余|Principal / preference / catch-up layer / residual')}　{[r.principal,r.preferred,r.layer,r.residual].map(n=>cash(n||0)).join(' / ')}</small></Row>)}</details>}
   </>}
   <Note>{L('过账仅调整费用及预提负债。核准分配时按户结转，支付另行登记。|Posting adjusts expense and provision only. Allocations release accrued Carry per investor. Record payments separately.')}</Note>
 </div>
}
export function NavBridge({s,ui}){
 const {Row,Note,cash}=ui
 const b=s.navBridge
 if(!b)return null
 return <>
  {!b.complete&&<Note bad>{L('净值待核对|NAV requires review')}　{[b.unmapped.length?L('未分类 |Unmapped ')+b.unmapped.join(', '):'',b.missing.length?L('待估值 |Unvalued ')+b.missing.join(', '):'',Object.keys(b.payableDiff||{}).length?L('应付与分户不符|Payable mismatch'):'',b.diff||b.provisionDiff?L('余额不符|Balances do not tie'):''].filter(Boolean).join(' · ')}</Note>}
  <details className="nav-tie"><summary>{L('净值勾稽与总账口径|Reconcile NAV to the ledger')}</summary>
  {[['assets','总账资产|Assets'],['liabilities','总账负债|Liabilities'],['book','账面净额|Book equity'],['unrealized','未入账估值变动|Unbooked value change'],['bookNet','按已计提余额的净值|NAV with booked accrual'],['carryBalance','加回已预提|Add back provision'],['gross','计提前净资产|Before Carry'],['estimatedCarry','假设清算 Carry|Hypothetical Carry'],['net','扣除预计 Carry 后净值|NAV after estimated Carry'],['diff','资产减负债与权益差额|Balance sheet difference']].map(([k,v])=><Row key={k} k={L(v)} v={b[k]==null?'—':cash(b[k])}/>)}
  <small>{L('收款及分配以过账为准。业绩剩余价值还包括已宣告、尚未支付的投资人分配，不含 GP 代收 Carry。|Performance adds unpaid investor distributions to NAV and excludes Carry due to the GP.')}</small>
  </details>
 </>
}
export function Participation({s,demo,names,ui}){
 const {Table,Row,Note,cash}=ui
 const b=s.navBridge,fmt=n=>n==null?'—':cash(n)
 return <>
  <div className="stats op-stats">{[['gross','计提前净资产|Pre-Carry NAV'],['carryBalance','已计提余额|Accrued Carry'],['adjustment','预计调整|Estimated change'],['net','假设清算净值|Liquidation NAV']].map(([k,title])=><div key={k}><small>{L(title)}</small><b>{fmt(b[k])}</b></div>)}</div>
  <NavBridge s={s} ui={ui}/>
  <Table head={['合同 / 投资者|Agreement','收款 GP|Recipient GP','优先 / 分成|Hurdle / Carry','投资实缴|Investment','管理费实缴|Fees paid in','计提余额|Provision','已分 Carry|Allocated Carry'].map(L)}>{s.people.filter(x=>x.kind==='LP').map(a=><tr key={a.id}><td><b>{sample(a.name,demo)} · {a.code}</b><small>{names[a.termsId]||'—'}</small></td><td>{names[a.terms?.gp]||'—'}</td><td>{pct(a.terms?.hurdle)} / {pct(a.terms?.carry)}</td><td>{fmt(a.paidInvestment)}</td><td>{fmt(a.paidFees)}</td><td>{fmt(a.carryAccrued)}</td><td>{fmt(a.carry)}</td></tr>)}</Table>
  {s.people.filter(x=>x.kind==='LP').map(a=><details key={a.id}><summary>{a.code}　{sample(a.name,demo)}　·　{L('合同与到账拆分|Rules and receipts')}</summary>
    {a.terms?<>{['returnFees','prefFees','repayOrder','dayCount','interestMode'].map(k=><Row key={k} k={L(ruleFields[k])} v={readable('terms',k,a.terms[k]||({returnFees:'yes',prefFees:'yes',repayOrder:'pro_rata',dayCount:'ACT365',interestMode:'simple'})[k])}/>)}<Row k={L('GP 追补比例|GP catch-up')} v={pct(a.terms.catchup)}/><TierSchedule terms={a.terms}/></>:<Note bad>{L('未设置 Carry 条款|No Carry terms')}</Note>}
    {a.funding?.length>0&&<Table head={['日期|Date','批次|Call','流水号|Reference','投资|Investment','管理费|Fees','顺序|Order'].map(L)}>{a.funding.map(r=><tr key={r.number}><td>{r.day}</td><td>{r.call}</td><td>{r.number}</td><td>{cash(r.investment)}</td><td>{cash(r.fee)}</td><td>{readable('fee_rule','paymentOrder',r.order)}</td></tr>)}</Table>}
  </details>)}
  <Note>{L('先设置分户条款，再按截止日计算。每次只计提余额差额，复核后需过账。|Set investor terms first. Review and post only the difference from the prior accrual.')}</Note>
 </>
}
