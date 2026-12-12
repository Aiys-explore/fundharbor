import React from 'react'
import {HoldTerms} from './retention.jsx'
import {english,sample} from './i18n.jsx'

const L=s=>s.split('|')[english()?1:0]??s
export const dealTypes={deal_policy:'启用逐项目计提|Enable deal-by-deal',deal_basis:'交割出资归属|Assign investment',deal_terms:'项目专属条款|Project terms'}
export const dealFields={expenseMode:'共用亏损处理|Shared losses',basisMode:'出资归属方式|Allocation method'}
export const dealOptions=()=>({
 basisMode:[['auto',L('按可用投资实缴比例|Pro rata by available funding')],['manual',L('手动分摊到户|Enter by agreement')]],
 expenseMode:[['net',L('先分摊缺口|Deduct shortfall first')],['separate',L('按实缴另摊|Allocate separately by paid-in')]]
})

// The balance cutoff can precede a policy already approved in the full event history.
const approvedPolicy=s=>s.records.find(r=>r.payload.type==='deal_policy'&&r.status==='approved')
function policyBlocked(s){
 return !!(s.distributions.length||s.carryBalance||s.people.some(p=>p.carryAccrued))
}
export function dealAction(t,s){
 if(t==='hold_release'||t==='hold_return')return !!s.retention?.total
 if(t==='deal_policy')return s.dealPolicy===null&&!policyBlocked(s)&&!approvedPolicy(s)
 if(t==='deal_basis'||t==='deal_terms')return !!s.dealPolicy
 return true
}
export function PolicyNote({mode}){
 return <div className="deal-help">
  <b>{L('全基金适用，复核后锁定，不能回退。|Applies to the entire fund. Approval is permanent.')}</b>
  <div>{L('仅限尚未分配且无 Carry 计提余额时启用。项目投资本金不含管理费。|Enable before any distribution and with no outstanding Carry accrual. Project principal excludes management fees.')}</div>
  {mode!=='separate'&&<div>{L('先分摊缺口 · 基金共用净额不足时，按各项目剩余毛值比例扣除缺口，再计提 Carry。|Deduct shortfall first · Allocate a shared net shortfall in proportion to each project’s remaining gross value before accruing Carry.')}</div>}
  {mode!=='net'&&<div>{L('按实缴另摊 · 项目计提不扣共同亏损，损益按实缴比例另行分摊。|Allocate separately · Accrue Carry without deducting shared losses from projects. Allocate shared gains and losses by paid-in capital.')}</div>}
 </div>
}

export function DealBook({s,ui,names,demo}){
 const policy=s.dealPolicy
 const scheduled=policy===null&&approvedPolicy(s)
 if(scheduled)return <small className="deal-help">{scheduled.number} · {L('逐项目计提已核准。请将截止日调至生效日或之后查看项目。生效日 |Deal-by-deal Carry approved. To view projects, set the cutoff on or after ')}{scheduled.payload.day}</small>
 if(!policy)return policy===null&&policyBlocked(s)?<small className="deal-help">{L('当前按整基金计提。仅在尚未分配且无计提余额时可启用逐项目计提。|Whole-fund Carry applies. Switching requires no prior distributions and no outstanding accrual.')}</small>:null
 return <section className="deal-book">
  <h3>{L('逐项目计提|Deal-by-deal Carry')} · {dealOptions().expenseMode.find(([v])=>v===policy.expenseMode)?.[1]}</h3>
  <small>{policy.number} · {policy.day} · {L('已锁定，项目本金不含管理费|Locked · Project principal excludes management fees')}</small>
  <div className="deal-pools">{s.pools?.map(p=><Pool key={p.id} {...{p,s,ui,names,demo}}/>)}</div>
 </section>
}

const special={ '@reserve':'公共余额|Fund reserve','@refund':'回拨返还池|Clawback refunds' }
export function poolName(s,id,name){
 if(Object.hasOwn(special,id))return L(special[id])
 return name||s.pools?.find(p=>p.id===id)?.name||s.projects.find(p=>p.id===id)?.name||id
}
function parseList(value){
 if(!value)return []
 try{const a=JSON.parse(value);return Array.isArray(a)?a:[]}catch{return []}
}
function cents(value){
 if(!/^\d{1,12}(?:\.\d{1,2})?$/.test(value))return null
 const [whole,fraction='']=value.split('.')
 return Number(whole)*100+Number(fraction.padEnd(2,'0'))
}
export function basisState(s,data){
 const lot=s.lots.find(x=>x.id===data.lot&&!x.assigned)
 const min=[lot?.day,s.dealPolicy?.day].filter(Boolean).sort().pop()
 const manual=data.basisMode==='manual'
 const amounts=new Map(parseList(data.shares).map(r=>[r.interest,r.amount]))
 const rows=manual?s.people.map(a=>({interest:a.id,amount:amounts.get(a.id)||''})):[]
 const invalid=rows.some(r=>r.amount&&cents(r.amount)==null)
 const shares=rows.filter(r=>cents(r.amount)>0)
 const total=shares.reduce((n,r)=>n+cents(r.amount),0)
 const difference=lot?.originalCost-total
 return {lot,min,manual,rows,shares,total,invalid,difference,
  blocked:!lot||data.day<min||manual&&(invalid||difference!==0)}
}

export function BasisEditor({s,basis,change,ui,demo}){
 const {lot,manual,rows,total,invalid,difference,min}=basis
 const {cash}=ui
 return <div className="span2 deal-editor">
  <small>{L('按交割日各户可用投资实缴归属，管理费实缴不参与。已归属的出资不能跨项目重复使用。复核后锁定。|Use available investment contributions on the settlement date. Exclude fee contributions. Assigned capital cannot fund another project. Approval locks the allocation.')}</small>
  {!lot?<small>{L('选择未归属的已过账买入批次。|Select a posted purchase that has not been assigned.')}</small>:<>
   <div className="deal-line"><b>{poolName(s,lot.project)} · {lot.number}</b><b>{L('含费成本|Cost incl. fees')} {cash(lot.originalCost)}</b></div>
   <small>{L('交割及优先回报起算日|Settlement and preference start')} {lot.day} · {L('最早登记日|Earliest registration')} {min}</small>
   {manual&&<div className="fade">
    {s.people.map((a,i)=><label className="deal-share" key={a.id}>
     <span>{a.code} · {sample(a.name,demo)} <small>{a.kind} · CNY</small></span>
     <input inputMode="decimal" data-interest={a.id} placeholder="0.00" maxLength={24} value={rows[i].amount}
      onChange={e=>change(JSON.stringify(rows.map((r,j)=>i===j?{...r,amount:e.target.value}:r).filter(r=>r.amount)))}/>
    </label>)}
    <div aria-live="polite" className="deal-line">
     <span>{L('已分摊|Assigned')} {cash(total)}</span>
     {invalid?<b className="hot">{L('请输入非负金额，最多两位小数|Use non-negative amounts with up to two decimals')}</b>:
      <b className={difference?'hot':'deal-ok'}>{difference?(difference>0?L('待分摊|Remaining'):L('超额|Excess'))+' '+cash(Math.abs(difference)):L('合计相符|Total matches')}</b>}
    </div>
   </div>}
  </>}
 </div>
}

export function Allocations({v,s,ui,demo}){
 const {cash}=ui
 const lot=s.lots.find(a=>a.id===v.lot)
 return <section className="deal-section">
  <div className="deal-line"><h3>{poolName(s,v.project,v.poolName)}</h3><b>{lot?.number||s.records.find(a=>a.id===v.lot)?.number||v.lot}</b></div>
  <small>{L('交割日开始计算优先回报，复核后锁定归属。|Preference runs from settlement. Approval locks the allocation.')}</small>
  {v.allocations.map(r=><div className="deal-line" key={r.interest}>
   <span>{r.code} · {sample(r.name,demo)}<small>{L('起息日|Preference starts')} {r.day}</small></span>
   <b>{cash(r.amount)}</b>
  </div>)}
  <div className="deal-line"><b>{L('含费成本合计 · CNY|Total cost incl. fees · CNY')}</b><b>{cash(v.amount)}</b></div>
 </section>
}

const pct=n=>n==null?'—':(n/100).toFixed(2)+'%'
const threshold=(metric,at)=>metric==='moic'?(at/10000).toFixed(4)+'×':pct(at)
const metricName=metric=>metric==='moic'?L('累计毛分配倍数 · MOIC|Gross distribution multiple · MOIC'):L('毛现金流 IRR · ACT/365|Gross cash flow IRR · ACT/365')
const blankTier=()=>({at:'',rate:''})

function tierIssue(metric,rows){
 const moic=metric==='moic'
 let last=moic?1:0
 for(const {at,rate} of rows){
  if(!at||!rate)return L('请填齐每档起点和比例。|Enter a threshold and rate for every tier.')
  if(moic?!/^\d{1,5}(?:\.\d{1,4})?$/.test(at)||+at<=1||+at>10000:
    !/^\d{1,5}(?:\.\d{1,2})?$/.test(at)||+at<=0||+at>1000)
   return moic?L('MOIC 须大于 1 且不超过 10,000，最多四位小数。|MOIC must exceed 1 and be at most 10,000, with up to four decimals.'):
    L('IRR 须大于 0 且不超过 1,000%，最多两位小数。|IRR must exceed 0% and be at most 1,000%, with up to two decimals.')
  if(+at<=last)return L('各档起点须严格递增。|Thresholds must increase strictly.')
  if(!/^\d{1,5}(?:\.\d{1,2})?$/.test(rate)||+rate>=100)return L('比例须在 0% 至 100% 之间，不含 100%，最多两位小数。|Use a rate from 0% to below 100% with up to two decimals.')
  last=+at
 }
 return ''
}

export function tierState(data){
 const metric=data.tierMetric||''
 const rows=metric?parseList(data.tiers):[]
 if(metric&&!rows.length)rows.push(blankTier())
 return {metric,rows,issue:tierIssue(metric,rows)}
}

export function TierEditor({state,first,change,ui}){
 const {metric,rows,issue}=state
 const {B}=ui
 const update=(list,m=metric)=>change(list.length?m:'',list.length?JSON.stringify(list):'')
 const edit=(i,key,value)=>update(rows.map((r,j)=>i===j?{...r,[key]:value}:r))
 return <div className="span2 deal-editor">
  <label className="block">{L('分档依据|Tier measure')}
   <select name="tierMetric" value={metric} onChange={e=>{
    const m=e.target.value
    update(m?(rows.length?rows.map(r=>({...r,at:''})):[blankTier()]):[],m)
   }}>
    <option value="">{L('单档 · 沿用 Carry 比例|Single tier · Use Carry %')}</option>
    <option value="moic">{metricName('moic')}</option>
    <option value="irr">{metricName('irr')}</option>
   </select>
  </label>
  {metric&&<div className="fade">
   <div className="deal-line"><b>{L('首档|First tier')} · {first?first+'%':'—'}</b><small>{rows.length} / 6 {L('个新增起点|extra thresholds')}</small></div>
   <small>{metric==='moic'?L('起点为累计毛分配额 ÷ 实缴，须大于 1，最多四位小数。|Use cumulative gross distributions divided by paid-in capital. Enter a multiple above 1 with up to four decimals.'):L('按毛现金流计算 ACT/365 年化门槛，输入百分数，最多两位小数。|Use gross cash flows and ACT/365. Enter annual thresholds as percentages with up to two decimals.')}</small>
   <small>{L('优先回报和追补先按首档处理。起点须递增，新比例仅适用于超过起点的部分。|Apply preference and catch-up first using the initial rate. Each higher threshold changes the rate only on the excess.')}</small>
   {rows.map((r,i)=><div key={i} className="deal-tier fade">
    <label className="block">{english()?`Tier ${i+2} threshold`:`第 ${i+2} 档起点`} {metric==='moic'?'×':'%'}
     <input data-tier-at={i} inputMode="decimal" required maxLength={24} placeholder={metric==='moic'?'1.5000':'12.50'} value={r.at} onChange={e=>edit(i,'at',e.target.value)}/>
    </label>
    <label className="block">{L('边际 Carry %|Marginal Carry %')}
     <input data-tier-rate={i} inputMode="decimal" required maxLength={24} value={r.rate} onChange={e=>edit(i,'rate',e.target.value)}/>
    </label>
    <B kind="link" aria-label={english()?`Remove tier ${i+2}`:`移除第 ${i+2} 档`} onClick={()=>update(rows.filter((_,j)=>i!==j))}>{L('移除|Remove')}</B>
   </div>)}
   <B kind="link" disabled={rows.length>=6} onClick={()=>update([...rows,blankTier()])}>{L('新增一档|Add tier')}</B>
   <small aria-live="polite" className="hot">{issue}</small>
  </div>}
 </div>
}

export function TierSchedule({terms}){
 if(!terms?.tiers?.length)return <HoldTerms terms={terms}/>
 const {tierMetric,tiers,carry}=terms
 return <section className="deal-schedule">
  <HoldTerms terms={terms}/><b>{metricName(tierMetric)}</b>
  <small>{L('优先与追补按首档处理，各档仅对新增区间计提。|Preference and catch-up use the first tier. Each marginal rate applies only to its own interval.')}</small>
  <div className="deal-steps">
   <span>{L('首档|First tier')} <b>{pct(carry)}</b></span>
   {tiers.map(r=><span key={r.at}>{L('超过 |Above ')}{threshold(tierMetric,r.at)} <b>{pct(r.rate)}</b></span>)}
  </div>
 </section>
}

export function projectChoices(s,t){
 const projects=s.projects.map(p=>[p.id,[p.name,p.number].filter(Boolean).join(' · ')])
 if(!s.dealPolicy||!['deal_terms','distribution','carry_accrual','carry_release'].includes(t))return projects
 const options=new Map(projects)
 for(const p of s.pools||[]){
  if(Object.hasOwn(special,p.id)){
   if(t==='distribution')options.set(p.id,poolName(s,p.id))
  }else if(!options.has(p.id))options.set(p.id,[p.name,p.number].filter(Boolean).join(' · '))
 }
 return [...options]
}

const noCarry=id=>id==='@refund'?L('按原扣款 LP 的未返还回拨额分配，不提 Carry。|No Carry. Return outstanding clawbacks to the LPs originally charged.'):
 L('按可返还的未归属出资分配，不提 Carry。|No Carry. Allocate by returnable unassigned contributions.')

export function ProjectHint({s,data,ui}){
 const p=s.pools?.find(x=>x.id===data.project)
 const distribution=data.type==='distribution'
 if(!p)return distribution?null:<small className="span2">{L('未选项目时处理全部投资项目，公共余额和回拨返还池不提 Carry。|Leave blank for all investments. Fund reserve and clawback refunds are excluded from Carry.')}</small>
 return <div className="span2 deal-editor fade" key={p.id}>
  <b>{poolName(s,p.id,p.name)}</b>
  {Object.hasOwn(special,p.id)&&<small>{noCarry(p.id)}</small>}
  <small>{L('截至 |As of ')}{s.asof} · {distribution?
   L('可分配现金上限|Available to distribute')+' '+ui.cash(p.available):
   L('已计提余额|Accrued Carry')+' '+ui.cash(p.provision)} · CNY</small>
  {data.type!=='carry_release'&&p.gross==null&&<small className="hot">{L('余额待定，请核对估值和总账。|Balance pending. Check marks and the ledger.')}</small>}
  {data.type!=='carry_release'&&s.pools.some(x=>!x.ready)&&<small className="hot">{L('请先补齐所有项目的出资归属与 LP 条款。|Complete allocations and LP terms for all projects first.')}</small>}
 </div>
}

function Facts({items}){
 return <dl className="deal-facts">{items.map(([label,value])=><div key={label}><dt>{L(label)}</dt><dd>{value??'—'}</dd></div>)}</dl>
}
function amounts(obj,keys,cash){
 return keys.map(([k,label])=>[label,obj[k]==null?null:cash(obj[k])])
}
function Pool({p,s,ui,names,demo}){
 const {cash}=ui,exempt=Object.hasOwn(special,p.id)
 const facts=exempt?[]:[['invested','含费投入|Invested incl. costs'],['allocated','已归属|Assigned'],['receivable','应收|Receivable'],['value','剩余估值|Fair value']]
 if(p.id!=='@reserve')facts.push(['received','已收|Received'])
 facts.push(['declared','已宣告|Declared'],['raw','分摊前余额|Before sharing'])
 if(!exempt)facts.push(['expense','分摊共用缺口|Shared shortfall'],['provision','计提余额|Accrued Carry'])
 facts.push(['gross','分摊后余额|After sharing'],['available','可分配现金上限|Available to distribute'])
 const owners=p.people?.filter(a=>a.paid||a.returned||a.carryAccrued||(!exempt&&a.override))
 return <details className="deal-pool">
  <summary>
   <b>{poolName(s,p.id,p.name)}</b>
   {!exempt&&<span> · {p.number}</span>}
   <span className={p.ready?'deal-ok':'hot'}>　{exempt?L('不提 Carry|No Carry'):p.ready?L('已归属，条款齐备|Assigned · Terms ready'):L('待核对归属或条款|Check allocations or terms')}</span>
   <span>　{L('可分配|Available')} {p.available==null?'—':cash(p.available)}</span>
  </summary>
  <div className="fade">
   {exempt&&<small>{noCarry(p.id)}</small>}
   {p.gross==null&&<small className="hot">{L('分摊后余额待定，请核对估值和总账。|Balance pending. Check marks and the ledger.')}</small>}
   <Facts items={amounts(p,facts,cash)}/>
   {owners?.map(a=><div className="deal-person" key={a.id}>
    <div className="deal-line">
     <b>{a.code} · {sample(a.name,demo)}</b>
     {!exempt&&a.terms&&<span>{a.override?L('项目专属|Project override'):L('沿用合同|Agreement terms')} · {names[a.termsId]||a.termsId}</span>}
    </div>
    <Facts items={amounts(a,[['paid',p.id==='@refund'?'应返还|Refund entitlement':p.id==='@reserve'?'未归属出资|Unassigned capital':'项目本金|Principal'],['returned','已返还|Returned'],
     ...(exempt?[]:[['carryAccrued','计提余额|Accrued Carry']])],cash)}/>
    {!exempt&&a.terms&&<>
     <small>{L('收款 GP|Recipient GP')} {names[a.terms.gp]||a.terms.gp} · {L('优先 / 首档 / 追补|Hurdle / initial rate / catch-up')} {[a.terms.hurdle,a.terms.carry,a.terms.catchup].map(pct).join(' / ')} · {a.terms.interestMode==='compound'?L('复利|Compound'):L('单利|Simple')} · {a.terms.dayCount}</small>
     <TierSchedule terms={a.terms}/>
    </>}
    {!exempt&&!a.terms&&a.kind==='LP'&&<small className="hot">{L('待设置 Carry 条款|Missing Carry terms')}</small>}
   </div>)}
  </div>
 </details>
}

export function hasBreakdown(v){
 return !!(v.project||v.policyId||v.rows?.some(r=>r.project||r.bands?.length||r.tiers?.length))
}
export const memberKey=r=>[r.project,r.interest,r.gp,r.terms].join(':')

function Bands({r,cash}){
 if(!r.bands?.length)return r.tiers?.length?<small>{L('本次没有进入分档的剩余收益。|No residual proceeds reached the marginal tiers.')}</small>:null
 const fractional=n=>typeof n==='string'&&n.includes('.')
 return <div className="deal-bands">
  <div className="deal-line">
   <b>{L('分档明细|Marginal tiers')}{r.tierMetric&&' · '+metricName(r.tierMetric)}</b>
   {r.priorGross!=null&&<small>{L('历次毛分配|Prior gross')} {cash(r.priorGross)}</small>}
  </div>
  {r.bands.map(b=><div className="deal-band" key={b.index}>
   <div className="deal-line">
    <b>{english()?`Tier ${b.index+1}`:`第 ${b.index+1} 档`} · {pct(b.rate)} {b.index>0&&r.tiers?.[b.index-1]&&' · '+L('超过 |Above ')+threshold(r.tierMetric,r.tiers[b.index-1].at)}</b>
    <span>{L('毛额区间|Gross range')} {cash(b.from)} → {cash(b.through)}</span>
   </div>
   <Facts items={amounts(b,[['prior','历次本档基数|Prior base'],['base','本档分成基数|Current base'],['carry','本档 Carry|Tier Carry']],cash)}/>
   {(fractional(b.exactBase)||fractional(b.exactPrior))&&<small>
    {fractional(b.exactBase)&&<>{L('精确基数|Exact base')} {b.exactBase}{L(' 分| fen')} · </>}
    {fractional(b.exactPrior)&&<>{L('历次精确基数|Exact prior base')} {b.exactPrior}{L(' 分| fen')} · </>}
    {L('仅在按费率计算后取到分。|Round to fen only after applying the rate.')}
   </small>}
  </div>)}
 </div>
}

function Trace({r,cash,names}){
 if(r.prefBase==null&&r.hurdle==null)return null
 return <details className="deal-trace">
  <summary>{L('计提依据与历史|Accrual basis and history')}{names[r.terms]&&' · '+names[r.terms]}</summary>
  <Facts items={[
   ...amounts(r,[['paidInvestment','投资实缴|Paid for investment'],['paidFees','管理费实缴|Fees paid in'],['basis','未返本金|Unreturned capital'],['prefBase','优先基数|Preference base'],
    ['accrued','累计优先|Accrued preference'],['priorPref','已分优先|Prior preference'],['layer','追补层|Catch-up layer'],['residual','剩余收益|Residual']],cash),
   ['优先回报率|Hurdle',pct(r.hurdle)],['首档 Carry|Initial Carry',pct(r.rate)],['追补比例|Catch-up share',pct(r.catchRate)]]}/>
 </details>
}

export function DealRows({v,s,ui,names,demo,movement=false}){
 const {cash}=ui
 const changes=[['prior','原余额|Opening'],['delta','净变动|Net change'],['target','目标余额|Target']]
 const split=[['gross','毛权益|Gross'],['principal','返本|Capital'],['preferred','优先|Preference'],['catchup','追补|Catch-up']]
 const pay=[['carry','扣 Carry|Carry out'],['carryIn','收 Carry|Carry in'],['due',v.carryHeld?'获配总额|Entitlement':'应付|Payable']]
 return <div className="deal-rows">
  {v.rows.map(r=>{
   const id=r.project||v.project
   const exempt=Object.hasOwn(special,id)
   const fields=movement?changes:exempt?[split[0],split[1],pay[2]]:[...split,...pay]
   return <section className="deal-member" key={memberKey(r)}>
    <div className="deal-line">
     <b>{id&&poolName(s,id,r.poolName||v.poolName)+' · '}{r.code} · {sample(r.name,demo)}</b>
     {!exempt&&r.gp&&<small>{L('收款 GP|Recipient GP')} {names[r.gp]||r.gp}{names[r.terms]&&' · '+names[r.terms]}</small>}
    </div>
    <Facts items={amounts(r,fields,cash)}/>
    {movement&&r.gross!=null&&<Facts items={amounts(r,split,cash)}/>}
    {!exempt&&<><Bands r={r} cash={cash}/><Trace r={r} cash={cash} names={names}/></>}
   </section>
  })}
 </div>
}

export function PoolSummary({v,s,ui}){
 const id=v.project||v.data?.project||v.rows?.[0]?.project
 const {cash}=ui
 if(!id)return null
 return <div className="deal-help">
  <b>{poolName(s,id,v.poolName||v.rows?.[0]?.poolName)}</b>
  {Object.hasOwn(special,id)?<span>{noCarry(id)}</span>:v.sharedCost!=null&&
   <span>{L('分摊共用缺口|Shared shortfall')} {cash(v.sharedCost)}{v.pool!=null&&' · '+L('分摊后余额|After sharing')+' '+cash(v.pool)}</span>}
 </div>
}

export function recordPools(s,v){
 if(!['deal_terms','deal_basis','distribution','carry_accrual','carry_release','payout','clawback','hold_release','hold_return'].includes(v.type))return []
 const batch=v.data?.distribution&&s.distributions.find(b=>b.id===v.data.distribution)
 const id=v.project||v.data?.project||batch?.project
 if(id)return [poolName(s,id,v.poolName||batch?.poolName)]
 const pools=new Map()
 for(const r of v.rows||[])if(r.project)pools.set(r.project,poolName(s,r.project,r.poolName))
 return [...pools.values()]
}

export function TermsSummary({s,v,names,demo}){
 const terms=v.terms
 return <div className="deal-section">
  {v.project&&<h3>{poolName(s,v.project,v.poolName)}</h3>}
  {v.project&&<small>{L('项目专属条款，仅适用所选 LP。项目本金不含管理费。|These terms override the selected LP’s agreement for this project. Principal excludes management fees.')}</small>}
  {!v.data&&terms&&<Facts items={[
   ['投资关系|Agreement',[v.code,sample(v.name,demo)].filter(Boolean).join(' · ')||'—'],
   ['收款 GP|Recipient GP',names[terms.gp]||terms.gp],
   ['优先回报率|Hurdle',pct(terms.hurdle)],['首档 Carry|Initial Carry',pct(terms.carry)],['追补比例|Catch-up share',pct(terms.catchup)],
   ['优先计息|Preference',terms.interestMode==='compound'?L('复利|Compound'):L('单利|Simple')],['计日基础|Day count',terms.dayCount]
  ]}/>}
 </div>
}
