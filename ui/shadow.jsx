import React,{useState,useRef} from 'react'
import {FileCheck2,Download,LoaderCircle,ChevronDown,Check,TriangleAlert} from 'lucide-react'
import {english,explain} from './i18n.jsx'
import './shadow.css'
const t=(zh,en)=>english()?en:zh
const num=n=>n==null?'—':(n/100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})
const names={
  bankFlow:['银行收付重算','Bank movements'],bankLink:['流水关联待核','Bank links to review'],valuationDate:['估值日期','Valuation dates'],
  soiMap:['投资科目映射','SOI scope'],soiCost:['投资成本与 TB','Cost vs TB'],soiFair:['公允价值与 TB','Fair value vs TB'],
  soiRealized:['同期已实现损益','Realized P/L vs TB'],soiMovement:['成本发生与投资凭证','Cost movements vs investment JE'],
  brokerSummary:['券商摘要与明细','Broker summary vs detail'],
  brokerQty:['券商持仓数量','Broker quantity'],brokerKey:['券商标的匹配','Broker identity'],brokerDate:['券商截止日依据','Broker date evidence'],brokerUSD:['券商美元市值','Broker USD value'],
  fx:['导出汇率','Reported FX'],je:['JE 逐行','Journal lines'],tb:['全科目 TB','Trial balance'],native:['双引擎逐科目','Native vs. 0092'],
  voucher:['凭证平衡','Voucher balances'],engine:['重算条件','Engine checks'],cashSource:['资金凭证重放','Cash vouchers'],
  investmentSource:['投资凭证重放','Investment vouchers'],bank:['银行余额','Bank checkpoints'],entity:['主体范围','Entity scope'],
  soi:['SOI 投资匹配','Investment identity'],quantity:['持仓数量','Quantity'],cost_usd:['投资成本','Cost'],
  fair_value_usd:['公允价值','Fair value'],unrealized_usd:['未实现损益','Unrealized'],realized_usd:['已实现损益','Realized'],
  originalOpening:['原前期末对本期初','Original carry-forward'],replayedOpening:['本版重算对本期初','Replayed carry-forward'],
  previousJE:['前期凭证版本对照','Prior journal versions'],movementBridge:['凭证变动对期初差额','Movement vs. opening difference']
}
const type=k=>names[k]?t(...names[k]):k
const encode=f=>new Promise((resolve,reject)=>{
  const reader=new FileReader()
  reader.onerror=()=>reject(Error(t('副本读取失败','File read failed')))
  reader.onload=()=>resolve(reader.result.split(',')[1])
  reader.readAsDataURL(f)
})
export default function Shadow({u,request,month,say,ui}){
  if(!['prepare','review'].includes(u.role)||!['all','ledger'].includes(u.scope||'all'))return null
  return <Panel key={[u.id,u.fund,u.duty,u.role,month].join('-')} {...{request,month,say,ui}}/>
}
function Panel({request,month,say,ui}){
  const {B,Table}=ui, [yy,mm]=month.split('-').map(Number)
  const [dates,Dates]=useState({start:month+'-01',end:month+'-'+new Date(yy,mm,0).getDate(),soiStart:'',priorStart:''})
  const [files,Files]=useState({}),[report,Report]=useState(null),[err,Err]=useState(''),[busy,Busy]=useState(false)
  const work=useRef(false)
  function reset(){Report(null);Err('')}
  function period(k,zh,en){return <label>{t(zh,en)}<span className="fh-date-field">
    <input type="date" value={dates[k]} disabled={busy} onChange={e=>{reset();Dates({...dates,[k]:e.target.value})}}/>
    {!dates[k]&&<span aria-hidden>{t('年 / 月 / 日','YYYY-MM-DD')}</span>}
  </span></label>}
  function select(k,label,multi=false){
    return <label className={'fh-file'+(files[k]?.length?' chosen':'')}><small>{label}</small>
      <span>{!files[k]?.length?t('选择文件','Select file'):files[k].length===1?files[k][0].name:files[k].length+t(' 份工作簿',' workbooks')}</span>
      <input type="file" aria-label={label} accept={multi?'.xlsx':'.sqlite3,.sqlite,.db'} multiple={multi} disabled={busy} onChange={e=>{reset();Files({...files,[k]:Array.from(e.target.files)})}}/></label>
  }
  async function run(download){
    if(work.current)return
    work.current=true;Busy(true);Err('')
    if(!download)Report(null)
    try{
      const selected=Object.values(files).flat()
      if(!files.copy?.length)throw Error(t('先选择当前期间的独立数据库副本','Select a copy of the current period first.'))
      if(selected.reduce((n,x)=>n+x.size,0)>100*1024*1024)throw Error(t('一次核对最多 100 MB，请精简对照文件','Use up to 100 MB of files per review.'))
      if(files.prior?.length&&!dates.priorStart)throw Error(t('填写前期起日','Enter the previous period start.'))
      const body={...dates,copy:await encode(files.copy[0]),references:[]}
      if(files.prior?.length)body.prior=await encode(files.prior[0])
      for(const file of files.references||[])body.references.push({name:file.name,data:await encode(file)})
      if(download==='mapping'){await request('shadow_mapping',{...body,signature:report.signature});say(t('已生成科目映射模板','SOI template ready'))}
      else if(download){await request('shadow_book',{...body,signature:report.signature});say(t('已生成核对底稿','Comparison workbook ready'))}
      else Report(await request('shadow_preview',body))
    }catch(e){Err(explain(e.message))}finally{work.current=false;Busy(false)}
  }
  return <details className="fh-shadow"><summary><FileCheck2 size={16}/><b>{t('历史账套平行验证','Historical comparison')}</b><small>{t('只读副本','Read-only copies')}</small><ChevronDown size={15}/></summary>
    <p>{t('请选择已关闭账套的独立副本。核对只在本机内存运行，不导入用户、原始附件或凭证。下载件含明细，请妥善保存。','Select an independent copy made while the books were closed. Local checks use memory only. No accounts, source attachments or journal entries are imported. Protect downloaded details.')}</p>
    <div className="fh-dates">{period('start','JE / TB 起日','JE / TB start')}{period('end','截止日','Through')}{period('soiStart','SOI 起日 · 默认同上','SOI start · optional')}{period('priorStart','前期起日 · 可选','Prior start · optional')}</div>
    <div className="fh-files">{select('copy',t('本期 .sqlite3 副本','Current .sqlite3 copy'))}{select('prior',t('前期副本 · 可选','Prior copy · optional'))}{select('references',t('JE + TB、SOI · 可多选','JE + TB, SOI · optional'),true)}</div>
    <div className="fh-cta"><B i={busy?LoaderCircle:FileCheck2} disabled={busy||!files.copy?.length} onClick={()=>run(false)}>{busy?t('重算中…','Replaying…'):t('开始平行验证','Run comparison')}</B>
    {report&&report.books.some(b=>b.accounts>0)&&<B i={Download} disabled={busy} onClick={()=>run('mapping')}>{t('SOI 科目映射','SOI account mapping')}</B>}
    {report&&<B i={Download} disabled={busy} onClick={()=>run(true)}>{t('核对底稿','Download review')} · XLSX</B>}
    {!!Object.values(files).flat().length&&<B disabled={busy} kind="link" onClick={e=>{e.currentTarget.closest('details').querySelectorAll('input[type=file]').forEach(el=>el.value='');Files({});reset()}}>{t('清空选择','Clear selection')}</B>}</div>
    <small>{t('可选原版导出的配对凭证与全科目试算表，缺少对照时单列未核项。前期副本用于比较原期末、本期库重算期末与期初。','Select paired native JE and TB exports. Missing evidence remains visible. The prior copy compares original and replayed closings to current openings.')}</small>
    <div><B kind="link" i={Download} disabled={busy} onClick={()=>request('shadow_template',{}).catch(e=>Err(explain(e.message)))}>{t('下载券商持仓核对模板','Download broker position template')}</B>
      <small>{t('可与 JE、TB 和 SOI 工作簿一同选择。单户缺美元市值时，整个标的暂不计差额。','Select this alongside JE, TB and SOI exports. A missing USD value on any account excludes that security from the difference.')}</small></div>
    {err&&<p role="alert">{err}</p>}
    {report&&<div className="fade fh-result">
    <h4>{report.clear?<Check size={17}/>:<TriangleAlert size={17}/>}{report.clear?t('本次对照相符','Checks agree'):t('仍有差异或缺项','Differences or missing evidence')} · R{report.revision}</h4>
    <small>{report.start} → {report.end}　SOI {report.soiStart}　 SHA-256 {report.hash.slice(0,14)}…</small>
    {report.brokerTotals&&<p>{t('完整市值对照','Valuations compared')} {report.brokerTotals.compared} · {t('缺失','Missing')} {report.brokerTotals.missing} · {t('系统减券商','SOI less broker')} USD {report.brokerTotals.compared?num(report.brokerTotals.delta):'—'}</p>}
    <Table head={[t('核对项目','Check'),t('相符','Matched'),t('差异','Different'),t('未核','Missing'),t('范围外','Excluded')]}>{Object.entries(report.stats).map(([k,v])=><tr key={k}><td>{type(k)}</td>{['match','difference','gap','excluded'].map(i=><td key={i} className={v[i]&&['difference','gap'].includes(i)?'fh-gap':''}>{v[i]||'—'}</td>)}</tr>)}</Table>
    {report.costBridge?.length>0&&<details><summary>{t('投资明细与总账 · USD','SOI to general ledger · USD')}</summary>
    <p>{t('下载 SOI 科目映射。按主体逐行填写 G 列分类、H 列依据，将模板和原参考表一同选入后重算。核对差额为 TB 减 SOI。凭证线索只用于查找科目，不代表已确认映射。','Download SOI account mapping. Complete G and H for every account in an entity, then select it together with the references and rerun. Deltas are TB less SOI. Journal links are leads only.')}</p>
    <Table head={[t('主体','Entity'),t('分类','Scope'),t('已分类','Mapped'),t('成本线索差额','Indicative cost Δ'),t('成本差额','Cost Δ'),t('公允价值差额','Fair value Δ'),t('同期已实现差额','Realized Δ')]}>
     {report.costBridge.map(x=><tr key={x.entity}><td>{x.entity}</td><td>{({noTB:t('缺试算表','No TB'),unmapped:t('待映射','Unmapped'),incomplete:t('未完整','Incomplete'),conflict:t('分类冲突','Conflict'),mapped:t('已填分类','Mapped')})[x.scope]}</td><td>{x.mapped} / {x.lines}</td>
      {[x.linkedDelta,x.costDelta,x.fairDelta,x.realizedDelta].map((n,i)=><td key={i} className={n?'fh-gap':''}>{num(n)}</td>)}</tr>)}</Table>
    <small>{t('破折号表示证据不足、科目未单列或期间不一致。余额和损益分开核对。','A dash means the evidence, account breakdown or period is insufficient. Balances and period income are separate.')}</small>
    </details>}
    {report.bankLinks&&<details><summary>{t('逐笔银行流水来源','Bank source links')}</summary>
     <p>{t('凭证关联按同主体流水编号查找。未挂凭证的收付仍参与余额核对。应有余额与实末差额另列，各币种不可相加。','Match by entity and flow ID. The bank rollforward includes unlinked movements. Review each currency and the closing difference separately.')}</p>
     <Table head={[t('当期关联','In period'),t('跨期关联','Other periods'),t('未挂凭证','Unlinked'),t('需核对','Ambiguous')]}><tr>{['linked','outside','unlinked','ambiguous'].map(k=><td key={k}>{report.bankLinks[k]||0}</td>)}</tr></Table>
     {report.bankUnlinked&&<small>{t('未挂凭证按原状态列示，已排除或仅导入的流水不直接判定为漏账。','Unlinked flows by saved status. Excluded or imported lines do not establish a missing entry.')} {Object.entries(report.bankUnlinked).map(([k,n])=><span key={k}>　{t(({excluded:'已排除',imported:'已导入',bookable:'可制证',unmatched:'未匹配',error:'异常',pending:'待处理',booked:'已制证',generated:'已生成',other:'其他'})[k]||k,k)} {n}</span>)}</small>}
     <small>{t('下载核对底稿，在 Bank evidence、Bank activity 和 Bank link review 按主体及组号查找。','In the downloaded workbook, filter Bank evidence, Bank activity and Bank link review by entity and row.')}</small>
    </details>}
    {report.priceAges&&<div className="fh-ages">
     <h4>{t('估值日期核对','Valuation dates')} · {report.valuationReady?t('日期齐备','Dates covered'):t('有待复核','Review needed')}</h4>
     <p>{t('分开核对报表金额和估值日期。只认持仓表标注日或明细中被期末市值直接引用的估值日。日期相符仍需核实报价来源。','Dates are checked separately from amounts. Use the position date or the NAV row directly linked to the closing value. Check price sources separately.')}</p>
     <dl>{Object.entries({cutoff:t('截止日','At cutoff'),inPeriod:t('期内早于截止日','Earlier this period'),older:t('沿用前期','Prior period'),undated:t('缺日期','Undated'),missing:t('缺市值','Missing value'),blocked:t('受阻','Blocked'),closed:t('已退出或结清','Closed'),future:t('日期越界','Future date'),conflict:t('退出后余额待核','Exit imbalance')}).map(([k,l])=>report.priceAges[k]&&<div key={k}><dt>{l}</dt><dd>{report.priceAges[k]}</dd></div>)}</dl>
    </div>}
    {report.rateEvidence?.business&&<details><summary>{t('追查导出表缺失的汇率','Trace omitted exchange rates')}</summary>
     <p>{t('金额重算与汇率取证分别核对。整张凭证可重算，仍须核对缺失的原始报价。单行相符仅指原币及美元金额的绝对值，不确认多腿配对与费用分摊。','A reproducible posting can still lack a quoted exchange rate. A single linked flow verifies absolute native and USD amounts only, excluding group matching and fees.')}</p>
     <Table head={[t('业务重算','Business check'),t('整单复现','Replayed'),t('仅流水金额','Flow only'),t('差额','Different'),t('缺证','Missing'),t('冲突','Conflict')]}>
      <tr><td>{t('缺汇率的分录行','Rows lacking rates')}</td>{['replayed','flowOnly','difference','gap','conflict'].map(k=><td key={k}>{report.rateEvidence.business[k]||0}</td>)}</tr>
     </Table>
     <p>{t('按原流水或投资凭证保存值、同主体同日汇率分别折算。原始缺项保留，历史成本和损益另列。详见 FX source check。','Saved source and same-day rates are tested separately. Export gaps remain. Historical cost and gains are listed separately in FX source check.')}</p>
     <Table head={[t('口径','Basis'),t('相符','Matched'),t('差额','Different'),t('缺证','Missing'),t('冲突','Conflict'),t('历史成本','Historical cost'),t('损益','Derived'),t('指定美元额','Override')]}>
     {['saved','daily'].map(k=>{const a=report.rateEvidence[k];return <tr key={k}><td>{k==='saved'?t('原始保存值','Saved rate'):t('同日参考','Same-day rate')}</td>{[a.match,a.difference,(a.gap||0)+(a.unpaired||0),a.conflict,a.historical,a.derived,a.override].map((v,i)=><td key={i}>{v||'—'}</td>)}</tr>})}</Table>
    </details>}
    {report.openings.length>0&&<><h4>{t('期初差异 · USD','Opening differences · USD')}</h4><Table head={[t('主体','Entity'),t('科目','Account'),t('原期末','Original'),t('重算期末','Replayed'),t('本期初','Opening'),t('对原版','Change')]}>{report.openings.map((r,i)=><tr key={i}><td>{r[0]}</td><td>{r[1]}</td>{r.slice(2).map((n,k)=><td key={k}>{num(n)}</td>)}</tr>)}</Table></>}
    <details><summary>{t('主体和分录概况','Entities and journals')}</summary><Table head={[t('主体','Entity'),t('凭证','Vouchers'),t('分录','Lines'),t('科目','Accounts'),t('借方 USD','Debit USD'),t('贷方 USD','Credit USD')]}>{report.books.map((r,i)=><tr key={i}><td>{r.entity}</td><td>{r.vouchers}</td><td>{r.lines}</td><td>{r.accounts}</td><td>{num(r.debit)}</td><td>{num(r.credit)}</td></tr>)}</Table></details>
    {report.differences.length>0&&<details><summary>{t('查看差异 · 前 60 项','Differences · first 60')}</summary><Table head={[t('项目','Check'),t('主体','Entity'),t('定位','Key'),t('原表位置','Source'),t('详情','Detail')]}>{report.differences.map((r,i)=><tr key={i}><td>{type(r.kind)}</td><td>{r.book}</td><td>{r.key}</td><td>{r.location}</td><td>{r.note}</td></tr>)}</Table></details>}
    {report.changes?.length>0&&<details><summary>{t('前期凭证变化 · 前 100 张','Prior journal changes · first 100')}</summary>
      <Table head={[t('主体','Entity'),t('变动','Change'),t('原编号','Prior number'),t('原借方 USD','Prior DR USD'),t('本版编号','Current number'),t('本版借方 USD','Current DR USD')]}>
        {report.changes.map((r,i)=><tr key={i}><td>{r[0]}</td><td>{english()?r[2]:({added:'新增',removed:'移除',changed:'更改'})[r[2]]}</td><td>{r[3]||'—'}</td><td>{num(r[6])}</td><td>{r[7]||'—'}</td><td>{num(r[10])}</td></tr>)}</Table>
      </details>}
    </div>}
  </details>
}
