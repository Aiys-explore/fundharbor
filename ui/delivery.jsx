import React,{useEffect,useRef,useState as use} from 'react'
import {ChevronDown,Mails,FileArchive,RefreshCw} from 'lucide-react'
import {explain,english,sample} from './i18n.jsx'
const t=(a,b)=>english()?b:a
const copies=s=>(s||'').split(/[;,，；]/).map(x=>x.trim()).filter(Boolean)
// Treat tab-separated Excel rows and quoted CSV identically. Never shift a field silently.
function addressFields(line,sep){
 const values=[]
 let v='',quote=false,after=false
 for(let i=0;i<line.length;i++){
   const c=line[i]
   if(quote){
     if(c!=='"')v+=c
     else if(line[i+1]==='"'){v+='"';i++}
     else {quote=false;after=true}
   }else if(c===sep){values.push(v.trim());v='';after=false}
   else if(after){if(!/\s/.test(c))return null}
   else if(c==='"'){if(v.trim())return null;quote=true;v=''}
   else v+=c
 }
 if(quote||values.length>4||!values.length)return null
 return [...values,v.trim()]
}
export function Addresses({m,Row}){
 return <>{m.cc?.length>0&&<Row k={t('抄送','Cc')} v={m.cc.join(', ')}/>}{m.bcc?.length>0&&<Row k={t('密送','Bcc')} v={m.bcc.join(', ')}/>}
 {m.sharedReason&&<Row k={t('共用地址依据','Shared address basis')} v={m.sharedReason}/>}{m.group&&<Row k={t('分组','Group')} v={m.group}/>}
 {m.style==='letter'&&<Row k={t('正文样式','Message style')} v="HTML"/>}</>
}
export default function Delivery({approved,u,request,ui,demo,load,say,bytes,openPacket}){
 const {Table,B,Note,cash}=ui,prep=u.role==='prepare',ir=u.role==='ir'
 const [open,Open]=use(false),[error,Err]=use(''),[busy,Busy]=use(false),[id,Id]=use(''),[end,End]=use(''),[fields,Fields]=use({}),[plan,Plan]=use(null),[jobs,Jobs]=use([]),[progress,Progress]=use(''),[checked,Checked]=use([]),[group,Group]=use(''),[paste,Paste]=use(''),[mode,Mode]=use('zip'),[done,Done]=use([])
 const lock=useRef(false),stop=useRef(false)
 const active=approved.find(a=>a.id===id)||approved[0]
 const source=active?.payload.rows.filter(r=>r.due>0)||[]
 const files=u.packets.filter(x=>x.status==='approved'&&x.draft!=='manual_absent')
 const groups=[...new Set(files.map(x=>x.meta.group).filter(Boolean))]
 const shown=files.filter(x=>!group||x.meta.group===group)
 const value=i=>{
  const m=files.find(x=>x.interest===i)?.meta
  return fields[i]||{address:m?.address||'',group:m?.group||'',cc:m?.cc?.join(', ')||'',bcc:m?.bcc?.join(', ')||''}
 }
 const update=(i,k,v)=>{Fields({...fields,[i]:{...value(i),[k]:v}});Plan(null)}
 const previous=i=>u.packets.find(x=>x.status!=='superseded'&&x.capital===active?.id&&x.interest===i&&x.cutoff===end)
 const choose=ids=>{Checked(ids);Plan(null);Done([])}
 const refresh=async()=>{if(!ir)Jobs((await request('batch_jobs')).jobs)}
 async function run(task){
   if(lock.current)return
   lock.current=true;stop.current=false;Busy(true);Err('');Progress('')
   try{await task()}catch(e){Err(e.message)}
   finally{lock.current=false;Busy(false)}
 }
 useEffect(()=>{if(open&&!ir&&!lock.current)run(refresh);return ()=>{stop.current=true}},[open,u])
 const mix=()=>{
   const next={...fields},codes=new Set()
   const sep=paste.includes('\t')?'\t':','
   const rows=paste.replace(/^\uFEFF/,'').split(/\r\n?|\n/).filter(s=>s.trim())
   if(!rows.length||rows.length>100){Err(t('每批粘贴 1 至 100 行','Paste 1 to 100 rows'));return}
   for(const [i,line] of rows.entries()){
     const values=addressFields(line,sep)
     if(!values){Err(t('请核对列数、分隔符与引号，第 '+(i+1)+' 行','Check columns, delimiter and quotes on row '+(i+1)));return}
     const [code,address,cc='',bcc='',group='']=values
     const r=source.find(x=>x.code===code)
     if(!r||codes.has(code)||!address){Err(t('请核对合同代码和邮箱','Check agreement code and address')+' · '+(code||'—'));return}
     next[r.interest]={address,cc,bcc,group};codes.add(code)
   }
   Fields(next);Paste('');Plan(null);Err('')
 }
 async function planNew(form){
   const blob=form.get('template')
   const contacts=source.filter(r=>value(r.interest).address.trim()).map(r=>{
     const v=value(r.interest)
     return {interest:r.interest,address:v.address.trim(),group:v.group.trim(),cc:copies(v.cc),bcc:copies(v.bcc),previous:previous(r.interest)?.id||null}
   })
   const params={capital:active.id,cutoff:end,contacts,engine:form.get('engine'),template:blob?.size?await bytes(blob):'',subject:form.get('subject'),body:form.get('body'),sharedReason:form.get('sharedReason'),style:form.get('style')}
   const s=await request('batch_plan',params)
   Plan({...s,params});Done([])
 }
 async function execute(job,rows,retry=false){
   let success=0,fail=0
   for(const [i,row] of rows.entries()){
     if(stop.current)break
     Progress((i+1)+' / '+rows.length+' · '+row.code)
     const result=await request('batch_step',{job,index:row.index??i,retry})
     if(result.status==='pending')success++;else fail++
     await refresh()
   }
   Progress(t('本次待核准 '+success+' 份，失败 '+fail+' 份。','Prepared '+success+' · Failed '+fail))
   Plan(null);await load()
 }
 const start=async()=>{
   const j=await request('batch_start',{...plan.params,signature:plan.signature})
   const rows=plan.rows;Plan(null);await refresh();await execute(j.id,rows)
 }
 const distribute=async()=>{
   const params={ids:checked,signature:plan.signature,confirmed:true}
   if(mode==='zip'){await request('mail_zip',params);say({zh:'已导出逐户邮件及核对清单',en:'Exported drafts and manifest'});return}
   let results=[]
   for(const r of plan.rows){
     if(stop.current)break
     if(!['','failed'].includes(r.draft))continue
     Progress((results.length+1)+' / '+checked.length+' · '+r.code)
     const v=await request('mail_draft',{...params,id:r.id,hash:r.hash,recipient:r.address})
     results.push({code:r.code,status:v.draft});Done([...results])
     if(v.draft!=='saved')break
   }
   Progress(t('本轮草稿处理已停止，请核对草稿箱和明细。','Check the draft folder and results before resuming.'))
   Plan(null);await load()
 }
 if(u.role==='read')return null
 const titles=ir?t('批量分发','Batch delivery'):prep?t('批量制稿','Batch preparation'):t('批量制稿进度','Preparation batches')
 const states={manual_absent:t('需重制','New revision required'),manual_saved:t('已人工确认','Confirmed manually'),ready:t('待制作','Ready'),prepared:t('已合并','Merged'),pending:t('待核准','In review'),approved:t('已核准','Approved'),failed:t('失败','Failed'),returned:t('已退回','Returned'),superseded:t('旧版本','Replaced'),saved:t('已保存','Saved'),creating:t('创建中','In progress'),unknown:t('待核实','Verify manually')}
 return <section className="je-desk delivery"><div className="je-head"><button className="je-title" aria-expanded={open} onClick={()=>{if(busy)return;Open(!open);Plan(null)}}><Mails size={18}/>{titles}<ChevronDown size={16}/></button>
 <small>{ir?t('每户一封 · 只存草稿','One draft per recipient · No sending'):t('按合同拆分 · 逐份核准','One file per agreement · Individual approval')}</small></div>
 {open&&<div className="je-inner"><fieldset disabled={busy}>
 {prep&&(!active?<Note>{t('请先核准缴款或过账分配。','Approve a call or post a distribution first.')}</Note>:<form onSubmit={e=>{e.preventDefault();const form=new FormData(e.currentTarget);run(()=>planNew(form))}}>
 <div className="je-filter"><label>{t('核准批次','Approved batch')}<select value={active.id} onChange={e=>{Id(e.target.value);End('');Plan(null);Fields({})}}>{approved.map(a=><option key={a.id} value={a.id}>{a.number} · {a.dist?t('分配','Distribution'):a.payload.quarter}</option>)}</select></label>
 {!active.dist&&<label>{t('文件类型','Document')}<select value={end} onChange={e=>{End(e.target.value);Plan(null)}}><option value="">{t('缴款通知','Capital call')}</option>{u.periods.map(x=><option key={x.cutoff} value={x.cutoff}>{t('收款对账单','Statement')} · {x.cutoff}</option>)}</select></label>}
 <label>{t('排版','Renderer')}<select name="engine" onChange={()=>Plan(null)}><option value="local">{t('本地排版 · 简单模板','Local · Simple templates')}</option><option value="word">{t('桌面 Word 原版','Desktop Word')}</option></select></label></div>
 <p>{t('自动带入该合同最近核准地址。留空跳过此户，抄送和密送用逗号分隔。','The latest approved addresses are prefilled. Leave To blank to skip. Separate Cc and Bcc with commas.')}</p>
 <details className="fin-layout"><summary>{t('从 Excel 粘贴地址','Paste from Excel')}</summary>
 <label>{t('合同代码、邮箱、抄送、密送、分组。无需表头，粘贴 Excel 或 CSV。CSV 中含逗号的字段请加双引号。','Agreement code, To, Cc, Bcc, group. Use Excel or CSV without headers. Quote CSV fields with commas.')}<textarea value={paste} rows={4} onChange={e=>Paste(e.target.value)}/></label><B onClick={mix}>{t('按合同匹配','Match agreements')}</B></details>
 <div className="je-scroll"><Table head={[t('合同','Agreement'),t('收件邮箱','To'),'Cc','Bcc',t('分组','Group')]}>{source.map(r=><tr key={r.interest}><td><b>{r.code}</b><small>{sample(r.name,demo)}</small></td>{['address','cc','bcc','group'].map(k=><td key={k}><input type={k==='address'?'email':'text'} aria-label={r.code+' '+k} value={value(r.interest)[k]} onChange={e=>update(r.interest,k,e.target.value)}/></td>)}</tr>)}</Table></div>
 <div className="je-filter"><label>{t('共用地址授权依据','Shared address basis')}<input name="sharedReason" maxLength={160} onChange={()=>Plan(null)}/></label>
 <label>{t('正文格式','Message style')}<select name="style" onChange={()=>Plan(null)}><option value="plain">{t('纯文本','Plain text')}</option><option value="letter">HTML · FundHarbor</option></select></label></div>
 <details className="fin-layout" onChange={()=>Plan(null)}><summary>{t('自定义 Word 与邮件模板','Custom Word and mail templates')}</summary>
 <label>{t('Word 模板，留空使用内置模板','Word template · optional')}<input type="file" name="template" accept=".docx"/></label><label>{t('邮件主题','Subject')}<input name="subject" placeholder="{{FUND}} · {{NUMBER}} · {{CODE}}"/></label>
 <label>{t('邮件正文','Email body')}<textarea name="body" rows={4} placeholder="{{NAME}} · {{TOTAL}}"/></label></details>
 <button className="b ink">{t('预览批量制稿','Preview batch')}</button></form>)}
 {ir&&<><div className="je-filter"><label>{t('按组筛选','Filter by group')}<select value={group} onChange={e=>{Group(e.target.value);choose([])}}><option value="">{t('全部核准文件','All approved files')}</option>{groups.map(x=><option key={x}>{x}</option>)}</select></label></div>
 <label className="tick"><input type="checkbox" checked={!!shown.length&&checked.length===shown.length} onChange={e=>choose(e.target.checked?shown.slice(0,100).map(x=>x.id):[])}/>{t('选择当前组，最多 100 份','Select group, up to 100')} · {checked.length}</label>
 <div className="je-scroll">{shown.map(x=><label key={x.id} className="tick"><input type="checkbox" checked={checked.includes(x.id)} onChange={e=>choose(e.target.checked?[...checked,x.id]:checked.filter(i=>i!==x.id))}/>{x.meta.values.NUMBER} · {x.meta.values.CODE}　{x.meta.address}　R{x.rev}　{states[x.draft]}</label>)}</div>
 <B kind="ink" disabled={!checked.length} onClick={()=>run(async()=>Plan(await request('mail_plan',{ids:checked})))}>{t('核对分发清单','Review delivery list')}</B></>}
 {plan&&<form className="je-batch" onSubmit={e=>{e.preventDefault();run(ir?distribute:start)}}>
 <h3>{t('逐户清单','Recipient list')} · {plan.total}</h3><div className="je-scroll">{plan.rows.map(r=><div className="mail-preview" key={r.id||r.interest}><b>{r.code}　{sample(r.name,demo)}　{r.address}</b>
 <Addresses m={r} Row={ui.Row}/>{ir?<><p>{r.subject}</p><div className="letter">{r.body}</div><small>PDF · {r.hash}</small></>:<small>CNY　{cash(r.total)}　{r.previous?t('会替换上版文件','Replaces previous file'):''}</small>}</div>)}</div>
 {ir&&<label>{t('输出方式','Output')}<select value={mode} onChange={e=>Mode(e.target.value)}><option value="zip">EML · ZIP</option>{!demo&&<option value="outlook">{t('保存至默认经典 Outlook 草稿箱','Save to default classic Outlook Drafts')}</option>}</select></label>}
 {ir&&mode==='outlook'&&<Note bad>{t('将写入实际邮箱，可能同步至服务器。不发送。已保存和结果不明的记录会跳过。','Writes to the real mailbox and may sync. No sending. Saved or uncertain records are skipped.')}</Note>}
 <label className="tick"><input required type="checkbox" key={plan.signature+mode}/>{ir?t('我已逐户核对地址、正文和附件归属','I verified recipients, message and attachment ownership'):t('已核对分户信息与替换范围，旧版会停止提取','I checked recipients and which versions will be replaced')}</label>
 <button className="b ink"><FileArchive size={16}/>{ir?(mode==='zip'?t('导出 EML 压缩包','Download EML archive'):t('确认保存 Outlook 草稿','Save Outlook drafts')):t('确认逐户制稿','Prepare documents')}</button></form>}
 {!ir&&<><div className="linehead balance"><h3>{t('制作任务','Preparation jobs')}</h3><B i={RefreshCw} onClick={()=>run(refresh)}>{t('更新进度','Refresh jobs')}</B></div>
 {jobs.map((j,i)=><details key={j.id} open={i===0} className="fin-layout"><summary>{j.rows[0]?.number}　{j.created.replace('T',' ').slice(0,16)}　{j.rows.filter(r=>r.status==='pending').length}/{j.total}</summary>
 {prep&&j.rows.some(x=>x.status==='ready')&&<B onClick={()=>run(()=>execute(j.id,j.rows.filter(x=>x.status==='ready')))}>{t('继续未完成项','Resume remaining')}</B>}
 {j.rows.map(r=><div className="mail-preview" key={r.index}><b>{r.code} · {r.address}</b>　{states[r.status==='failed'?'failed':r.current||r.status]}　{r.error&&<small>{explain(r.error)}</small>}
 {r.packet&&u.packets.some(x=>x.id===r.packet)&&<B onClick={()=>openPacket('packet',r.packet)}>{t('核对文件','Inspect file')}</B>}
 {prep&&['failed','prepared'].includes(r.status)&&(!r.current||r.current==='prepared'||r.current==='pending')&&<B onClick={()=>run(()=>execute(j.id,[r],true))}>{t('重试该户','Retry row')}</B>}</div>)}</details>)}</>}
 </fieldset>
 {progress&&<div className="flex" role="status"><span>{progress}</span>{busy&&<B onClick={()=>{stop.current=true}}>{t('本户完成后暂停','Pause after this row')}</B>}</div>}
 {done.map(x=><small key={x.code}>{x.code} · {states[x.status]}　</small>)}{error&&<Note bad>{explain(error)}</Note>}
 </div>}</section>
}
export function DraftReview({b,ir,u,submit,ui}){
 const {Note,Text,Row}=ui
 const pending=b.draftCheck
 const request=ir&&!pending,confirm=u.role==='review'&&pending&&pending.requester!==u.id
 if(!['unknown','creating'].includes(b.draft)||!(ir||u.role==='review'))return null
 return <div className="je-batch">
   <h3>{t('人工核查草稿','Reconcile draft')}</h3>
   <Note bad>{t('请先核查默认 Outlook 的草稿箱、收件人、主题和附件。未查清时请保留待核实状态。本页不会写入邮箱。','Check the default Outlook Drafts folder, recipients, subject and attachment. Leave uncertain results open. This review never writes to Outlook.')}</Note>
   {b.draft==='creating'&&<p>{t('若刚开始保存，请先等待并刷新。中断满 5 分钟后才可申请核查。','If saving just started, wait and refresh. Allow five minutes before reviewing an interrupted job.')}</p>}
   {pending&&<><Row k={t('分发岗','Delivery officer')} v={pending.name}/><Row k={t('核查结果','Finding')} v={pending.conclusion==='found'?t('已找到草稿','Found'):t('未保存，需重制','Not saved, new revision required')}/><Row k={t('核查依据','Evidence')} v={pending.ref}/></>}
   {(confirm||request)?<form key={pending?.id||b.id} onSubmit={e=>{
      e.preventDefault()
      const f=new FormData(e.currentTarget)
      const params={id:b.id,hash:b.pdfhash,confirmed:true,...(request?
         {conclusion:f.get('result'),ref:f.get('ref')}:{check:pending.id,reason:f.get('ref'),accept:f.get('result')==='accept'})}
      submit(request?'draft_check':'draft_decision',params,t('已记录草稿核查','Draft check recorded'))
    }}>
    <label>{request?t('人工核查结论','Result'):t('独立复核','Independent check')}
    <select name="result" required defaultValue=""><option value="">{t('请选择','Select')}</option>
    {request?<><option value="found">{t('已找到匹配的草稿','Matching draft found')}</option><option value="absent">{t('确认未保存，需另制新版','Confirmed absent, prepare a new revision')}</option></>:
     <><option value="accept">{t('确认核查结果','Confirm finding')}</option><option value="return">{t('退回重新检查','Return for verification')}</option></>}</select></label>
    <Text field="ref" label={t('核查时间、范围及依据','Time, scope and evidence')} maxLength={240}/>
    <label className="tick"><input type="checkbox" required/>{t('已人工核对。原版不会重试，确认未保存后需制新版重新核准。','I verified this independently. No retry on this revision. A missing draft requires a new approved revision.')}</label>
    <button className="b ink">{request?t('提交核查记录','Submit finding'):t('记录复核结果','Record decision')}</button></form>:<p>{pending?t('待另一名复核人确认','Awaiting independent review'):t('待分发岗登记核查依据','Waiting for delivery evidence')}</p>}
 </div>
}
