import Delivery,{Addresses,DraftReview} from './delivery.jsx'
import Statements from './statements.jsx'
import Accounting,{OriginalLines} from './accounting.jsx'
import {eventTitle} from './operations.jsx'
import {tr,english,Language,explain,sample,account} from './i18n.jsx'
import React,{useEffect,useState as use,useRef} from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import {X,Check,Plus,ArrowRight,FileSpreadsheet,ArrowUpRight,LockKeyhole,Download,Mail,FileText,RefreshCw} from 'lucide-react'
function bytes(file){
 if(!file?.size)return ''
 if(file.size>5000000)throw Error("单个文件不得超过 5 MB")
 return new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(String(r.result).split(',')[1]);r.onerror=()=>reject(Error("文件读取失败"));r.readAsDataURL(file)})
}
export default function Stage({u,page,approved,demo,prepare,review,ir,api,load,say,go,ui}){
 approved=[...approved,...(u.distributions||[]).map(d=>({...d,dist:true,payload:{rows:d.rows,quarter:english()?'Distribution':'收益分配'}}))]
 const states={prepared:tr("已校验"),pending:tr("待核准"),approved:tr("已核准"),returned:tr("已退回"),superseded:tr("历史版")}
const draft={manual_saved:english()?'Manually confirmed saved':'已人工确认保存',manual_absent:english()?'Absent · new revision required':'确认未保存 · 需重制',creating:tr("保存状态待核实"),saved:tr("已保存并回读"),unknown:tr("结果待核实"),failed:tr("未保存，请检查临时目录与 Outlook")}
 const nameOf=v=>sample(v,demo)
 const {B,Table,Empty,Note,Text,Select,Row,Tag,cash,today}=ui
 const records=[...(u.linkedJournals||[]),...u.items.filter(i=>['journal','manual'].includes(i.kind))],waiting=records.filter(i=>i.status==='approved'&&!i.posted)
 const [month,Month]=use((waiting[0]?.payload.day||records[0]?.payload.day||today).slice(0,7)),[gl,GL]=use(null),[error,Err]=use(''),[busy,Busy]=use(false),[panel,Panel]=use(''),[item,Item]=use(null),[count,Count]=use(2),[cfg,Cfg]=use(null),[decision,Decide]=use(''),[mode,Mode]=use('todo'),[seen,Seen]=use(''),[note,Notify]=use('')
 const token=useRef(0),flight=useRef(false)
 const f=u.fund
 const request=(path,data={})=>api(path,{...data,fund:f,asUser:u.id})
 useEffect(()=>{
  if(page!==6)return
  const n=++token.current
  if(gl?.fund!==f||gl?.month!==month)GL(null)
  request('ledger',{month,precheck:review}).then(res=>{if(n===token.current)GL(res)}).catch(e=>Err(e.message))
  return ()=>{token.current++}
 },[month,u,page])
 const jobs=u.packets.filter(j=>j.status!=='superseded')
 const packet=u.packets.find(j=>j.id===item),a=records.find(i=>i.id===item)
 function open(p='',id=null){Panel(p);Item(id);Err('');Notify('');Decide('');Count(2);Seen('')}
 async function run(fn){
  if(flight.current)return
  flight.current=true;Busy(true);Err('');Notify('')
  try{await fn()}catch(e){Err(e.message);if(e.status===401)location.reload()}
  finally{Busy(false);flight.current=false}
 }
 function submit(path,data,msg){run(async()=>{await request(path,data);await load();open();say(msg)})}
 function download(path,data){
  run(async()=>{await request(path,data)
   if(data.format==='pdf')Seen(data.id)
   if(panel)Notify("文件已生成，请在浏览器下载中核对。");else say(tr("已导出，请查看下载文件"))})
 }
 function ledger(){
  if(!gl)return <Empty>{tr("正在读取总账…")}</Empty>
  const inBook=records.filter(x=>x.posted&&x.payload.day.slice(0,7)===month)
  const list=mode==='todo'?waiting:inBook
  return <>
   <div className="linehead"><div><h3>{tr("科目试算")}</h3><p>{tr("按银行入账日或凭证日期归期 · 人民币元 · 余额借正贷负")}</p></div>
   <div className="flex"><input type="month" aria-label={tr("账务月份")} min="2000-01" max="2099-12" value={month} onChange={e=>{if(e.target.value){Month(e.target.value);Err('')}}}/>
   {u.role!=='read'&&<B i={FileSpreadsheet} onClick={()=>download('book',{month})}>{tr("导出总账")}</B>}
   {prepare&&<B kind="ink" i={Plus} onClick={()=>open('manual')}>{tr("手工分录")}</B>}
   {review&&<B kind="ink" disabled={gl.end<=gl.cutoff||!gl.postedCount||!!gl.blocked.length} i={LockKeyhole} onClick={()=>open('close')}>{tr("锁定账期")}</B>}</div></div>
   <div className="stats">{[[tr("本月借方"),cash(gl.debit)],[tr("本月贷方"),cash(gl.credit)],[tr("本月凭证"),gl.entries.length+tr("张")],[tr("已锁至"),gl.cutoff||tr("暂未锁账")]].map(([k,n])=><div key={k}><small>{k}</small><b>{n}</b></div>)}</div>
   {gl.blocked.length>0&&<Note>{tr("截至")} {gl.end} {tr("仍有")} {gl.blocked.length} {tr("笔未处理，暂不能锁账。请在复核中心或下方核对")} {gl.blocked.slice(0,6).join(english()?', ':'、')}{english()?'.':'。'}</Note>}
   {u.scope==='all'&&<Statements key={'s'+u.id+u.fund} {...{u,request,month,Month,demo,say,ui}}/>}
   <Accounting key={u.id+u.fund} {...{u,request,load,month,demo,say,ui}}/>
   {gl.accounts.length>0&&<Table head={[tr("科目"),tr("期初余额"),tr("本期借方"),tr("本期贷方"),tr("期末余额")]}>{gl.accounts.map(l=><tr key={l.name}><td>{account(l.name,demo)}</td>{['opening','debit','credit','closing'].map(k=><td key={k}>{cash(l[k])}</td>)}</tr>)}</Table>}
   <div className="tabs balance"><button aria-pressed={mode==='todo'} onClick={()=>Mode('todo')}>{tr("全部待过账")}　{waiting.length}</button><button aria-pressed={mode==='book'} onClick={()=>Mode('book')}>{tr("本月已过账")}　{inBook.length}</button></div>
   {list.length?<Table head={[tr("凭证 / 来源"),tr("入账日"),tr("摘要"),tr("金额"),tr("复核人"),tr("操作")]}>{list.map(r=><tr key={r.id}><td><b>{r.number}</b><small>{r.posted?'JE-'+String(r.posted).padStart(6,'0'):tr("复核通过")}{r.reversed&&tr("· 已冲销")}</small></td><td>{r.payload.day}</td><td>{r.kind==='op'?eventTitle(r.payload.type)+' · '+r.number:r.payload.memo||nameOf(r.payload.name)+' · '+r.payload.call}</td><td>{cash(r.payload.amount)}</td><td>{nameOf(r.checker)}</td><td><B kind="link" onClick={()=>open('entry',r.id)}>{!r.posted&&review?tr("核对过账"):tr("凭证明细")}<ArrowUpRight size={14}/></B></td></tr>)}</Table>:<Empty>{mode==='todo'?tr("没有待过账的凭证。经办提交、独立复核后，凭证将在这里列出。"):tr("本月尚无已过账记录。")}</Empty>}
  </>
 }
 function entry(){
   const v=a.payload
   const reversed=records.some(i=>i.status!=='void'&&i.payload.original===a.id)
   return <><Row k={tr("凭证日期")} v={v.day}/><Row k={tr("来源")} v={a.number}/><Row k={tr("摘要")} v={a.kind==='op'?eventTitle(v.type)+' · '+a.number:v.memo||v.call+' · '+nameOf(v.name)}/><Row k={tr("经办 / 复核")} v={nameOf(a.author)+'　/　'+nameOf(a.checker)}/>
    <Table head={[tr("科目"),tr("借方"),tr("贷方")]}>{v.lines.map((l,i)=><tr key={i}><td>{account(l.account,demo)}</td><td>{l.dr_cr==='D'?cash(l.amount_cents):'—'}</td><td>{l.dr_cr==='C'?cash(l.amount_cents):'—'}</td></tr>)}</Table>
    <OriginalLines v={v} demo={demo} Table={Table}/>
    <Note>{tr("本地账簿独立保存，过账后只能用反向分录更正。收款冲销过账后会同步恢复可匹配金额。")}</Note>
    {a.kind==='op'&&<Note>{english()?'Linked operations entry. Use the event record to check the underlying evidence.':'此凭证关联运营事项，可在基金运营查看原始依据与分户明细。'}</Note>}
    {!a.posted&&review&&a.creator!==u.id&&<form onSubmit={e=>{e.preventDefault();Month(v.day.slice(0,7));submit('post',{id:a.id,version:a.version},tr("已记入本地总账"))}}>
     <label className="tick"><input type="checkbox" required/>{tr("已核对来源、科目和借贷金额")}</label><button className="b ink balance">{tr("确认过账")}</button></form>}
    {!a.posted&&review&&a.creator!==u.id&&<details className="fin-layout">
      <summary>{english()?'Return before posting':'过账前退回'}</summary>
      <form onSubmit={e=>{e.preventDefault();submit(a.kind==='op'?'op_return':'journal_return',{id:a.id,version:a.version,note:new FormData(e.currentTarget).get('reason')},english()?'Returned to preparer':'已退回原经办')}}>
        <Text field="reason" label={english()?'Reason for return':'退回原因'} maxLength={200}/>
        <button className="b">{tr("确认退回")}</button></form></details>}
    {prepare&&a.kind!=='op'&&a.posted&&!reversed&&!v.original&&<B onClick={()=>open('reverse',a.id)}>{tr("发起冲销")}</B>}
   </>
 }
 function manual(){
  const reverse=panel==='reverse'
  return <form onSubmit={e=>{e.preventDefault();const d=new FormData(e.currentTarget)
   const body={number:d.get('number'),day:d.get('day'),memo:d.get('memo')}
   if(reverse)body.original=item
   else body.lines=d.getAll('account').map((account,i)=>({account,side:d.getAll('side')[i],amount:d.getAll('amount')[i]}))
   submit(panel,body,tr("凭证已送独立复核"))
  }}>
   {reverse&&<Note>{tr("将对")} {a.number} {tr("全额反向记账，共")} {cash(a.payload.amount)} {tr("元。原凭证保留。")}</Note>}
   <div className="inputs"><Text field="number" label={tr("来源编号")} maxLength={40}/><Text field="day" label={tr("入账日期")} type="date" def={today}/></div>
   <Text field="memo" label={reverse?tr("冲销原因"):tr("凭证摘要")} maxLength={180}/>
   {!reverse&&<><div className="tit"><h3>{tr("会计分录 · CNY")}</h3><div className="flex"><B disabled={count<=2} onClick={()=>Count(count-1)}>{tr("移除末行")}</B><B disabled={count>=40} i={Plus} onClick={()=>Count(count+1)}>{tr("新增一行")}</B></div></div>
   {Array.from({length:count},(_,i)=><div className="jel" key={i}><select name="side" aria-label={tr("方向")} defaultValue={i===0?'D':'C'}><option value="D">{tr("借")}</option><option value="C">{tr("贷")}</option></select><input name="account" aria-label={tr("科目")} required placeholder={tr("科目名称")}/><input name="amount" aria-label={tr("金额")} required placeholder={tr("金额")} inputMode="decimal"/></div>)}
   <Note>{tr("请沿用本基金已有科目名称。系统逐分核对借贷平衡。")}</Note></>}
   <button className="b ink">{tr("提交凭证复核")}</button>
  </form>
 }
 function closePeriod(){
  return <form onSubmit={e=>{e.preventDefault();submit('close',{month,signature:gl.signature,precheck:gl.precheck,acceptWarnings:!!gl.warnings?.length},tr("已锁定并生成账务快照"))}}>
    <Note bad>{tr("锁账会冻结当前基金截至")} {gl.end} {tr("的所有历史入账日。此版本不提供反结账。请先核对期初与试算表，并备份工作区。")}</Note>
    {!!gl.warnings?.length&&<Note bad><b>{english()?'Resolve these items before closing for a monthly report.':'如需本月财报，请先处理以下差异再锁账。'}</b>
      <ul>{gl.warnings.map(w=><li key={w}>{explain(w)}</li>)}</ul>
      {!!gl.carryDelta&&<p>{english()?'Carry adjustment · CNY ':'Carry 待调金额 · 人民币 '}{cash(gl.carryDelta)}</p>}
      {english()?'Closing now freezes entries and prevents approval of the affected report.':'现在锁账将冻结历史入账日，相关报告将无法核准。'}</Note>}
    <Row k={tr("累计已过账")} v={gl.postedCount+tr("笔")}/><Row k={tr("本月借贷各计")} v={cash(gl.debit)}/><Row k={tr("账务快照")} v={gl.signature.slice(0,16)}/>
    {gl.hardStops?.length ? <Note bad>{gl.hardStops.some(x=>x.includes('FX review')||x.includes('Securities'))?(english()?'Closing blocked. Review the outstanding balances and valuations above.':'锁账已阻止。请核对上列未解决的余额、汇率或证券估值。'):(english()?'Closing blocked. Reconcile each project, LP and GP before trying again.':'锁账已阻止。请先完成项目归属、条款及 LP 和受益 GP 计提核对。')}</Note> : <><label className="tick balance"><input type="checkbox" required/>{tr("确认截至该月末的全部凭证已处理")}{!!gl.warnings?.length&&(english()?' and accept the reporting gaps':'，并确认已核对上述财报差异')}</label><button className="b ink">{tr("确认锁账")}</button></>}
   </form>
 }
 function begin(rec){
  const capital=rec||approved[0]
  const interest=capital.payload.rows.find(x=>x.due>0).interest
  Cfg({capital:capital.id,interest,cutoff:''})
  open('merge')
 }
 function documents(){
   if(u.scope==='reporting')return <Statements key={'s'+u.id+u.fund} {...{u,request,month,Month,demo,say,ui}}/>
   const choices=jobs.filter(b=>b.status==='approved')
  const list=mode==='old'?u.packets.filter(b=>b.status==='superseded'):mode==='ready'||ir?choices:jobs
  return <>
   <div className="linehead"><div><h3>{ir?tr("核准文件与草稿"):tr("分户文件")}</h3><p>{ir?tr("核对收件地址、正文和附件。系统不会自动发送邮件。"):tr("从核准批次生成缴款通知。锁账后可按合同和截止日制作收款对账单。")}</p></div>
   {prepare&&<B i={Plus} kind="ink" disabled={!approved.length} onClick={()=>begin()}>{tr("新建文件")}</B>}</div>
   {u.scope==='all'&&<Statements key={'s'+u.id+u.fund} {...{u,request,month,Month,demo,say,ui}}/>}
   <Delivery key={'d'+u.id+u.fund} {...{approved,u,request,ui,demo,load,say,bytes}} openPacket={open}/>
   <div className="docstrip">{[tr("底稿校验"),tr("合并与转档"),tr("独立核准"),tr("文件分发")].map((s,i)=><div key={s}><em>0{i+1}</em><b>{s}</b><small>{[tr("Excel · 合同与取数"),'Word · PDF',tr("复核当前版本"),'EML · Outlook'][i]}</small></div>)}</div>
   {!ir&&<div className="tabs balance">{[['todo',tr("当前文件"),jobs.length],['ready',tr("已核准"),choices.length],['old',tr("历史版本"),u.packets.length-jobs.length]].map(([k,s,n])=><button key={k} aria-pressed={mode===k} onClick={()=>Mode(k)}>{s}　{n}</button>)}</div>}
   {list.length?<Table head={[tr("批次 / 合同"),tr("投资者"),tr("文件"),tr("经办 / 复核"),tr("进度"),tr("操作")]}>{list.map(b=>{
    const v=b.meta.values
    return <tr key={b.id}><td><b>{v.NUMBER} · {v.CODE}</b><small>R{b.rev} · {b.created.slice(0,10)}</small></td><td>{nameOf(v.NAME)}</td><td>{tr(b.meta.purpose)}<small>{b.cutoff||v.PERIOD}</small></td><td>{nameOf(b.author)} / {nameOf(b.checker)||'—'}</td><td><span className={'tag '+(b.status==='approved'?'ok':'')}><i/>{states[b.status]}</span><small>{b.draftCheck?(english()?'Draft review pending':'草稿待复核'):draft[b.draft]}</small></td><td><B kind="link" onClick={()=>open('packet',b.id)}>{tr("查看文件")}<ArrowUpRight size={14}/></B></td></tr>
   })}</Table>:<Empty>{ir?tr("暂无已核准文件。"):!approved.length?tr("请先完成缴款批次复核。"):prepare?tr("选择「新建文件」，下载按户准备的 Excel 和 Word 模板。"):tr("暂无符合条件的分户文件。")}</Empty>}
  </>
 }
 function merge(){
  const capital=approved.find(i=>i.id===cfg.capital)
  const rows=capital.payload.rows.filter(x=>x.due>0)
  const held=rows.find(x=>x.interest===cfg.interest)?.carryHeld
  const end=!!cfg.cutoff
  const old=jobs.find(b=>['capital','interest','cutoff'].every(k=>b[k]===cfg[k]))
  return <><div className="inputs">
   <Select label={english()?'Call or distribution':'缴款或分配批次'} field="capital" value={cfg.capital} opts={approved.map(i=>[i.id,i.number+' · '+i.payload.quarter])} onChange={e=>begin(approved.find(i=>i.id===e.target.value))}/>
   <Select label={tr("投资者")} field="interest" opts={rows.map(r=>[r.interest,nameOf(r.name)+' · '+r.code])} value={cfg.interest} onChange={e=>Cfg({...cfg,interest:e.target.value})}/>
   </div>
   <Select label={tr("文件类型 / 取数截止日")} field="cutoff" value={cfg.cutoff} onChange={e=>Cfg({...cfg,cutoff:e.target.value})} opts={capital.dist?[['',tr("收益分配通知")]]:[[ '', tr("缴款通知 · 核准应缴金额")],...u.periods.map(s=>[s.cutoff,tr("收款对账单 · 截至")+s.cutoff])]}/>
   <form key={JSON.stringify(cfg)} onSubmit={e=>{
     e.preventDefault()
     const d=new FormData(e.currentTarget)
     run(async()=>{
       const res=await request('assemble',{...cfg,previous:old?.id??null,excel:await bytes(d.get('excel')),template:await bytes(d.get('template')),subject:d.get('subject'),body:d.get('body')})
       await load();open('packet',res.id)
     })
   }}>
    <Note>{tr("下载该户底稿，填写 EMAIL。可在 A 列追加 EXTRA. 开头的大写字段，D 列填值，H 列写依据。在 Word 中用双大括号引用，如")} {'{{EXTRA.NOTE}}'}{english()?'. ':'。'}{!capital.dist&&!u.periods.length&&tr("尚无已锁账期，当前仅可制作缴款通知。")}</Note>
    <div className="flex"><B i={FileSpreadsheet} onClick={()=>download('sheet',cfg)}>{tr("下载 Excel 底稿")}</B><B i={FileText} onClick={()=>download('template',cfg)}>{tr("下载 Word 模板")}</B></div>
    {capital.dist&&<Note>GROSS · PRINCIPAL · PREFERRED · CARRY · CARRY_IN · TOTAL</Note>}
    {held>0&&<Note>{english()?'ENTITLEMENT is the award before holdbacks. CARRY_HELD is the contractual reserve. TOTAL is available on the declaration date. Check the register for subsequent releases and redirections.':'ENTITLEMENT 为获配总额，CARRY_HELD 为合同留存，TOTAL 为决议日可付净额。后续解付和转付请核对留存台账。'}</Note>}
    <Text label={tr("回传 Excel 底稿 · 必填")} field="excel" type="file" accept=".xlsx"/>
    <Text label={tr("自定义 Word 模板 · 可选，默认使用内置模板")} field="template" type="file" accept=".docx" required={false}/>
    <small className="template-note">{tr("导出内容使用原始数据和模板。内置模板及默认邮件使用中文。")}</small>
    <details><summary>{tr("必填字段与邮件模板")}</summary><p>{['FUND','NAME','CODE','NUMBER','TOTAL',...(end?['ASOF','RECEIVED','OUTSTANDING']:['DUE']),...(held?['ENTITLEMENT','CARRY_HELD']:[])].join(english()?', ':'、')} {tr("为 Word 必填字段。请接受修订，去除外部链接及宏。仅使用可信模板，每个文件不超过 5 MB。")}</p>
    <Text label={tr("主题 · 留空使用默认值")} field="subject" required={false} hint="{{FUND}} · {{NUMBER}} · {{CODE}}"/>
    <label className="block">{tr("正文 · 留空使用默认值")}<textarea name="body" rows="4" placeholder={tr("尊敬的 {{NAME}}，附件为本批次文件，请核对。")}/></label></details>
    {old&&<label className="tick balance"><input type="checkbox" required/>{tr("确认替换 R")}{old.rev}{tr("，旧版将停止提取。已下载的文件及外部草稿需另行处理。")}</label>}
    <button className="b ink balance">{tr("校验并合并 Word")}<ArrowRight size={15}/></button>
   </form></>
 }
 function info(){
  if(!packet)return <Empty>{tr("未找到本版本，请关闭并刷新。")}</Empty>
  const b=packet,m=b.meta,v=m.values,ok=b.status==='approved',inactive=b.status==='superseded'
  const get=format=>download('artifact',{id:b.id,format})
  const args={id:b.id,hash:b.pdfhash}
  return <>
   <div className="flex apart"><span className="tag"><i/>{states[b.status]}　R{b.rev}</span><small>{nameOf(b.author)} {tr("经办")}　{b.checker&&nameOf(b.checker)+tr("核准或退回")}</small></div>
   <Row k={tr("投资者")} v={nameOf(v.NAME)+' · '+v.CODE}/><Row k={tr("批次")} v={v.NUMBER+' · '+v.PERIOD}/>{v.CARRY_HELD&&<><Row k={english()?'Entitlement':'获配总额'} v={v.ENTITLEMENT}/><Row k={english()?'Holdback':'合同留存'} v={v.CARRY_HELD}/></>}<Row k={v.CARRY_HELD?(english()?'Available at declaration · CNY':'决议日可付 · CNY'):v.GROSS?(english()?'Payable · CNY':'应付 · CNY'):tr("应缴 · CNY")} v={v.TOTAL}/>
   {b.cutoff&&<><Row k={tr("锁账截止")} v={b.cutoff}/><Row k={tr("实收 / 待收")} v={v.RECEIVED+' / '+v.OUTSTANDING}/></>}
   {m.renderer&&<Row k={tr("转档方式")} v={m.renderer==='local'?tr("本地重排 · 请检查分页"):tr("Word 原版")}/>}<Row k={tr("收件人")} v={m.address}/><Addresses m={m} Row={Row}/><Row k={tr("主题")} v={m.subject}/><div className="letter">{m.body}</div>
   {b.note&&<Note bad>{tr("退回说明")}　{b.note}</Note>}
   <details><summary>{tr("字段来源与版本摘要")}</summary>{Object.entries(m.locations).map(([k,loc])=><Row k={k} key={k}>{v[k]}<small>{loc}</small></Row>)}
   <Row k={tr("模板")} v={m.templateHash}/><Row k={tr("底稿")} v={m.excelHash}/><Row k="Word" v={m.wordHash}/>{b.pdfhash&&<Row k="PDF" v={b.pdfhash}/>}</details>
   {inactive?<Note>{tr("此版本已由新稿替代，保留核对记录，停止下载。外部已保存的草稿请在邮箱另行核对。")}</Note>:<>
    <div className="flex">{!ir&&<><B i={FileText} onClick={()=>get('word')}>{tr("合并稿")}</B><B onClick={()=>get('workbook')}>{tr("原始底稿")}</B><B onClick={()=>get('template')}>{tr("原始模板")}</B></>}
    {b.pdfhash&&<B i={Download} onClick={()=>get('pdf')}>{tr("下载 PDF")}</B>}</div>
    {prepare&&b.maker===u.id&&b.status==='prepared'&&<><Note>{tr("简单文字与表格可用本地排版，字号、分页和间距可能变化。含图片、页码域或复杂格式的模板请选择 Word 原版转档，需已安装桌面 Word。两种方式均须下载 PDF 核对。")}</Note><B kind="ink" onClick={()=>submit('convert',{...args,engine:'local'},tr("PDF 已转档并送审"))}>{tr("本地排版 PDF 并送审")}</B><div className="flex end balance"><B onClick={()=>submit('convert',args,tr("PDF 已转档并送审"))}>{tr("使用 Word 原版转档并送审")}</B></div></>}
    {review&&b.status==='pending'&&b.maker!==u.id&&<form onSubmit={e=>{
     e.preventDefault();const d=new FormData(e.currentTarget)
     submit('sign',{...args,accept:decision!=='return',note:d.get('note')},decision==='return'?tr("已退回，须重新制稿"):tr("PDF 已核准"))
    }}>
     {decision==='return'?<Text field="note" label={tr("退回原因")}/>:<label className="tick balance"><input type="checkbox" required disabled={seen!==b.id}/>{tr("已下载并核对 PDF、金额、地址、正文与附件归属")}</label>}
     <div className="flex end action"><B onClick={()=>Decide(decision?'':'return')}>{decision?tr("取消"):tr("退回")}</B><button className="b ink" disabled={!decision&&seen!==b.id}>{decision?tr("确认退回"):tr("确认核准")}</button></div>
    </form>}
    {!demo&&ok&&<DraftReview {...{b,ir,u,submit,ui}}/>}
    {ir&&ok&&<><Note>{demo?tr("样例库只下载含核准附件的本地草稿，不连接邮箱。"):tr("使用默认经典 Outlook 配置保存草稿，可能同步至邮箱。不会发送。")}</Note>
     <div className="flex"><B i={Mail} disabled={b.draft==='manual_absent'} onClick={()=>get('eml')}>{tr("下载 EML 草稿")}</B>
     {!demo&&['failed',''].includes(b.draft)&&<B onClick={()=>Decide('outlook')}>{tr("保存到 Outlook")}</B>}</div>
     {b.draft&&<Note bad={!['saved','manual_saved'].includes(b.draft)}>{draft[b.draft]}{tr("。请在草稿箱核对，避免重复操作。")}</Note>}
     {decision==='outlook'&&<form onSubmit={e=>{
       e.preventDefault();const recipient=new FormData(e.currentTarget).get('recipient')
       run(async()=>{const r=await request('outlook',{...args,recipient,confirmed:true});await load();Decide('');Notify(draft[r.draft])})
     }}><Text label={tr("再次输入收件邮箱")} field="recipient" type="email"/><label className="tick balance"><input type="checkbox" required/>{tr("已核对地址、主题和附件，确认写入默认邮箱草稿箱")}</label><button className="b ink">{tr("确认保存草稿")}</button></form>}
    </>}
   </>}
  </>
 }
 const titles={manual:tr("手工分录"),close:tr("锁定账期"),entry:tr("记账凭证"),reverse:tr("冲销申请"),merge:tr("新建分户文件"),packet:tr(packet?.meta.purpose)||tr("文件详情")}
 return <>
   {!panel&&error&&<Note bad>{explain(error)}</Note>}
   {page===6?ledger():documents()}
   <Dialog.Root open={!!panel} onOpenChange={v=>{if(!v&&!busy)open()}}><Dialog.Portal><Dialog.Overlay className="veil"/><Dialog.Content className="drawer stage" aria-describedby={undefined}>
    <div className="linehead"><div><small>{nameOf(u.funds.find(s=>s.id===f)?.name)}</small><Dialog.Title>{titles[panel]}</Dialog.Title></div><div className="flex"><Language/><Dialog.Close aria-label={tr("关闭")}><X size={20}/></Dialog.Close></div></div>
    <fieldset disabled={busy}>{panel==='manual'||panel==='reverse'?manual():panel==='entry'&&a?entry():panel==='close'&&gl?closePeriod():panel==='merge'?merge():panel==='packet'?info():null}</fieldset>
    {note&&<Note>{tr(note)}</Note>}{error&&<Note bad>{explain(error)}</Note>}
   </Dialog.Content></Dialog.Portal></Dialog.Root>
   {busy&&<div className="toast" role="status">{tr("处理中。如 Word 弹出提示，请在桌面核对后继续…")}</div>}
 </>
}

