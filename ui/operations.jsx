import React,{useEffect,useState as use,useRef} from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import Vehicles from './vehicles.jsx'
import {HoldQuote,HoldRegister,CarryReview,HoldInput,payable,capacity} from './retention.jsx'
import {ArrowUpRight,Plus,Download,X,ChevronRight,ArrowLeft,Check,CalendarDays} from 'lucide-react'
import {Language,english,explain,sample,account} from './i18n.jsx'
import {CarrySummary,NavBridge,Participation,ruleFields,ruleOptions} from './participation.jsx'
import {
 dealTypes,dealFields,dealOptions,dealAction,PolicyNote,DealBook,poolName,projectChoices,ProjectHint,
 basisState,BasisEditor,Allocations,tierState,TierEditor,TierSchedule,TermsSummary,
 hasBreakdown,memberKey,DealRows,PoolSummary,recordPools
} from './deals.jsx'

const L=s=>s?.split('|')[english()?1:0]??s
const tabs=['待办与记录|Activity & tasks','KYC 准入|Onboarding','投资交易|Investments','费用管理|Expenses','Carry 条款|Carry terms','收益分配|Distributions','业绩报表|Performance']
const types={
 ...dealTypes,
 premium_receipt:'代收补偿利息|Collect equalisation',premium_payout:'代付补偿利息|Remit equalisation',
 carry_accrual:'计提 Carry|Accrue Carry',carry_release:'冲回 Carry|Reverse Carry',fee_rule:'管理费条款|Fee terms',account_rule:'科目分类|Classify account',
 kyc:'KYC 审查与签回|KYC and signing',freeze:'暂停准入|Suspend access',project:'项目立项|Set up project',buy:'投资交割|Buy investment',
 sell:'退出处置|Sell investment',collect:'退出收款|Receive proceeds',dividend:'投资分红|Record dividend',mark:'持仓估值|Record valuation',
 plan:'费用计划|Expense plan',accrue:'费用预提|Accrue expense',release:'冲回预提|Reverse accrual',advance:'费用预付|Prepay expense',invoice:'发票核差|Reconcile invoice',pay:'费用支付|Record payment',
 terms:'设置条款|Set terms',distribution:'发起分配|New distribution',payout:'分配付款|Record payout',hold_return:'留存转付 LP|Redirect holdback to LP',hold_release:'Carry 留存解付|Release Carry holdback',clawback:'Carry 回拨|Carry clawback'}
const actions=[['account_rule'],['kyc','freeze'],['project','buy','sell','collect','dividend','mark'],['fee_rule','plan','accrue','invoice','pay','advance','release'],['terms','carry_accrual','carry_release','premium_receipt','premium_payout',...Object.keys(dealTypes)],['distribution','payout','clawback','hold_release','hold_return'],[]]
const names={
 holdPct:'Carry 留存比例 % · 可选|Holdback % · Optional',releaseAfter:'最早解付日 · 可选|Earliest release · Optional',
 ...ruleFields,...dealFields,
 premiumMode:'补偿处理|Equalisation handling',premiumDays:'补偿计日|Premium day count',beneficiaryId:'代付受益 LP|Receiving LP',termsId:'原补偿条款|Equalisation terms',
 evidenceHash:'依据指纹 · SHA-256|Evidence SHA-256',clearance:'准入核验|Clearance status',number:'事项编号|Reference ID',day:'生效 / 记账日期|Effective or posting date',ref:'原件依据 · 文件及页码|Evidence · document and page',
 interest:'投资关系|Agreement',category:'主体类型|Investor type',owners:'穿透受益人及持股链|Beneficial owners and ownership chain',signer:'签字人及授权依据|Signatory and authority',identity:'身份证明档案编号|Identity record ID',suitability:'适当性核验记录|Suitability evidence',
 screening:'筛查结论及依据|Screening clearance',signed:'合同签回日|Signed on',expires:'KYC 到期日|KYC expiry',name:'名称|Name',instrument:'投资工具 / 轮次|Instrument or round',
 approval:'尽调与投决授权|Due diligence and IC approval',contract:'交易协议|Agreement',conditions:'交割条件满足依据|Closing clearance',limit:'累计投资额度|Investment limit',
 project:'投资标的|Project',trade:'交易日|Trade date',units:'数量|Quantity',bank:'银行流水号|Bank reference',amount:'金额 · CNY|Amount · CNY',
 lot:'原投资批次|Investment lot',costs:'费用及税款|Costs and tax',sale:'出售批次|Sale',vendor:'供应商 / 管理人|Supplier or manager',start:'起始日|Start date',end:'截止日|End date',frequency:'计提频率|Frequency',
 method:'计费方式|Calculation',base:'计费基数|Basis amount',rate:'年费率 %|Annual rate %',step:'调费日 · 可选|Change date · Optional',rate2:'新年费率 %|New annual rate %',lead:'提前提醒天数|Reminder lead days',
 plan:'费用计划|Expense plan',period:'计提期末|Period end',invoice:'未付发票|Open invoice',gp:'Carry 收款 GP|Carry recipient',hurdle:'优先回报率 %|Hurdle %',carry:'Carry 比例 %|Carry %',
 catchup:'追补层 GP 比例 %|GP catch-up share %',premium:'补偿年率 % · 可选|Premium % · Optional',purpose:'补偿用途|Premium purpose',beneficiary:'补偿受益人|Beneficiary',distribution:'分配批次|Distribution'}
const fields={
 hold_release:'distribution interest amount',hold_return:'distribution interest amount',
 deal_policy:'expenseMode',deal_basis:'lot basisMode',deal_terms:'project interest gp hurdle carry catchup interestMode dayCount holdPct releaseAfter',
 premium_receipt:'termsId amount bank',premium_payout:'termsId amount bank',
 carry_accrual:'project',carry_release:'project',fee_rule:'interest rate base dayCount paymentOrder',account_rule:'code name category cash',
 kyc:'interest category identity owners signer suitability screening clearance signed expires',freeze:'interest',
 project:'name instrument approval contract conditions limit',buy:'project trade units amount costs bank',sell:'project lot trade units amount costs',mark:'project amount',collect:'sale amount bank',dividend:'project amount bank',
 plan:'name vendor start end frequency method interest amount base rate step rate2 lead',accrue:'plan period',release:'plan amount',advance:'plan amount bank',invoice:'plan amount',pay:'invoice amount bank',
 terms:'interest gp hurdle carry catchup returnFees prefFees repayOrder interestMode dayCount holdPct releaseAfter premium premiumMode premiumDays base purpose beneficiary beneficiaryId start end',distribution:'project amount',payout:'distribution interest amount bank',clawback:'distribution interest amount bank'}
export const eventTitle=t=>L(types[t])
const status={pending:'待复核|Pending review',approved:'已生效|Effective',returned:'已退回|Returned',void:'已撤回|Withdrawn',post:'待过账|To post',posted:'已过账|Posted',
 admitted:'已准入|Admitted',expired:'到期|Expired',missing:'待准入|Not cleared',future:'未生效|Not effective',frozen:'已暂停|Suspended'}
const reasons={missing_value:'缺少估值|Missing valuation',missing_terms:'缺少条款|Missing terms',negative_nav:'净值为负|Negative NAV',multiple:'多解|Multiple roots',unresolved:'未收敛|Unresolved',no_root_in_range:'范围内无解|No root in range',no_sign_change:'缺少正负现金流|Both signs required',indeterminate:'现金流不足|No distinct flows'}
const stage=r=>r.posted?'posted':r.status==='approved'&&r.payload.lines.length?'post':r.status
const cols={paid:'投入|Paid in',received:'已收|Received',nav:'剩余价值|NAV',dpi:'DPI',rvpi:'RVPI',tvpi:'TVPI',moic:'MOIC',irr:'XIRR'}
const pct=n=>n==null?'—':(n/100).toFixed(2)+'%'
function Pill({value}){return <span className={'tag '+(['approved','posted','admitted'].includes(value)?'ok':'')}><i/>{L(status[value])}</span>}
export default function Operations({u,demo,prepare,review,api,load,say,go,ui,initial}){
 const {B,Table,Empty,Note,Text,Select,Row,cash,today}=ui
 const tabsFor={investor:[0,1,3,4],operations:[0,2,3,4,5,6],ledger:[0]}
 const canSee=k=>!tabsFor[u.scope]||tabsFor[u.scope].includes(k)
 const canCreate=k=>u.scope==='all'||(k==='account_rule'?'ledger':['kyc','freeze','terms','fee_rule'].includes(k)?'investor':'operations')===u.scope
 const [tab,Tab]=use(canSee(initial)?initial??0:0),[s,State]=use(null),[at,At]=use(today),[error,Err]=use(''),[busy,Busy]=use(false),[modal,Modal]=use(''),[data,Data]=use({}),[view,View]=use(null),[id,Id]=use(null),[filter,Filter]=use('all'),[columns,Columns]=use(Object.keys(cols)),[decision,Decision]=use(''),[query,Query]=use('')
 const seq=useRef(0),lock=useRef(false)
 const call=(path,obj={})=>api(path,{fund:u.fund,asUser:u.id,...obj})
 const who=x=>sample(x,demo)
 const fmt=x=>x==null?'—':cash(x)
 const errorBox=useRef(null)
 useEffect(()=>{
   if(error&&modal&&!busy)errorBox.current?.focus()
 },[error,modal,busy])
 const err=error&&<Note bad>{error.includes(' / ')?error.split(' / ')[english()?0:1]:explain(error)}</Note>
 useEffect(()=>{
   const n=++seq.current
   State(null);Err('')
   call('ops',{asof:at}).then(x=>{if(seq.current===n)State(x)}).catch(e=>{if(seq.current===n)Err(e.message)})
   return ()=>{seq.current++}
 },[at,u])
 function open(m='',i=null){Modal(m);Id(i);View(null);Decision('');Err('')}
 async function run(fn){
   if(lock.current)return
   lock.current=true;Busy(true);Err('')
   try{await fn()}catch(e){Err(e.message);if(e.status===401)location.reload()}
   finally{lock.current=false;Busy(false)}
 }
 function start(t,extra={}){
   open('new')
   Data({type:t,day:demo&&!s.dealPolicy&&t==='distribution'&&s.fundName==='Harbor I'&&!s.distributions.length?'2026-01-01':at,
      category:t==='account_rule'?'asset':'entity',cash:'no',returnFees:'yes',prefFees:'yes',repayOrder:'pro_rata',interestMode:'simple',
      premiumMode:'quote',premiumDays:'ACT365',dayCount:t==='fee_rule'?'QUARTER':'ACT365',...(t==='fee_rule'?{base:'commitment',paymentOrder:'pro_rata'}:{}),method:'fixed',frequency:'month',lead:'7',costs:'0',catchup:'0',...(t==='deal_basis'?{basisMode:'auto'}:{}),...extra})
 }
 function navigate(k){if(!canSee(k))return;say('');Tab(k);Filter('all');Query('');Err('')}
 if(!s)return <>{err||<Empty>{L('读取运营记录…|Loading operations…')}</Empty>}<B onClick={()=>At(today)}>{L('今天|Today')}</B></>
 const {records,projects,people,plans,distributions,metrics,reminders}=s
 const item=records.find(r=>r.id===id)
 const current=modal==='new'?view:item?.payload
 const t=modal==='new'?data.type:current?.type
 const selectPool=!!(s.dealPolicy||current?.policyId||current?.project||current?.data?.project)&&['distribution','carry_accrual','carry_release'].includes(t)
 const allProjects=selectPool&&t!=='distribution'
 const basis=t==='deal_basis'&&modal==='new'?basisState(s,data):null
 const queue=records.filter(r=>['pending','post'].includes(stage(r)))
 const namesById=Object.fromEntries([...people,...records].map(a=>[a.id,a.code?who(a.name)+' · '+a.code:a.number]))
 const choices=(arr,render=x=>x.number)=>arr.map(x=>[x.id,render(x)])
 const opts={
   premiumMode:[['quote',L('仅试算|Estimate only')],['agency',L('逐户代收代付|Collect on behalf of an LP')]],
   premiumDays:[['ACT365','ACT/365'],['ACT360','ACT/360'],['ACTACT','ACT/ACT']],
   beneficiaryId:choices(people.filter(x=>x.kind==='LP'&&x.id!==data.interest),x=>namesById[x.id]),
   termsId:choices(s.premiums.filter(x=>(t==='premium_receipt'?x.outstanding:x.held)>0),x=>x.number+' · '+namesById[x.payer]+' → '+namesById[x.beneficiary]+' · '+cash(t==='premium_receipt'?x.outstanding:x.held)),
   interest:choices(people.filter(a=>['terms','deal_terms'].includes(t)?a.kind==='LP':!['payout','clawback','hold_release','hold_return'].includes(t)||distributions.find(b=>b.id===data.distribution)?.rows.some(r=>r.interest===a.id&&capacity(r,t)>0)),a=>namesById[a.id]),
   gp:choices(people.filter(a=>a.kind==='GP'),a=>namesById[a.id]),project:projectChoices(s,t),
   lot:t==='deal_basis'?choices(s.lots.filter(a=>!a.assigned&&a.originalCost!=null),a=>a.number+' · '+poolName(s,a.project)+' · '+cash(a.originalCost)):choices(s.lots.filter(a=>a.units&&a.project===data.project),a=>a.number+' · '+cash(a.units)),
   sale:choices(s.sales.filter(a=>a.remaining),a=>a.number+' · '+cash(a.remaining)),
   plan:choices(plans,a=>a.name+' · '+a.number),invoice:choices(s.invoices.filter(a=>a.remaining),a=>a.number+' · '+cash(a.remaining)),
   distribution:choices(distributions.filter(b=>b.rows.some(r=>capacity(r,t)>0)),b=>b.number+(b.project?' · '+poolName(s,b.project,b.poolName):'')),
   clearance:[['passed',L('已核对受益人、适当性、授权和筛查并通过|Ownership, suitability, authority and screening cleared')]],
   category:[['entity',L('机构|Entity')],['person',L('个人|Individual')]],
   frequency:[['month',L('每月|Monthly')],['quarter',L('每季度|Quarterly')]],
   method:[['fixed',L('全期固定总额|Fixed total')],['rate',L('年率 · ACT/365|Annual rate · ACT/365')]],
   period:plans.find(x=>x.id===data.plan)?.schedule.filter(x=>!plans.find(y=>y.id===data.plan).used.includes(x.period)).map(x=>[x.period,x.period+' · '+cash(x.amount)])||[],
   ...ruleOptions(t),...dealOptions()
 }
 function label(k){
   if(k==='project'&&selectPool)return allProjects?L('项目 · 可选|Project · Optional'):L('分配池|Distribution pool')
   if(k==='amount'&&t==='distribution'&&selectPool)return L('分配金额 · CNY|Distribution amount · CNY')
   if(t==='deal_basis'&&k==='day')return L('归属登记日|Registration date')
   if(t==='account_rule'&&k==='category')return L('会计分类|Account class')
   if(t==='account_rule'&&k==='name')return L('总账科目原名|Ledger account name')
   if(t==='fee_rule'&&k==='base')return L('费基|Fee basis')
   if(t==='carry_accrual'&&k==='day')return L('计提截止日|Accrual date')
   if(k==='interest'&&['hold_release','hold_return'].includes(t))return L('留存来源 LP|Source LP')
   if(k==='interest'&&t==='plan')return L('管理费合同 · 可选|Fee agreement · Optional')
   if(k==='amount'&&t==='plan')return L('全期费用总额|Total contract expense')
   if(k==='amount'&&t==='sell')return L('出售总对价|Gross sale proceeds')
   if(k==='amount'&&t==='mark')return L('剩余持仓公允价值|Remaining fair value')
   if(k==='amount'&&t==='distribution')return L('可分配池 · CNY|Distribution pool · CNY')
   if(k==='day'&&['buy','sell'].includes(t))return L('交收及记账日|Settlement and posting date')
   return L(names[k])
 }
 function input(k){
   const value=data[k]??''
   const linked=t==='plan'&&data.interest&&['base','rate'].includes(k)
   const optional=k==='project'&&allProjects||['step','premium','holdPct'].includes(k)||k==='releaseAfter'&&!Number(data.holdPct)||t==='plan'&&k==='interest'
   const onChange=e=>{
     const draft={...data,[k]:e.target.value}
     if(t==='plan'&&k==='interest'){
        const a=people.find(x=>x.id===e.target.value)
        draft.base=a?(a.commit/100).toFixed(2):'';draft.rate=a?(a.rate/100).toFixed(2):''
     }
     if(k==='interest')delete draft.beneficiaryId
     if(k==='termsId'){
       const row=s.premiums.find(x=>x.id===draft.termsId)
       draft.amount=row?((t==='premium_receipt'?row.outstanding:row.held)/100).toFixed(2):''
     }
     if(k==='project')delete draft.lot
     if(k==='lot')delete draft.shares
     if(k==='plan')delete draft.period
     if(k==='method')for(const name of ['base','rate','rate2','interest','step','amount'])delete draft[name]
     if(k==='distribution')delete draft.interest
     if(['payout','hold_release','hold_return','clawback'].includes(t)&&['distribution','interest'].includes(k)&&value!==e.target.value){
        delete draft.amount
        delete draft.bank
     }
     Data(draft)
   }
   const isDate='day signed expires trade start end step releaseAfter'.split(' ').includes(k)
   const numeric='amount units costs rate rate2 premium lead base carry hurdle catchup limit holdPct'.split(' ').includes(k)
   const cfg={name:k,value,onChange,required:!optional,min:k==='day'?(basis?.min||((selectPool||t==='deal_terms')?s.dealPolicy?.day:undefined)):undefined}
   return <label key={k} className={'block '+('ref owners conditions screening'.split(' ').includes(k)?'span2':'')}>{label(k)}
    {opts[k]?<select {...cfg}><option value="">{k==='project'&&allProjects?L('全部项目|All projects'):t==='plan'&&k==='interest'?L('自定义基数|Custom basis'):opts[k].length?L('请选择|Select…'):L('暂无可选记录|No eligible records')}</option>{opts[k].map(([x,n])=><option key={x} value={x}>{n}</option>)}</select>:
      <input {...cfg} readOnly={!!linked} type={isDate?'date':'text'} inputMode={numeric?'decimal':undefined} maxLength={k==='number'?40:500}/>}</label>
 }
 function editor(){
   const tiers=['terms','deal_terms'].includes(t)&&('dealPolicy' in s||data.tierMetric)?tierState(data):null
   const keys=['number','day',...fields[t].split(' '),'ref'].filter(k=>{
    if(!k)return false
    if(k==='project'&&!s.dealPolicy&&['distribution','carry_accrual','carry_release'].includes(t))return false
    if(t==='kyc'&&k==='owners')return data.category==='entity'
    if(t==='plan'&&k==='interest')return data.method==='rate'
    if(t==='plan'&&k==='amount')return data.method==='fixed'
    if(t==='plan'&&['rate','step','rate2','base'].includes(k))return data.method==='rate'&&(k!=='rate2'||data.step)
    if(t==='terms'&&k==='beneficiaryId')return !!data.premium&&data.premiumMode==='agency'
    if(t==='terms'&&k==='beneficiary')return !!data.premium&&data.premiumMode==='quote'
    if(t==='terms'&&['base','start','end','purpose','premiumMode','premiumDays'].includes(k))return !!data.premium
    return true
   })
   const tip={
    kyc:'先在投资关系登记并复核合同。仅在筛查、适当性和授权核实通过后提交。用受控档案编号，勿填证件号码。|Register the agreement first. Submit only after clearance. Use file references, never ID numbers.',
    deal_terms:'仅覆盖所选项目和 LP 的 Carry 条款，其余项目沿用各自条款。项目本金不含管理费，不涉及补偿。追补填 0 表示无追补，100 表示全追补。|Override Carry only for the selected project and LP. Project principal excludes management fees. Equalisation is separate. Use 0 for no catch-up or 100 for full catch-up.',
    terms:'实缴用于毛权益分摊。返本与优先基数分开选择。追补填 0 表示无追补，100 表示全追补。补偿按年单利算头不算尾，选择代收代付后按实际流水入账。|Paid-in weights determine gross shares. Select return and preference bases separately. Use 0 for no catch-up or 100 for full catch-up. Premium uses simple interest, excluding the end date. Only agency settlements are posted.',
    fee_rule:'条款按生效日切段，已核准的缴款期不可追改。投资实缴仅取已过账的投资款。|Changes split the fee period at the effective date. Approved calls are fixed. Paid-in excludes unposted receipts and fee contributions.',
    carry_accrual:'按截止日账面资产、负债和持仓估值进行假设清算。仅提交差额，不触发付款。|Hypothetical liquidation based on posted balances and marks. Only the change is booked. No payment is initiated.',
    carry_release:selectPool?'冲回所选项目截至当日尚未结转的预提。留空将冲回全部项目，请在依据中写明原因。|Reverse outstanding Carry for the selected project. Leave blank to reverse all projects. Cite the reason in the reference.':'冲回截至当日尚未结转的全部预提。请在依据中写明原因。|Reverse all outstanding accrued Carry. Include the reason in the reference.',
    account_rule:'登记未分类科目或新增科目。名称需与总账完全一致，复核后用于净值和财务报表。|Use the exact ledger name. The approved classification feeds NAV and reporting.',
    hold_return:'将指定批次留存转为应付原 LP。须达到约定日期，在依据中引用合同及批准文件。过账后另行登记付款。|Redirect the held amount to the source LP on or after the agreed date. Cite the agreement and approval in the reference. Record payout separately.',
    hold_release:'按产生 Carry 的 LP 选择留存来源。解付后转入应付 GP，不生成银行流水。|Choose the LP whose Carry was held. Release reclassifies a liability, with no movement of cash.',
    distribution:selectPool?'请选择分配池。现金上限按页面截止日显示，试算按分配日重算。过账确认应付，付款另行登记。|Choose a pool. The cash limit shown uses the page cutoff. Preview recalculates at the distribution date. Posting creates a liability. Record payouts separately.':'按分配日已过账的实缴、历史分配与可用现金试算。分配过账确认应付，实际付出另行登记。|Based on posted contributions, prior allocations and free cash. Posting creates a liability. Record payouts separately.',
    invoice:'本张发票结清该计划全部未结预提，差额调整费用，先抵扣预付。|This invoice clears all unbilled accruals on the plan. The difference adjusts expense. Prepayments are applied first.',
    sell:'按原投资批次分摊成本。退出时先记应收，到账后再登记退出收款。|Cost is released from the selected lot. Record actual proceeds separately.',
    plan:'固定总额按服务期覆盖的月或季度等分。年率按实际服务天数计提，含首尾两日。|Fixed totals split evenly across covered periods. Annual rates use actual service days including both endpoints.'
   }[t]
   return <form onSubmit={e=>{e.preventDefault();const d=Object.fromEntries(new FormData(e.currentTarget));run(async()=>{
       const file=d.proof;delete d.proof
       if(basis?.manual)d.shares=JSON.stringify(basis.shares)
       if(tiers?.metric)d.tiers=JSON.stringify(tiers.rows)
       else delete d.tierMetric
       if(file?.size){
         if(file.size>50000000)throw Error(L('仅支持 50 MB 以内的核验文件|Evidence files must be 50 MB or less'))
         d.evidenceHash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer())),b=>b.toString(16).padStart(2,'0')).join('')
       }
       const v=await call('op_preview',{data:{...d,type:t}});View(v)
       requestAnimationFrame(()=>document.querySelector('.op-panel')?.scrollTo(0,0))
    })}}>
      {t==='deal_policy'&&<PolicyNote mode={data.expenseMode}/>}
      {t==='mark'&&<label className="tick"><input name="priorMark" type="checkbox" value="yes" checked={data.priorMark==='yes'} onChange={e=>Data({...data,priorMark:e.target.checked?'yes':''})}/>{L('补录历史月末估值，保留其后已核准估值。期间须未锁定且之后仅有估值。|Fill a missing open month-end mark. Only later valuations may exist. They will be retained.')}</label>}
    {tip&&<Note>{L(tip)}</Note>}<div className="op-fields">
     {keys.filter(k=>k!=='ref').map(k=>k==='dayCount'&&tiers?<React.Fragment key={k}>
      {input(k)}
      <TierEditor state={tiers} first={data.carry} change={(tierMetric,tiers)=>Data({...data,tierMetric,tiers})} ui={ui}/>
     </React.Fragment>:input(k))}
     {selectPool&&<ProjectHint {...{s,data,ui}}/>}
     {basis&&<BasisEditor {...{s,basis,ui,demo}} change={shares=>Data({...data,shares})}/>}
     {input('ref')}
     <HoldInput {...{s,t,data,ui}}/>
    </div>
    <Text label={L('核验原件 · 可选，仅保存文件指纹|Check evidence · Optional, only the file hash is saved')} field="proof" type="file" required={false}/>
    {keys.includes('bank')&&<Note>{L('仅登记已发生的银行交易，不发起银行指令。|Record confirmed bank activity only. No bank instruction is sent.')}</Note>}
    <button className="b ink balance" disabled={basis?.blocked||!!tiers?.issue}>{L('试算与核对|Preview')}<ChevronRight size={15}/></button>
   </form>
 }
 function waterfall(v){
   const {rows}=v
   if(hasBreakdown(v))return <DealRows {...{v,s,ui,demo}} names={namesById}/>
   return <Table head={['合同|Agreement','毛权益|Gross','返本|Capital','优先|Preference','追补|Catch-up','扣 Carry|Carry out','收 Carry|Carry in',(v.carryHeld?'获配总额|Entitlement':'应付|Payable')].map(L)}>{rows.map(r=><tr key={memberKey(r)}><td><b>{r.code}</b><small>{who(r.name)}</small></td>{['gross','principal','preferred','catchup','carry','carryIn','due'].map(k=><td key={k}>{cash(r[k])}</td>)}</tr>)}</Table>
 }
 function stats(parts){
  return <div className="stats op-stats">{parts.map(([k,n])=><div key={k}><small>{L(k)}</small><b>{n}</b></div>)}</div>
 }
 function summary(v){
   const d=v.data||{}
   function displayField(k,n){
    if(k==='project'&&(selectPool||t==='deal_terms'))return n?poolName(s,n,v.poolName):L('全部项目|All projects')
    return namesById[n]||opts[k]?.find(([value])=>value===n)?.[1]||n
   }
   return <>
    {item&&<div className="linehead"><Pill value={stage(item)}/><small>R{item.version} · {who(item.author)}{item.checker&&' / '+who(item.checker)}{item.posted?' · JE-'+String(item.posted).padStart(6,'0'):''}</small></div>}
    {item?.note&&<Note bad>{item.note}</Note>}
    {t==='deal_policy'?<PolicyNote mode={d.expenseMode||v.expenseMode||(item&&item.id===s.dealPolicy?.id?s.dealPolicy.expenseMode:null)}/>:
     t==='deal_terms'?<TermsSummary {...{s,v,demo}} names={namesById}/>:
     v.allocations?<Allocations {...{v,s,ui,demo}}/>:v.delta!=null?<CarrySummary {...{s,v,ui,demo}} names={namesById}/>:v.rows?<>
     {hasBreakdown(v)&&<PoolSummary {...{v,s,ui}}/>}
     {stats([['分配总额|Pool',fmt(v.amount)],['返还本金|Capital',fmt(v.principal)],['优先回报|Preference',fmt(v.preferred)],['Carry',fmt(v.carry)]])}
     <HoldQuote {...{v,ui}}/>
     {waterfall(v)}
     {v.releaseCarry!=null&&<Row k={L('本次核销预提 Carry|Carry provision released')} v={fmt(v.releaseCarry)}/>}
     {v.carryMovement?.length>0&&hasBreakdown(v)&&<details className="deal-trace"><summary>{L('核销明细|Provision released by agreement')}</summary>
      <DealRows v={{...v,rows:v.carryMovement}} {...{s,ui,demo}} names={namesById} movement/>
     </details>}
     {!hasBreakdown(v)&&<details><summary>{L('计提依据与历史|Accrual basis and history')}</summary>{v.rows.map(r=><Row key={memberKey(r)} k={r.code}><small>{L('投资实缴 / 管理费 / 优先基数|Investment / fee / preference base')} {fmt(r.paidInvestment)} / {fmt(r.paidFees)} / {fmt(r.prefBase)}</small><span>{fmt(r.basis)} · {pct(r.hurdle)} / {pct(r.rate)} / {pct(r.catchRate)}</span><small>{L('未返本金 · 优先率 / Carry / 追补|Unreturned · hurdle / carry / catch-up')}</small><small>{L('累计优先 / 已付优先|Accrued / prior preference')} {fmt(r.accrued)} / {fmt(r.priorPref)} · {namesById[r.terms]}</small></Row>)}</details>}
    </>:<>
      <Row k={L('业务金额 · CNY|Event amount · CNY')} v={fmt(v.amount)}/>
      {t==='hold_return'&&<><Row k={L('原分配批次|Distribution')} v={v.batch}/><Row k={L('原受益 GP → 来源 LP|Original GP → source LP')} v={v.fromGP+' → '+v.code}/><Row k={L('转付后该户留存|Balance after redirection')} v={fmt(v.remaining)}/></>}
      {t==='hold_release'&&<><Row k={L('来源 LP → 受益 GP|Source LP → recipient GP')} v={v.charged+' → '+v.code}/><Row k={L('解付后该户留存|Balance after release')} v={fmt(v.remaining)}/></>}
      {v.priorMark&&<Row k={L('历史月末补录，下一估值日|Backfilled month end, next mark')} v={v.priorMark.next}/>}
      {v.position&&<><Row k={L('估值对应持仓|Units being valued')} v={fmt(v.position.units)}/><Row k={L('剩余持仓成本|Remaining cost')} v={fmt(v.position.cost)}/></>}
      {v.settlement&&<><Row k={L('付款 LP → 受益 LP|Paying LP → receiving LP')} v={v.payer+' → '+v.beneficiary}/><Row k={L('本次后余额|Balance after posting')} v={fmt(v.remaining)}/></>}
      {Object.entries({cost:'结转成本|Cost released',realized:'已实现损益|Realized gain',variance:'发票差额|Invoice variance',offset:'抵预付|Prepayment applied',premium:'单列补偿试算|Separate premium estimate',carryPaid:'其中 Carry|Carry component'}).map(([k,l])=>v[k]!=null&&<Row key={k} k={L(l)} v={fmt(v[k])}/>)}
    </>}
    {t==='terms'&&!v.data&&v.terms?.tiers?.length>0&&<TermsSummary {...{s,v,demo}} names={namesById}/>}
    <TierSchedule terms={v.terms}/>
    {v.refunds?.length>0&&<><PoolSummary {...{v,s,ui}}/><h3>{L('回拨返还池 · 分户归属|Clawback refunds by agreement')}</h3>{v.refunds.map(r=><Row key={r.interest} k={namesById[r.interest]||r.code} v={fmt(r.amount)}/>)}</>}
    {v.schedule&&<Table head={['起始|From','期末|Through','天数|Days','提醒日|Reminder','应计|Accrual'].map(L)}>{v.schedule.map(r=><tr key={r.period}><td>{r.start}</td><td>{r.period}</td><td>{r.days}</td><td>{r.reminder}</td><td>{fmt(r.amount)}</td></tr>)}</Table>}
    {v.lines.length>0&&<><h3 className="balance">{L('记账凭证 · CNY|Journal · CNY')}</h3>
     <Table head={['科目原名|Source account','借方|Debit','贷方|Credit'].map(L)}>{v.lines.map((l,i)=><tr key={i}><td>{account(l.account,demo)}{l.project&&<small>{poolName(s,l.project,l.poolName)}{l.contract&&' · '+l.contract}</small>}</td><td>{l.dr_cr==='D'?fmt(l.amount_cents):'—'}</td><td>{l.dr_cr==='C'?fmt(l.amount_cents):'—'}</td></tr>)}</Table></>}
    {Object.entries(d).filter(([k])=>!['type','shares','tierMetric','tiers'].includes(k)).map(([k,n])=><Row key={k} k={label(k)} v={displayField(k,n)}/>)}
    {v.signature&&<small className="op-hash">SHA-256　{v.signature}</small>}
   </>
 }
 function finish(path,params,message){
   run(async()=>{
      await call(path,params)
      open();say(L(message));Filter('all');Query('')
      await load()
   })
 }
 function controls(){
   if(!item)return <div className="flex end action">
      <B i={ArrowLeft} onClick={()=>{View(null);Err('')}}>{L('调整参数|Edit')}</B>
      <B kind="ink" onClick={()=>finish('op_submit',{data:view.data,signature:view.signature},'已提交运营复核|Submitted for review')}>{L('提交复核|Submit for review')}</B>
    </div>
   const code=stage(item),args={id:item.id,version:item.version},maker=item.creator===u.id
   if(decision){
      const negative=['reject','op_void','op_return'].includes(decision)
      const title={approve:'确认通过|Confirm approval',reject:'确认退回|Confirm return',post:'确认过账|Confirm posting',op_void:'确认撤回|Confirm withdrawal',op_return:'退回经办|Return to preparer'}[decision]
      return <form onSubmit={e=>{
        e.preventDefault()
        const note=new FormData(e.currentTarget).get('note')||''
        finish(['reject','approve'].includes(decision)?'op_review':decision,{...args,accept:decision==='approve',note},negative?'已记录处理意见|Decision saved':decision==='post'?'已记入本地总账|Posted to ledger':'已复核|Approved')
      }}>{negative?<Text label={L('处理原因|Reason')} field="note" maxLength={200}/>:<label className="tick balance"><input type="checkbox" required/>{L('已核对依据、日期、分户金额及凭证。|I checked the evidence, dates, allocations and entry.')}</label>}
      <div className="flex end action"><B onClick={()=>Decision('')}>{L('取消|Cancel')}</B><button className="b ink">{L(title)}</button></div></form>
   }
   return <div className="flex end action">
    {prepare&&maker&&['pending','returned'].includes(code)&&<B onClick={()=>Decision('op_void')}>{L('撤回|Withdraw')}</B>}
    {prepare&&maker&&['returned','void'].includes(code)&&dealAction(t,s)&&<B kind="ink" onClick={()=>start(t,{...item.payload.data,number:''})}>{L('补正并新建|Correct and refile')}</B>}
    {review&&!maker&&code==='pending'&&<><B onClick={()=>Decision('reject')}>{L('退回|Return')}</B><B i={Check} kind="ink" onClick={()=>Decision('approve')}>{L('通过|Approve')}</B></>}
    {review&&!maker&&code==='post'&&<><B onClick={()=>Decision('op_return')}>{L('退回|Return')}</B><B kind="ink" onClick={()=>Decision('post')}>{L('核对过账|Check and post')}</B></>}
   </div>
 }
 function recordLabel(v){
    const pools=recordPools(s,v)
    const name=who(v.name||v.data?.name)
    if(!pools.length)return name||'—'
    return <span className="deal-reference">{pools.slice(0,3).join(' · ')}{pools.length>3&&' +'+(pools.length-3)}{name&&!pools.includes(name)&&<small>{name}</small>}</span>
 }
 function log(){
    const list=records.filter(r=>(!tab||actions[tab].includes(r.payload.type))&&(filter==='all'||stage(r)===filter)&&
       [r.number,r.payload.name,who(r.author),r.payload.bank,L(types[r.payload.type]),...recordPools(s,r.payload)].join(' ').toLowerCase().includes(query.toLowerCase()))
    return <section className="op-log">
     <div className="linehead"><h3>{L('事项记录|Event history')} <sup>{list.length}</sup></h3>
      <div className="flex"><input type="search" value={query} onChange={e=>Query(e.target.value)} placeholder={L('编号、名称或经办人|Search records')}/>
      <select aria-label={L('状态筛选|Filter status')} value={filter} onChange={e=>Filter(e.target.value)}>{['all','pending','post','approved','posted','returned','void'].map(k=><option key={k} value={k}>{k==='all'?L('全部状态|All states'):L(status[k])}</option>)}</select></div></div>
     {!list.length?<Empty>{L('暂无符合条件的事项|No matching events')}</Empty>:<Table head={['生效日|Date','事项 / 编号|Event / ID','关联对象|Reference','金额 · CNY|Amount · CNY','经办 / 复核|Preparer / reviewer','状态|Status','操作|Action'].map(L)}>
       {list.map(r=><tr key={r.id}><td>{r.payload.day}</td><td><b>{L(types[r.payload.type])}</b><small>{r.number} · R{r.version}</small></td><td>{recordLabel(r.payload)}</td><td>{fmt(r.payload.amount)}{r.payload.policyId&&r.payload.delta!=null&&<small>{L('净变动 |Net change ')}{fmt(r.payload.delta)}</small>}</td><td>{who(r.author)} / {who(r.checker)||'—'}</td><td><Pill value={stage(r)}/></td><td><B kind="link" onClick={()=>open('detail',r.id)}>{L('查看|View')}<ArrowUpRight size={14}/></B></td></tr>)}
      </Table>}
    </section>
 }
 function alerts(){
    return <div className="op-alerts">
      {reminders.map(r=><div className="linehead" key={r.plan+r.period}><span>{r.name} · {r.period}　{cash(r.amount)}</span>
       {prepare&&r.ready?<B kind="link" onClick={()=>start('accrue',{period:r.period,day:r.period<=s.cutoff?at:r.period,plan:r.plan})}>{L('计提|Accrue')} <ChevronRight size={14}/></B>:<small>{L(r.ready?'待计提|Due':'即将到期|Upcoming')}</small>}</div>)}
      {!reminders.length&&<small>{L('暂无待计提费用|No accruals due')}</small>}
    </div>
 }
 function overview(){
    return <>
    {stats([['银行存款|Bank cash',fmt(s.cash)],['未结费用|Expense liabilities',fmt(s.feesDue)],['应付分配|Distribution liabilities',fmt(s.reserved)],['可用资金 · CNY|Available · CNY',fmt(s.available)]])}
    <div className="op-grid"><section><div className="linehead"><h3>{L('待处理事项|Pending actions')} <sup>{queue.length}</sup></h3></div>
     {queue.slice(0,6).map(r=><button key={r.id} className="item" onClick={()=>open('detail',r.id)}><span><b>{r.number}　{L(types[r.payload.type])}</b><small>{who(r.author)} · {fmt(r.payload.amount)}</small></span><Pill value={stage(r)}/><ArrowUpRight size={15}/></button>)}
     {!queue.length&&<small>{L('当前没有待复核或待过账事项。|No events awaiting review or posting.')}</small>}
     {canSee(1)&&people.filter(p=>p.status!=='admitted'||p.expires<=new Date(Date.parse(at)+30*86400000).toISOString().slice(0,10)).map(p=><button className="item" key={p.id} onClick={()=>navigate(1)}><span>KYC · {who(p.name)}　{p.expires}</span><Pill value={p.status}/></button>)}
    </section><section><div className="linehead"><h3>{L('费用日历|Expense calendar')}</h3><CalendarDays size={17}/></div>{alerts()}</section></div></>
 }
 function kyc(){
    return <>
     <div className="linehead"><p>{L('合同核准后办理签回、KYC 与接纳。到期前 30 天列入待办。|Clear signed agreements after approval. Expiries appear 30 days in advance.')}</p><B onClick={()=>go(1)}>{L('合同登记|Investor agreements')}</B></div>
     <Table head={['合同|Agreement','投资人|Investor','类别|Class','认缴|Commitment','年费率|Annual fee','生效日|Effective','到期日|Expiry','准入|Clearance','操作|Action'].map(L)}>{people.map(a=><tr key={a.id}><td>{a.code}</td><td>{who(a.name)}</td><td>{a.kind}</td><td>{fmt(a.commit)}</td><td>{pct(a.rate)}</td><td>{a.effective}</td><td>{a.expires||'—'}</td><td><Pill value={a.status}/></td><td>{prepare&&<B kind="link" onClick={()=>start('kyc',{interest:a.id})}>{L(a.expires?'更新|Renew':'办理|Start')}</B>}</td></tr>)}</Table></>
 }
 function investments(){
    return <>
     <Vehicles {...{u,demo,say,ui}} request={call} asof={at}/>
     <Table head={['标的 / 轮次|Project','剩余数量|Units','累计投入|Invested','剩余成本|Cost','已实现损益|Realized','已收|Received','应收|Outstanding','剩余估值|Fair value'].map(L)}>{projects.map(a=><tr key={a.id}><td><b>{a.name}</b><small>{a.instrument}</small></td>{['units','invested','cost','realized','received','receivable'].map(k=><td key={k}>{fmt(a[k])}</td>)}<td>{a.value==null?L('待估值|Value needed'):fmt(a.value)}<small>{a.valuation}</small></td></tr>)}</Table>
     <details><summary>{L('投资批次与尾款|Lots and outstanding proceeds')}</summary>
     {s.lots.map(x=><Row key={x.id} k={x.number+' · '+namesById[x.project]} v={cash(x.units)+' / '+cash(x.cost)}/>)}
     {s.sales.map(x=><Row key={x.id} k={x.number} v={L('待收 |Due ')+fmt(x.remaining)}/>)}</details></>
 }
 function expenses(){
    return <><Table head={['计划 / 供应商|Plan / vendor','累计预提|Accrued','待核票|Unbilled','发票|Invoiced','剩余预付|Prepaid','已付|Paid','应付|Due'].map(L)}>{plans.map(b=><tr key={b.id}><td>{b.name}<small>{b.vendor}</small></td>{['accrued','unbilled','invoiced','prepaid','paid','due'].map(k=><td key={k}>{fmt(b[k])}</td>)}</tr>)}</Table>{alerts()}</>
 }
 function terms(){
    return <>{canCreate('deal_policy')&&<DealBook s={s} ui={ui} names={namesById} demo={demo}/>}<Participation s={s} names={namesById} ui={ui} demo={demo}/>
    {s.premiums.length>0&&<section className="je-desk"><div className="je-inner">
     <div className="linehead"><h3>{L('补偿利息台账|Partner equalisation')}</h3><b>{L('已收未付|Held for LPs')}　{fmt(s.premiumHeld)}</b></div>
     <p>{L('按合约代收代付，待付余额不可投资或分配。不计入出资、基金收益或投资回报率。|Held balances are unavailable for investments or distributions. Agency flows are excluded from contributions, income and returns.')}</p>
     <Table head={['条款|Terms','付款 → 受益|Payer → recipient','应收|Due','累计已收|Received','累计已付|Remitted','未收|Outstanding','待付|Held'].map(L)}>{s.premiums.map(x=><tr key={x.id}>
       <td>{x.number}<small>{x.start} → {x.end} · {x.dayCount}</small></td><td>{namesById[x.payer]}<small>→ {namesById[x.beneficiary]}</small></td>
       {['amount','received','paid','outstanding','held'].map(k=><td key={k}>{fmt(x[k])}</td>)}
     </tr>)}</Table></div></section>}</>
 }
 function distributionsView(){
   return <>{stats([['银行存款|Bank cash',fmt(s.cash)],['待付分配|Unpaid',fmt(s.reserved)],['可分配上限|Available cash',fmt(s.available)],['已付 Carry 净额|Net carry paid',fmt(people.reduce((n,x)=>n+x.carryPaid,0))]])}
     <HoldRegister {...{s,ui,prepare,start}}/>
     {distributions.slice().reverse().map(b=><details className="award-book" key={b.id}><summary>{b.number} · {b.day}{b.project&&' · '+poolName(s,b.project,b.poolName)}　{L('未付 |Unpaid ')}{fmt(b.remaining)}</summary>{b.project&&<PoolSummary v={b} {...{s,ui}}/>}<HoldQuote v={b} ui={ui}/>{waterfall(b)}
     {b.rows.map(r=><Row key={memberKey(r)} k={who(r.name)}><span>{L('未付 |Unpaid ')}{fmt(r.remaining)}</span>{r.transferred>0&&<b className="hold-current">{L('转入应付 |Redirected in ')}{fmt(r.transferred)}</b>}{r.redirected>0&&<b className="hold-current">{L('已转给 LP |Redirected to LP ')}{fmt(r.redirected)}</b>}{r.retained>0&&<b className="hold-current">{L('当前可付 |Available now ')}{fmt(payable(r))}</b>}{prepare&&payable(r)>0&&<B kind="link" onClick={()=>start('payout',{interest:r.interest,distribution:b.id,amount:(payable(r)/100).toFixed(2)})}>{L('登记付款|Record payout')}</B>}</Row>)}</details>)}
    <CarryReview {...{s,ui}} canExport={prepare||review}/>
    {u.scope==='all'&&(prepare||review)&&<div className="linehead"><small>{L('分配凭证过账后，在报告与分发按户制作通知。|Post the allocation before preparing investor notices.')}</small><B onClick={()=>go(7)}>{L('分配通知|Distribution notices')} <ArrowUpRight size={14}/></B></div>}
   </>
 }
 function performance(){
   const display=(m,k)=>k==='irr'?m.irr.rate==null?L(reasons[m.irr.status]):(m.irr.rate*100).toFixed(2)+'%':
     ['paid','received','nav'].includes(k)?fmt(m[k]):m[k]==null?'—':m[k].toFixed(4)+'×'
   const badge=s.cutoff>=at?'已锁期|Closed':'开放期试算|Open period'
   
   return <>
    {stats([['基金净 XIRR|Fund net XIRR',display(metrics[0],'irr')],['DPI',display(metrics[0],'dpi')],['RVPI',display(metrics[0],'rvpi')],['TVPI',display(metrics[0],'tvpi')]])}
    <div className="linehead"><div><h3>{L('截至 |As of ')}{at}　·　{L(badge)}</h3>
    <small>{L('项目按实际收付加剩余估值及应收。基金含 GP 自投，按总账与估值计算假设清算净额。|Projects use cash, marks and receivables. Fund NAV includes GP capital and uses the ledger and valuations net of hypothetical Carry.')}</small></div>
    {(prepare||review)&&<B i={Download} kind="ink" disabled={!columns.length} onClick={()=>run(async()=>{await call('op_report',{asof:at,columns});say(L('已导出工作簿|Workbook exported'))})}>{L('导出 Excel|Export Excel')}</B>}</div>
    <NavBridge s={s} ui={ui}/>
    <div className="op-checks">{Object.keys(cols).map(k=><label key={k}><input type="checkbox" checked={columns.includes(k)} onChange={e=>Columns(e.target.checked?[...columns,k]:columns.filter(c=>c!==k))}/>{L(cols[k])}</label>)}</div>
    <Table head={[L('层级 / 名称|Scope / Name'),...columns.map(k=>L(cols[k])),L('明细|Details')]}>
     {metrics.map(m=><tr key={m.id}><td><b>{who(m.name)}</b><small>{english()?m.scope:({fund:'基金',project:'项目'}[m.scope]||m.scope)}</small></td>{columns.map(k=><td key={k}>{display(m,k)}</td>)}<td><B kind="link" onClick={()=>open('flows',m.id)}>{L('现金流|Cash flows')}</B></td></tr>)}
    </Table><Note>{L('XIRR 按实际日期、每年 365 天计算，多解时不选取单一结果。勾选字段可调整报表列及顺序。|XIRR uses actual dates and a 365-day year. Ambiguous rates are flagged. Toggle columns to reorder the report.')}</Note></>
 }
 function flows(){
   const m=metrics.find(x=>x.id===id)
   if(!m)return null
   return <><h3>{who(m.name)} · {m.scope}</h3><Row k="XIRR" v={m.irr.rate==null?L(reasons[m.irr.status]):(m.irr.rate*100).toFixed(5)+'%'}/>
   <Table head={['日期|Date','来源|Source','现金流 · CNY|Signed CNY'].map(L)}>{m.flows.map(([d,n,k],i)=><tr key={i}><td>{d}</td><td>{k}</td><td>{fmt(n)}</td></tr>)}</Table></>
 }
 return <div className="ops">
  <div className="op-tabs">{tabs.map((title,k)=>canSee(k)&&<button type="button" key={k} aria-pressed={tab===k} onClick={()=>navigate(k)}>{L(title)}{k===0&&!!queue.length&&<sup>{queue.length}</sup>}</button>)}</div>
  <div className="op-bar"><div className="flex">
   {prepare&&actions[tab].filter(k=>canCreate(k)&&dealAction(k,s)).map((k,i)=><B key={k} kind={i===0?'ink':''} i={i===0?Plus:null} onClick={()=>start(k)}>{L(types[k])}</B>)}
   {!tab&&<small>{L('余额及日历按截止日查看，事项记录含全部日期。|Balances and reminders use the cutoff. History covers all dates.')}</small>}
   </div>
   <label>{L('截止日|As of')}<input type="date" value={at} onChange={e=>{if(e.target.value)At(e.target.value)}}/></label>
  </div>
  {!modal&&err}
  <div key={tab} className="fade">{[overview,kyc,investments,expenses,terms,distributionsView,performance][tab]()}
    {tab!==6&&log()}</div>
  <Dialog.Root open={!!modal} onOpenChange={b=>{if(!b&&!busy)open()}}>
    <Dialog.Portal><Dialog.Overlay className="veil"/><Dialog.Content className={'drawer op-panel '+(current?.rows?'wide':'')} aria-describedby={undefined}>
      <div className="linehead"><div><small>{who(s.fundName)}　/　{item?.number||L('运营|Operations')}</small><Dialog.Title>{modal==='flows'?L('有符号现金流|Signed cash flows'):L(types[t])}</Dialog.Title></div>
       <div className="flex"><Language/><Dialog.Close aria-label={L('关闭|Close')}><X size={19}/></Dialog.Close></div></div>
      <fieldset disabled={busy}>{modal==='flows'?flows():current?<div className="fade">{summary(current)}{controls()}</div>:modal==='new'?editor():null}</fieldset>
      {error&&<div ref={errorBox} tabIndex={-1}>{err}</div>}
    </Dialog.Content></Dialog.Portal>
  </Dialog.Root>
  {busy&&<div className="toast" role="status">{L('处理中…|Working…')}</div>}
 </div>
}
