import {tr,english,Language,useLanguage,explain,activity,sample,account,actionResult,confirmLabel} from './i18n.jsx'
import React,{useState as use,useEffect,useRef} from 'react'
import {createRoot} from 'react-dom/client'
import Operations from './operations.jsx'
import Signing from './signing.jsx'
import Stage from './stage.jsx'
import Team,{teamTitle,scopeTitle} from './team.jsx'
import {OriginalLines} from './accounting.jsx'
import * as Dialog from '@radix-ui/react-dialog'
import {ArrowRight,ArrowUpRight,Check,CheckCircle2,ChevronDown,ChevronRight,Clock3,FileText,FileSpreadsheet,Plus,UsersRound,LockKeyhole,X,BookOpen,LogOut,RefreshCw,Landmark,Info,ArrowLeft,Wallet,ClipboardCheck,History,Mail} from 'lucide-react'
import {clsx} from 'clsx'
import {twMerge} from 'tailwind-merge'
const cx=(...args)=>twMerge(clsx(args))
const now=new Date(),today=[now.getFullYear(),String(now.getMonth()+1).padStart(2,'0'),String(now.getDate()).padStart(2,'0')].join('-')
const launchKey=location.hash.slice(1)||sessionStorage.getItem('training')
history.replaceState(null,'','/')
const cash=n=>(n/100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})
const sum=(a,f)=>a.reduce((n,r)=>n+f(r),0)
async function rawApi(path,params={}){
 let res
 try{res=await fetch('/api/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-FundHarbor':'1'},body:JSON.stringify(params)})}
 catch{throw Error("无法连接本机服务，请检查启动窗口。")}
 if(!res.ok){let e=Error((await res.json()).error||"操作失败");e.status=res.status;throw e}
 if(res.headers.get('Content-Disposition')?.includes('attachment')){
  const href=URL.createObjectURL(await res.blob()),a=document.createElement('a')
  a.href=href;a.download=res.headers.get('Content-Disposition').split('"')[1];a.click()
  setTimeout(()=>URL.revokeObjectURL(href),15000);return
 }
 return res.json()
}
function B({children,i:I,kind='',...props}){return <button type="button" className={cx('b',kind)} {...props}>{I&&<I size={16}/>}{children}</button>}
function Logo(){return <span className="logo"><svg width="35" height="34" viewBox="0 0 36 36" fill="none" aria-hidden="true"><path fill="currentColor" d="M4 6h27l-3 5H10v5h15l-3 5H10v7L4 31z"/><path d="M16 28c4-3 8-3 12-1l4 1" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round"/></svg>FundHarbor</span>}
function FilePicker({label,field,...props}){
 const [filename,setFilename]=use('')
 return <label className="block">{label}
   <span className="picker">
     <input aria-label={label} name={field} type="file" required {...props} onChange={e=>setFilename(e.target.files[0]?.name||'')}/>
     <span>{tr('选择文件')}</span><span aria-live="polite">{filename||tr('未选择文件')}</span>
   </span>
 </label>
}
function Text({label,field,type='text',hint,def='',...props}){
 if(type==='file')return <FilePicker label={label} field={field} {...props}/>
 return <label className="block">{label}<input name={field} type={type} required defaultValue={def} placeholder={hint} {...props}/></label>}
function Select({label,field,opts,...props}){return <label className="opt">{label}<select name={field} required {...props}>{opts.map(([id,n])=><option value={id} key={id}>{n}</option>)}</select></label>}
function Row({k,v,children}){return <div className="pair"><span>{k}</span><strong>{v??children}</strong></div>}
function Tag({s}){const statuses={approved:tr("已通过"),pending:tr("待复核"),returned:tr("已退回"),void:tr("已撤销")};return <span className={cx('tag',s==='approved'&&'ok',s==='void'&&'off')}><i/>{statuses[s]}</span>}
function Note({children,bad}){return <div role={bad?'alert':undefined} className={cx('note',bad&&'bad')}><Info size={16}/><div>{children}</div></div>}
function Table({head,children}){return <div className="table"><table><thead><tr>{head.map(s=><th key={s}>{s}</th>)}</tr></thead><tbody>{children}</tbody></table></div>}
function Empty({children}){return <div className="empty"><BookOpen size={22}/><p>{children}</p></div>}
function Submit({children}){return <button type="submit" className="b ink">{children}<ArrowRight size={15}/></button>}
function App(){
 const locale=useLanguage()
 const nameOf=v=>sample(v,demo)
 const roles={prepare:tr("业务经办"),review:tr("独立复核"),ir:tr("通知分发"),read:tr("只读"),none:tr("未授权")}
const accounts=[['经办01',tr("业务经办")],['复核02',tr("独立复核")],['分发03',tr("通知分发")],['只读04',tr("只读")],['管理05',tr("权限管理")]]
const groups={interest:tr("投资关系"),capital:tr("缴款批次"),journal:tr("收款凭证"),manual:tr("记账凭证")}
const statuses={approved:tr("已通过"),pending:tr("待复核"),returned:tr("已退回"),void:tr("已撤销")}
const headings=[tr("工作台"),tr("投资关系"),tr("缴款批次"),tr("收款与凭证"),tr("复核中心"),tr("操作记录"),tr("总账"),tr("报告与分发"),english()?"Operations":"基金运营",teamTitle()]

 const [status,setStatus]=use(null),[u,U]=use(null),[page,P]=use(0),[dialog,D]=use(''),[selected,Sel]=use(null),[preview,Preview]=use(null),[message,Msg]=use(''),[error,Err]=use(''),[busy,Busy]=use(false),[decision,Decide]=use(''),[filter,Filt]=use('pending'),[person,Person]=use(''),[scope,Scope]=use(''),[cashCall,CashCall]=use('')
 const api=(path,params={})=>rawApi(path,params.fund&&params.fund===u?.fund&&!u?.admin&&path!=='state'?{...params,asDuty:u.duty||''}:params)
 const [opTab,OpTab]=use(0)
 function operations(k){OpTab(k);go(8)}
 const timer=useRef(),inFlight=useRef(false)
 const notice=message?.[locale]||''
 const demo=status?.demo,admin=u?.admin,prepare=u?.role==='prepare',review=u?.role==='review',ir=u?.role==='ir'
 const business=u?.funds?.find(f=>f.id===u.fund),items=u?.items||[],interests=items.filter(i=>i.kind==='interest'),calls=items.filter(i=>i.kind==='capital'),approved=calls.filter(i=>i.status==='approved'),journals=items.filter(i=>i.kind==='journal'),pending=items.filter(i=>i.status==='pending'),active=interests.filter(i=>i.status==='approved')
 const a=items.find(i=>i.id===selected),bal=u?.balances||{},selectedCall=approved.find(i=>i.id===cashCall)
 const due=sum(approved,i=>i.payload.total),received=sum(journals.filter(a=>a.status==='approved'&&!a.reversed),i=>i.payload.amount)
 function say(message){clearTimeout(timer.current);Msg(typeof message==='string'?{[locale]:message}:message);timer.current=setTimeout(()=>Msg(''),3500)}
 function show(s='',id=null){Err('');Msg('');D(s);Sel(id);Preview(null);Decide('');CashCall(approved.find(i=>i.id===id)?.id||approved[0]?.id||'')}
 function go(p){show();P(p);Filt('pending');window.scrollTo(0,0)}
 async function run(callback){
   if(inFlight.current)return
   inFlight.current=true;Busy(true);Err('')
   try{await callback()}catch(e){if(e.status===401){U(null);show()}Err(e.message)}
   finally{Busy(false);inFlight.current=false}
 }
 async function load(fund=u?.fund,asUser=u?.id){
   let data=await api('state',{fund,asUser})
   U(data)
   if(data.admin){Scope(s=>s||data.funds[0]?.id||'');Person(p=>p||data.users[0]?.id||'')}
   return data
 }
 useEffect(()=>{(async()=>{
   try{const info=await (await fetch('/api/status')).json()
    if((info.demo||!info.ready)&&launchKey)sessionStorage.setItem('training',launchKey)
    if(!info.demo&&info.ready)sessionStorage.removeItem('training')
    if(info.ready){try{await load('')}catch(e){if(e.status!==401)throw e}}
    setStatus(info)
   }catch(e){Err("启动失败，请检查本机服务后刷新。")}
 })()},[])
 useEffect(()=>{if(!u)return
  const t=setInterval(async()=>{if(inFlight.current)return
   try{let r=await api('session');if(r.id!==u.id){U(null);show();Err("当前用户已变更，请重新登录。")}}
   catch(e){if(e.status===401){U(null);show();Err("授权或会话已变更，请重新登录。")}}},12000)
  return ()=>clearInterval(t)
 },[u?.id])
 function login(path,data){run(async()=>{
    const me=await api(path,{...data,key:launchKey,password:data.password||''})
    if(path==='setup'){sessionStorage.removeItem('training');setStatus({...status,ready:true})}
    P(0);Scope('');Person('');const next=await load('',me.id)
    if(path==='training'&&!next.admin&&u?.fund&&next.funds.some(f=>f.id===u.fund)&&u.fund!==next.fund)await load(u.fund,me.id)
    go(0)
 })}
 function logout(){run(async()=>{await api('logout');U(null);Msg('');go(0)})}
 function update(path,payload,note,after){
   run(async()=>{const data=await api(path,{...payload,fund:payload.fund??u.fund,asUser:u.id});await load();show();say(note);after?.(data)})
 }
 function form(fn){return ev=>{ev.preventDefault();fn(Object.fromEntries(new FormData(ev.currentTarget)))}}
 function download(id,format,interest){
   run(async()=>{await api('export',{id,fund:u.fund,asUser:u.id,format,interest});await load();say(tr("已生成核对文件，请查看浏览器下载"))})
 }
 function choose(i){show('detail',i.id)}
 const alert=error&&<Note bad>{explain(error)}</Note>
 if(!status)return <main className="empty"><Logo/>{alert||<p>{tr("正在打开工作区…")}</p>}</main>
 function identities(){return <div className="ids">{accounts.map(([name,r])=><button key={name} onClick={()=>login('training',{user:name})}><span className="avatar">{nameOf(name)[0]}</span><b>{nameOf(name)}</b><span>{r}</span><ArrowRight size={15}/></button>)}</div>}
 if(!u)return <main className="login fade"><div className="startbrand"><div className="flex apart"><Logo/><Language/></div><div><div className="kicker">FUND OPERATIONS　 /　LOCAL 0.8</div><h1>{tr("私募基金运营")}</h1><p>{tr("合同要素　 /　缴款管理　 /　收款复核")}</p></div><small>{tr("数据保存在本地　·")}　{demo?tr("独立样例库"):tr("独立工作区")}</small></div>
 <section><h2>{demo?tr("选择样例身份"):status.ready?tr("登录工作区"):tr("创建本机工作区")}</h2>
 {demo?<><p>{tr("选择身份开始。样例库会保留操作，勿填写真实资料。")}</p>{identities()}</>:<form onSubmit={form(data=>login(status.ready?'login':'setup',data))}>
 {!status.ready&&<><Note>{tr("首个账号负责用户和权限。首次设置后，请分别创建经办和复核账号。")}</Note><Text label={tr("管理人名称")} field="org"/></>}
 <Text label={status.ready?tr("账号"):tr("管理员账号")} field="user" autoComplete="username" maxLength={32}/><Text type="password" label={tr("密码")} field="password" minLength={12} maxLength={128} hint={tr("至少 12 位")} autoComplete={status.ready?'current-password':'new-password'}/><Submit>{status.ready?tr("登录"):tr("创建工作区")}</Submit></form>}{alert}</section></main>
 function records(rows){
   if(!rows.length)return <Empty>{tr("当前没有符合条件的记录。")}</Empty>
   return <Table head={[tr("事项 / 编号"),tr("内容"),tr("金额 · CNY"),tr("经办"),tr("状态"),tr("操作")]}>{rows.map(i=><tr key={i.id}><td><b>{i.number}</b><small>{groups[i.kind]} · R{i.version}</small></td><td>{label(i)}</td><td>{cash(value(i))}</td><td>{nameOf(i.author)}</td><td><Tag s={i.status}/></td><td><B kind="link" onClick={()=>choose(i)}>{review&&i.status==='pending'?tr("复核"):tr("打开")}<ArrowUpRight size={14}/></B></td></tr>)}</Table>
 }
 function label(i){let v=i.payload;return i.kind==='interest'?nameOf(v.name)+' · '+v.kind:i.kind==='capital'?v.quarter+' · '+(english()?"Due "+v.due:v.due+tr("到期")):i.kind==='manual'?v.memo:nameOf(v.name)+' · '+v.call}
 function value(i){let v=i.payload;return v.commit??v.amount??v.total}
 function home(){
   if(limited){
     const grant=u.duties.find(d=>d.id===u.duty)
     return <section className="op-home"><div className="tit"><h2>{scopeTitle(u.scope)}</h2>
       <small>{english()?'Temporary role through ':'代岗有效至 '}{grant?.end} · {english()?'Limit':'金额上限'} {grant?.limit==null?(english()?'None':'无限额'):'CNY '+cash(grant.limit)}</small></div>
       <p>{english()?'Use Team to review assignments or return to your base role.':'进入协作查看指派任务或切回基础角色。'}</p>
       <div>{pages[u.scope].map(k=><button key={k} onClick={()=>k===8?operations(0):go(k)}>{menus[k]}<ChevronRight size={15}/></button>)}</div>
     </section>
   }
   const plan=approved.slice().reverse(),parts=[[tr("认缴金额"),cash(sum(active.filter(i=>i.admitted),i=>i.payload.commit))],[tr("核准应缴"),cash(due)],[tr("已复核收款"),cash(received)],[tr("已接纳关系"),active.filter(i=>i.admitted).length+tr("户")]]
   return <><div className="homegrid"><section className="navfig"><div className="navtitle">{tr("尚未核销")} <span>{tr("CNY · 含待复核")}</span></div><div className="big">{cash(due-received)}</div>
   <div className="linehead"><h3>{tr("缴款进度")}</h3><B kind="plain" onClick={()=>go(2)}>{tr("全部批次")} <ArrowRight size={14}/></B></div>
   {!plan.length?<Note>{english()?'Register agreements and complete KYC before the first call.':'先登记投资关系，完成合同复核与 KYC 准入后发起缴款。'}</Note>:plan.slice(-3).reverse().map(i=>{
    const rows=Object.values(bal[i.id]),num=sum(rows,r=>r.cleared),percent=100*num/i.payload.total
    return <button className="progress" key={i.id} onClick={()=>choose(i)}><div className="flex apart"><b>{i.number}</b><small>{cash(num)} / {cash(i.payload.total)}　{percent.toFixed(1)}%</small></div><div className="track"><div style={{transform:'scaleX('+percent/100+')'}}/></div></button>
   })}</section><section className="queue"><div className="tit"><h2>{tr("待复核")} <sup>{pending.length}</sup></h2><B kind="plain" onClick={()=>go(4)}>{tr("复核中心")}<ChevronRight size={15}/></B></div>
   {!pending.length?<p>{tr("当前没有待复核事项。")}</p>:pending.slice(0,3).map(i=><button key={i.id} className="item" onClick={()=>choose(i)}><Clock3 size={17}/><span><b>{i.number}　{groups[i.kind]}</b><small>{nameOf(i.author)} · {cash(value(i))}</small></span><ArrowUpRight size={16}/></button>)}</section></div>
   <div className="stats">{parts.map(([s,n])=><div key={s}><small>{s}</small><b>{n}</b></div>)}</div>
   {!ir&&<section className="op-home"><div className="tit"><h2>{english()?'Fund operations':'基金运营'}</h2><B kind="link" onClick={()=>operations(0)}>{english()?'Open tasks':'运营待办'} {u.opsPending||''}<ArrowUpRight size={15}/></B></div>
    <div>{(english()?['Onboarding','Investments','Expenses','Carry terms','Distributions','Performance']:['KYC 准入','投资交易','费用管理','Carry 条款','收益分配','业绩报表']).map((title,i)=><button key={i} onClick={()=>operations(i+1)}>{title}<ChevronRight size={15}/></button>)}</div>
    {demo&&<small>{english()?'Select Harbor I to try the full exit and distribution example.':'切换到 Harbor I 可演练投资退出与收益分配。'}</small>}</section>}
   <div className="life"><div className="tit"><h2>{tr("工作流程")}</h2><small>{tr("合同与资金 · 本地工作区")}</small></div><div className="trail">{[[tr("投资关系"),tr("登记条款与费率"),1],[tr("缴款通知"),tr("分户试算和核准"),2],[tr("收款与凭证"),tr("登记、占用与核销"),3],[english()?'Independent review':tr("独立复核"),tr("通过或退回"),4],[tr("操作记录"),tr("核对经办人及时间"),5]].map(([title,desc,k])=><button key={k} onClick={()=>go(k)}><em>0{k}</em><div><b>{title}</b><small>{desc}</small></div><ChevronRight size={15}/></button>)}</div></div></>
 }
 function audit(){return u.history.length?<Table head={[tr("本机时间"),tr("账号"),tr("动作"),tr("关联编号"),tr("记录")]}>{u.history.map(v=><tr key={v.seq}><td>{v.dt.replace('T',' ').slice(0,19)}</td><td>{nameOf(v.actor)}</td><td>{activity(v.action)}</td><td>{nameOf(v.ref)}</td><td className="long">{demo&&english()&&v.action==='变更基金权限'?v.note.split(' · ').map(x=>nameOf(x)).join(' · '):v.note}</td></tr>)}</Table>:<Empty>{tr("暂无工作记录")}</Empty>}
 function people(){
  return <div className="two"><section><div className="tit"><h2>{tr("基金与业务用户")}</h2><div className="flex"><B i={Plus} onClick={()=>show('fund')}>{tr("创建基金")}</B><B kind="ink" i={Plus} onClick={()=>show('user')}>{tr("新增用户")}</B></div></div>
   <Select label={tr("基金范围")} opts={u.funds.map(f=>[f.id,nameOf(f.name)])} value={scope} onChange={e=>Scope(e.target.value)}/>
   <Table head={[tr("账号"),tr("基金角色"),tr("账号状态"),tr("操作")]}>{u.users.map(i=><tr key={i.id}><td>{nameOf(i.name)}</td><td>{roles[u.grants.find(g=>g.user===i.id&&g.fund===scope)?.role||'none']}</td><td>{i.active?tr("启用"):tr("停用")}</td><td><B kind="link" onClick={()=>{Person(i.id);show('access')}}>{tr("管理")}</B></td></tr>)}</Table>
   {!u.users.length&&<p>{tr("创建基金和业务用户后，点击「管理」分别授权。")}</p>}</section>
   <section><h2>{tr("职责分离")}</h2>{Object.entries(roles).slice(0,4).map(([k,s],i)=><Row key={k} k={s} v={[tr("提交合同与凭证、制作报告"),tr("独立复核、过账、锁账与定稿"),tr("提取核准 PDF、制作草稿"),tr("查看当前基金业务，不可导出")][i]}/>)}<Note>{tr("管理员不参与经办或审批。变更权限会注销该用户的已有会话。同一账号可在不同基金承担不同职责。")}</Note></section></div>
 }

 function split(x,approvedID){
    const list=x.rows,matching=bal[approvedID]
    return <>
      <div className="stats parts">{[[tr("投资款"),x.investment],[tr("管理费"),x.total-x.investment],[tr("合计应缴"),x.total]].map(([k,n])=><div key={k}><small>{k} · CNY</small><b>{cash(n)}</b></div>)}</div>
      <Row k={tr("批次 / 期间")} v={x.number+'　'+x.quarter}/><Row k={tr("缴款到期日")} v={x.due}/>
      <Note>{tr("投资款按认缴比例分摊，尾差按最大余数分配。")}{x.fee&&x.feeMode==="contract"?(english()?"Fee segments use approved contract rates and day counts.":"管理费按生效条款分段计算，计费明细见下表。"):x.fee?tr("按每户认缴额 × 约定年费率 ÷ 4 收取整季管理费，费用不占认缴额度。"):tr("本批不收管理费。")}</Note>
      <Table head={[tr("投资关系"),tr("年费率"),tr("投资款"),tr("管理费"),tr("本次应缴")]}>{list.map(r=><tr key={r.interest}><td><b>{nameOf(r.name)}</b><small>{r.code} · {r.kind}</small></td><td>{(r.feeSegments?.at(-1)?.rate??r.rate)/100}%</td><td>{cash(r.investment)}</td><td>{cash(r.fee)}</td><td><b>{cash(r.due)}</b></td></tr>)}</Table>
      <details><summary>{tr("合同依据与计费基数")}</summary>{list.map(r=><Row key={r.interest} k={r.code}><span>{cash(r.commit)}</span><small>{nameOf(r.clause)} · {r.effective} {tr("生效")}</small></Row>)}</details>
      {x.excluded?.length>0&&<Row k={english()?"Excluded agreements":"排除合同"} v={x.excluded.map(k=>active.find(a=>a.id===k)?.payload.code||k).join(", ")+" · "+x.exclusionReason}/>}
      {x.feeMode==='contract'&&x.fee&&<details><summary>{english()?'Fee schedule':'分段计费明细'}</summary>{list.map(r=>r.feeSegments?.map(g=><Row k={r.code+' · '+g.number} key={r.code+g.start}><b>{cash(g.amount)}</b><small>{g.start} — {g.end}　{g.days}d　{g.dayCount}</small><small>{cash(g.principal)} × {g.rate/100}% · {nameOf(g.ref)}</small></Row>))}</details>}
      {matching&&<><div className="tit balance"><h3>{tr("分户核销")}</h3>{(prepare||review)&&<B i={FileSpreadsheet} onClick={()=>download(approvedID,'report')}>{tr("导出 Excel 底稿")}</B>}</div>
       <Table head={[tr("户名"),tr("已核销"),tr("待处理占用"),tr("可匹配"),...(ir?[tr("通知核对稿")]:[])]}>{list.map(r=>{
        const b=matching[r.interest]
        return <tr key={r.interest}><td>{nameOf(r.name)}<small>{r.code}</small></td><td>{cash(b.cleared)}</td><td>{cash(b.pending)}</td><td>{cash(b.remaining)}</td>{ir&&<td><B i={FileText} kind="link" disabled={!r.due} onClick={()=>download(approvedID,'notice',r.interest)}>{tr("下载 Word")}</B></td>}</tr>
       })}</Table>
       {ir?<Note>{tr("逐户生成核准金额的缴款通知核对稿。已收款项请另行核对，系统不会发信。")}</Note>:<p>{tr("待复核、已退回的收款仍占用余额，撤销后释放。")}</p>}
       {prepare&&<B kind="ink" i={Plus} onClick={()=>show('journal',approvedID)}>{tr("登记本批收款")}</B>}</>}
     </>
 }
 function detail(){
    if(!a)return <Empty>{tr("找不到该项，请关闭后刷新。")}</Empty>
    const x=a.payload,me=a.creator===u.id,act=review&&!me&&a.status==='pending',own=prepare&&me&&['pending','returned'].includes(a.status)
    const yes=decision==='approve',verbs={approve:tr("通过"),reject:tr("退回"),void:tr("撤销"),resubmit:tr("重提")}
    return <>
     <div className="flex apart meta"><Tag s={a.status}/><small>R{a.version}　{nameOf(a.author)} {tr("经办")}　{a.checker&&nameOf(a.checker)+' · '+tr("复核")+'　'}{a.dt.slice(0,16).replace('T',' ')}</small></div>
     {a.note&&<Note>{a.note}</Note>}
     {a.kind==='interest'?<>
      <Row k={tr("投资者")} v={nameOf(x.name)}/><Row k={tr("类别")} v={x.kind}/><Row k={tr("认缴额 · CNY")} v={cash(x.commit)}/><Row k={tr("管理费年费率")} v={(x.rate/100).toFixed(2)+'%'}/><Row k={tr("条款依据")} v={nameOf(x.clause)}/><Row k={tr("生效日期")} v={x.effective}/>
     </>:a.kind==='capital'?split(x,a.id):<>
      {a.kind==='manual'?<><Row k={tr("日期")} v={x.day}/><Row k={tr("摘要")} v={x.memo}/>{x.original&&<Row k={tr("冲销来源")} v={x.sourceNumber}/>}<Row k={tr("借贷各计")} v={cash(x.amount)}/></>:<><Row k={tr("投资者")} v={nameOf(x.name)+' · '+x.code}/><Row k={tr("缴款批次")} v={x.call}/><Row k={tr("银行入账日")} v={x.day}/><Row k={tr("银行流水号")} v={x.source}/><Row k={tr("收款 · CNY")} v={cash(x.amount)}/></>}
      <OriginalLines v={x} demo={demo} Table={Table}/><h3 className="balance">{a.posted?tr("记账凭证 JE-")+String(a.posted).padStart(6,'0'):tr("待过账凭证")}</h3><Table head={[tr("科目"),tr("借方"),tr("贷方")]}>{x.lines.map((l,i)=><tr key={i}><td>{account(l.account,demo)}</td><td>{l.dr_cr==='D'?cash(l.amount_cents):'—'}</td><td>{l.dr_cr==='C'?cash(l.amount_cents):'—'}</td></tr>)}</Table>
      <Note>{tr("JE 0092 已核对原币借贷平衡。")}{a.reversed?tr("该凭证已冲销。"):a.posted?tr("已计入本地总账。"):tr("独立复核后，请在总账页确认过账。")}</Note></>}
     {u.histories[a.id]&&<details><summary>{tr("核对历史版本（")}{u.histories[a.id].length}{english()?")":"）"}</summary>{u.histories[a.id].map(h=><Row key={h.version} k={'R'+h.version+' · '+statuses[h.status]}><span>{nameOf(h.name)} · {h.code}　{cash(h.amount)}</span><small>{h.call}　{h.day}　{h.note}</small></Row>)}</details>}
     {review&&me&&a.status==='pending'&&<Note bad>{tr("原经办人不能复核本记录，请交由另一名复核人。")}</Note>}
     {decision?<form className="action fade" onSubmit={form(data=>update(yes||decision==='reject'?'decision':decision,{id:a.id,version:a.version,accept:yes,note:data.note},a.number+' '+actionResult(decision,verbs[decision])))}>
      {yes?<label className="tick"><input type="checkbox" required/>{tr("已核对")} {a.number} {tr("的依据与金额")} {cash(value(a))} {tr("元")}</label>:<Text field="note" label={verbs[decision]+tr("说明")} maxLength={200} hint={tr("必填，请说明原因")}/>}
      {decision==='resubmit'&&<p>{tr("按原内容重提。需更改数据时，请先撤销，再换新编号录入。")}</p>}
      <div className="flex end"><B onClick={()=>Decide('')}>{tr("取消")}</B><Submit>{confirmLabel(decision,verbs[decision])}</Submit></div></form>:
      (act||own)&&<div className="action flex end">{act?<><B onClick={()=>Decide('reject')}>{tr("退回")}</B><B kind="ink" i={Check} onClick={()=>Decide('approve')}>{tr("通过复核")}</B></>:<><B onClick={()=>Decide('void')}>{tr("撤销记录")}</B>{a.status==='returned'&&a.kind==='journal'&&<B onClick={()=>{show('correct',a.id);CashCall(x.capital)}}>{tr("更正收款")}</B>}{a.status==='returned'&&<B kind="ink" onClick={()=>Decide('resubmit')}>{tr("重提")}</B>}</>}</div>}
    </>
 }
 function panel(){
    if(dialog==='detail')return detail()
    if(dialog==='roles')return <><Note>{tr("仅供样例演练。下列岗位对应示例成长二期的初始设置。")}</Note>{identities()}</>
    if(dialog==='fund')return <form onSubmit={form(data=>update('fund',data,tr("已创建基金"),r=>Scope(r.id)))}><Text field="name" label={tr("基金名称")} maxLength={80}/><Submit>{tr("创建基金")}</Submit></form>
    if(dialog==='user')return <form onSubmit={form(data=>update('user',data,tr("已新增用户，请按基金授权")))}><Text label={tr("账号")} field="user" autoComplete="off" maxLength={32}/><Text label={tr("密码")} type="password" field="password" autoComplete="new-password" minLength={12} maxLength={128} hint={tr("至少 12 位")}/><Submit>{tr("新增用户")}</Submit></form>
    if(dialog==='access'){
     const user=u.users.find(i=>i.id===person),role=u.grants.find(g=>g.user===person&&g.fund===scope)?.role||'none'
     return <><Row k={tr("用户")} v={nameOf(user.name)}/>{scope?<form onSubmit={form(data=>update('grant',{uid:person,fund:scope,...data},tr("基金权限已更新")))}>
      <Row k={tr("基金")} v={nameOf(u.funds.find(f=>f.id===scope).name)}/><Select label={tr("角色")} field="role" opts={Object.entries(roles)} defaultValue={role}/>
      <Submit>{tr("保存授权")}</Submit></form>:<p>{tr("请先创建基金。")}</p>}
      <Note>{tr("变更权限后用户需重新登录。停用将同时影响该用户的全部基金。")}</Note>
      {decision?<div className="flex"><B onClick={()=>Decide('')}>{tr("取消")}</B><B onClick={()=>update('toggle',{uid:person,active:!user.active},tr("账号状态已变更"))}>{english()?(user.active?"Confirm disable":"Confirm enable"):"确认"+(user.active?"停用":"启用")}</B></div>:<B onClick={()=>Decide('toggle')}>{user.active?tr("停用账号"):tr("启用账号")}</B>}</>
    }
    if(dialog==='interest')return <form onSubmit={form(data=>update('interest',data,tr("投资关系已提交复核")))}>
     <Text field="name" label={tr("投资者名称")} maxLength={80}/><Text field="code" label={tr("合同编号")} maxLength={40} hint={tr("如 LP-03")}/>
     <Select label={tr("合伙人类别")} field="kind" opts={['LP','GP'].map(k=>[k,k])}/>
     <Text label={tr("认缴金额 · CNY")} field="commit" inputMode="decimal" hint={tr("输入金额，不加千分符")}/><Text label={tr("管理费年费率 · %")} field="rate" inputMode="decimal" hint={tr("1.5 代表 1.5%，豁免填 0")}/>
     <Text field="clause" label={tr("合同条款依据")} hint={tr("协议名称、章节与例外安排")} maxLength={220}/>
     <Text field="effective" type="date" label={tr("生效日")} def={today}/><Submit>{tr("提交复核")}</Submit></form>
    if(dialog==='capital'){
     const seq=8+Math.max(0,calls.length-1)
     return <>
      <form hidden={!!preview} onSubmit={form(data=>run(async()=>{
         const excluded=Object.keys(data).filter(k=>k.startsWith('exclude-')).map(k=>k.slice(8))
         for(const key of excluded)delete data['exclude-'+key]
         const input={...data,fee:!!data.fee,feeMode:data.feeMode?'contract':'quarter',excluded}
         const calc=await api('preview',{...input,fund:u.fund,asUser:u.id})
         Preview({calc,input})
      }))}>
       <Text field="number" label={tr("批次编号")} maxLength={40} def={demo?'CC-'+String(seq).padStart(2,'0'):''}/>
       <Text field="quarter" label={tr("计费季度")} def={demo?'2026-Q3':today.slice(0,4)+'-Q'+(Math.floor(now.getMonth()/3)+1)}/>
       <Text field="due" label={tr("缴款到期日")} type="date" def={demo?'2026-10-15':''}/>
       <Text field="investment" label={tr("投资款总额 · CNY")} inputMode="decimal" hint={tr("仅收管理费请填 0")} def={demo?'5000000':''}/>
       <label className="tick"><input type="checkbox" name="fee" defaultChecked={demo&&calls.length===1}/>{tr("包含本季度管理费")}</label>
       <label className="tick"><input type="checkbox" name="feeMode" defaultChecked/>{english()?'Apply dated contract rules and prorate mid-quarter entries':'按合同分段，季中入伙按日折算'}</label>
       <details><summary>{english()?'Excused investors':'项目排除与豁免'}</summary>
        {active.map(a=><label className="tick" key={a.id}><input type="checkbox" name={'exclude-'+a.id}/>{a.payload.code} · {nameOf(a.payload.name)}</label>)}
        <Text field="exclusionReason" label={english()?'Reason for exclusions':'排除依据'} required={false}/>
        <small>{english()?'Checked agreements are excluded from both components.':'勾选后不参与本批投资款和管理费。'}</small>
       </details>
       <Note>{english()?'Approved fee changes apply automatically. Check each segment before submission.':'已核准的调费条款自动生效。提交前请逐段核对费率和基数。'}</Note><Submit>{tr("试算分摊")}</Submit></form>
       {preview&&<div className="fade">{split(preview.calc)}<div className="flex end action"><B i={ArrowLeft} onClick={()=>Preview(null)}>{tr("调整参数")}</B><B kind="ink" onClick={()=>update('capital',{...preview.input,signature:preview.calc.signature},tr("缴款批次已提交复核"))}>{tr("提交复核")}<ArrowRight size={15}/></B></div></div>}
     </>
    }
    if(dialog==='journal'||dialog==='correct'){
     const old=dialog==='correct'?a.payload:null
     const remaining=r=>bal[cashCall][r.interest].remaining+(old?.capital===cashCall&&old.interest===r.interest?old.amount:0)
     const rows=selectedCall?.payload.rows||[],can=rows.filter(r=>remaining(r)>0)
     return <form onSubmit={form(data=>update(old?'correct':'journal',old?{...data,id:a.id,version:a.version}:data,tr("已生成凭证候选，等待独立复核")))}>
       <Select label={tr("核准批次")} field="capital" value={cashCall} onChange={e=>CashCall(e.target.value)} opts={approved.map(i=>[i.id,i.number+' · '+i.payload.quarter])}/>
       {!can.length?<Note>{tr("该批次暂无可匹配余额，请核对已收款和待复核记录。")}</Note>:<>
        <Select key={cashCall} defaultValue={old?.interest} label={tr("投资者与可匹配金额 · CNY")} field="interest" opts={can.map(r=>[r.interest,nameOf(r.name)+' · '+r.code+'　'+cash(remaining(r))])}/>
        <Text label={tr("银行流水编号")} field="source" maxLength={64} def={old?.source} readOnly={!!old} hint={tr("本基金内唯一")}/><Text label={tr("银行入账日")} field="day" type="date" def={old?.day||today}/>
        <Text label={tr("本次实收 · CNY")} field="amount" def={old?(old.amount/100).toFixed(2):''} inputMode="decimal" hint={tr("支持分笔登记")}/>
        {old&&<Text label={tr("更正说明")} field="note" maxLength={200} hint={tr("保留同一流水编号，说明修改依据")}/>}
        <Note>{tr("提交后占用对应余额。由复核人核对银行依据和凭证候选后核销。")}</Note>
        <Submit>{old?tr("更正并提交复核"):tr("生成候选并提交复核")}</Submit></>}
     </form>
    }
 }

 const title={correct:tr("更正退回收款"),roles:tr("切换样例身份"),user:tr("新增用户"),fund:tr("创建基金"),access:tr("管理权限"),detail:a&&groups[a.kind]+'　'+a.number,interest:tr("新增投资关系"),capital:preview?tr("核对分户试算"):tr("发起缴款"),journal:tr("登记收款")}
 const menus=admin?[tr("权限管理"),tr("操作记录"),teamTitle()]:business?headings:[]
 const limited=!!business&&!!u.duty&&u.scope!=='all'
 const pages={ledger:[3,4,6,8,9],investor:[1,2,4,8,9],operations:[8,9],reporting:[7,9],delivery:[7,9]}
 const visible=k=>limited?k===0||pages[u.scope].includes(k):!(ir&&(k===6||k===8)||u.role==='read'&&k===7)
 const rows=[null,interests,calls,journals,items.filter(i=>i.status===filter)][page]
 const trigger=page===3?'journal':page===1||!active.length?'interest':'capital'
 const launch=prepare&&(!limited||page!==0)&&page<4&&visible(page)&&<B i={Plus} kind="ink" disabled={page===3&&!approved.length} onClick={()=>show(trigger)}>{title[trigger]}</B>
 function body(){
   if((admin&&page===2)||(!admin&&business&&(page===9||limited&&!visible(page))))return <Team {...{u,demo,api,load,say,go}} ui={{B,Table,Note,Empty,cash}}/>
   if(admin)return page===0?people():audit()
   if(!business)return <Empty>{tr("尚无可访问的基金，请管理员授权后重新登录。")}</Empty>
   if(page===0)return home()
   if(page===5)return audit()
   if(page===8&&!ir)return <Operations {...{u,demo,prepare,review,api,load,say,go}} initial={opTab} ui={{B,Table,Empty,Note,Text,Select,Row,cash,today}}/>
   if((ir&&[6,8].includes(page))||(u.role==='read'&&page===7))return home()
   if(page>=6)return <Stage {...{u,page,approved,demo,prepare,review,ir,api,load,say,go,busy}} ui={{B,Table,Empty,Note,Text,Select,Row,Tag,cash,today}}/>
   return <>
     {page===4&&u.opsPending>0&&<B kind="link" onClick={()=>operations(0)}>{english()?'Operations queue':'运营复核与过账'} · {u.opsPending}<ArrowUpRight size={15}/></B>}
     {page===1&&!ir&&<B kind="link" onClick={()=>operations(1)}>{english()?'KYC and closing':'办理 KYC 与签回'}<ArrowUpRight size={15}/></B>}
     {page===1&&!ir&&<Signing {...{u,demo,say}} month={today.slice(0,7)} ui={{B,Table,Note,Empty}} request={(path,p)=>api(path,{...p,fund:u.fund,asUser:u.id})}/>}
     {page===4?<div className="tabs">{['pending','returned','approved','void'].map(k=>[k,statuses[k]]).map(([k,n])=><button key={k} aria-pressed={filter===k} onClick={()=>Filt(k)}>{n}　{items.filter(i=>i.status===k).length}</button>)}</div>:
     <div className="linehead"><p>{['',english()?'Approve agreements and complete KYC in Operations before calls.':'按合同登记认缴和费率，复核后在基金运营办理 KYC，再发起缴款。',tr("打开已核准的批次，查看分户应缴与实收。")+(ir?tr("可逐户下载 Word 核对稿。"):''),tr("按银行流水登记实收。凭证候选经复核后更新核销金额。")][page]}</p><small>{tr("共")} {rows.length} {tr("条　 /　CNY")}</small></div>}
     {records(rows)}
   </>
 }
 return <div aria-busy={busy}>
  <header><div className="top"><button onClick={()=>go(0)}><Logo/></button>
    <nav>{menus.map((s,k)=><button key={s} hidden={!visible(k)} aria-current={page===k?'page':undefined} onClick={()=>k===8?operations(0):go(k)}>{s}</button>)}</nav>
    <div className="tools"><Language/>{demo&&<B kind="link" i={UsersRound} onClick={()=>show('roles')}>{tr("换身份")}</B>}
      <span className="user"><span className="avatar">{nameOf(u.user)[0]}</span><b>{nameOf(u.user)}</b></span>
      <button className="txt" aria-label={tr("退出登录")} title={tr("退出登录")} onClick={logout}><LogOut size={17}/></button></div>
  </div></header>
  <main>
    <div className="fundline"><div><div className="kicker"><i/>{nameOf(u.org)}　 /　{admin?tr("管理员"):roles[u.role||'none']}{u.duty&&(english()?' · Temporary':' · 临时授权')}　 /　{nameOf(u.user)}</div>
      <h1>{limited&&!visible(page)?teamTitle():page===0&&!admin?nameOf(business?.name)||tr("我的工作台"):menus[page]}</h1></div>
      <div className="flex">{business&&<select aria-label={tr("切换基金")} value={u.fund} onChange={e=>{const f=e.target.value;run(async()=>{await load(f);go(0)})}}>{u.funds.map(f=><option key={f.id} value={f.id}>{nameOf(f.name)}</option>)}</select>}
       <button className="txt" title={tr("刷新数据")} aria-label={tr("刷新数据")} onClick={()=>run(async()=>{await load();say(tr("数据已刷新"))})}><RefreshCw size={16}/></button>{launch}</div>
    </div>
    {!dialog&&alert}
    <div className={cx('fade',(page||admin)&&'inner')} key={page+(u.fund||'')+u.id+(u.duty||'')}>{body()}</div>
    <footer><span>FundHarbor　 /　0.9.0 {tr("开发版")}　 ·　{demo?tr("独立样例库，请勿录入真实资料"):tr("本机工作区")}</span><span>{tr("人民币　 ·　独立本地账簿")}</span></footer>
  </main>
  <Dialog.Root open={!!dialog} onOpenChange={v=>{if(!v&&!busy)show()}}>
   <Dialog.Portal><Dialog.Overlay className="veil"/><Dialog.Content className={cx('drawer',((dialog==='detail'&&a?.kind==='capital')||preview)&&'wide')} aria-describedby={undefined} key={dialog+!!preview}>
    <div className="linehead"><div><small>{admin?nameOf(u.org):nameOf(business?.name)}</small><Dialog.Title>{title[dialog]}</Dialog.Title></div><div className="flex"><Language/><Dialog.Close aria-label={tr("关闭")}><X size={20}/></Dialog.Close></div></div>
    <div key={dialog}>{panel()}</div>{alert}
   </Dialog.Content></Dialog.Portal>
  </Dialog.Root>
  {(notice||busy)&&<div className="toast" role="status">{busy?<Clock3 size={16}/>:<CheckCircle2 size={16}/>}{busy?tr("处理中…"):explain(notice)}</div>}
 </div>
}
createRoot(document.getElementById('root')).render(<App/>)
