import React,{useState as use,useEffect,useRef} from 'react'
import {RefreshCw,UserRoundCheck,Check,ArrowRight} from 'lucide-react'
import {english,explain,sample,account} from './i18n.jsx'

const T=(a,b)=>english()?b:a
const sections=()=>({all:T('全部业务','All workflows'),investor:T('投资者与缴款','Investors & calls'),operations:T('运营业务','Operations'),ledger:T('凭证与总账','Accounting'),reporting:T('财务报告','Statements'),delivery:T('文件与分发','Documents & delivery')})
const dateHere=()=>new Date(Date.now()+8*3600*1000).toISOString().slice(0,10)
const labels=()=>({prepare:T('经办','Prepare'),review:T('复核','Review'),ir:T('分发','Delivery'),read:T('只读','Read only')})
export const teamTitle=()=>T('协作','Team')
export const scopeTitle=k=>sections()[k]

export default function Team({u,demo,api,load,say,ui,go}){
 const {B,Table,Note,Empty,cash}=ui
 const [selected,Selected]=use(u.fund||u.funds[0]?.id||''),[data,Data]=use(null),[error,Err]=use(''),[busy,Busy]=use(false),[task,Task]=use(''),[role,Role]=use('review'),[act,Act]=use(''),[mine,Mine]=use(false)
 const token=useRef(0),pending=useRef(false)
 const names=sections(),roles=labels(),admin=u.admin
 const fund=admin?selected:u.fund
 const may=!admin&&['prepare','review'].includes(u.role)
 const call=(path,p={})=>api(path,{fund,asUser:u.id,...p})
 async function refresh(){
   const n=++token.current
   const s=admin?await call('team_admin'):may?await call('team_queue'):{rows:[],reviewers:[]}
   if(n===token.current){Data(s);Task('');Act('')}
 }
 async function sync(){
   const updated=await load()
   if(updated.id===u.id&&updated.role===u.role&&updated.duty===u.duty)await refresh()
 }
 async function run(fn){
   if(pending.current)return
   Busy(true);pending.current=true;Err('')
   try{await fn()}catch(e){Err(e.message);if(e.status===401)location.reload()}
   finally{Busy(false);pending.current=false}
 }
 useEffect(()=>{Data(null);if(fund)run(refresh);return ()=>{token.current++}},[u.id,u.role,u.duty,fund])
 const apply=(path,p)=>run(async()=>{await call(path,p);await refresh();say(T('已记录','Recorded'))})
 const asName=id=>sample(u.users?.find(a=>a.id===id)?.name||data?.reviewers?.find(a=>a.id===id)?.name||u.items?.find(x=>x.creator===id)?.author||(id===u.id?u.user:id?.slice(0,7)),demo)
 const assignedUsers=admin?u.users.filter(x=>x.active&&u.grants.some(g=>g.user===x.id&&g.fund===fund)):[]
 const limit=n=>n==null?T('无限额','No limit'):cash(n)
 const opts=values=>Object.entries(values).map(([key,v])=><option key={key} value={key}>{v}</option>)
 const choice=async e=>{e.preventDefault();const id=new FormData(e.currentTarget).get('roleId');run(async()=>{await call('switch_duty',{id});await load();say(T('工作角色已切换','Acting role changed'))})}
 const selectedTask=data?.rows?.find(x=>x.key===task)
 function assignment(r){
   const eligible=data.reviewers.filter(x=>x.id!==r.creator&&x.id!==r.endorsedBy&&['all',r.scope].includes(x.scope)&&(x.limit==null||r.amount<=x.limit))
   const showName=x=>asName(x)||'—'
   const id=r.key.split('/')[1],item=u.items.find(a=>a.id===id)
   return <div className="je-batch" key={r.stamp}><div className="linehead"><h3>{r.number}</h3><B onClick={()=>Task('')}>{T('收起','Collapse')}</B></div>
    <p>{names[r.scope]}　·　{T('经办','Maker')} {showName(r.creator)}　·　CNY {cash(r.amount)}　·　R{r.version}</p>
    <p>{T('终审或过账人','Final reviewer or poster')}　{showName(r.assigned)}　{r.required&&T('初审人','First reviewer')+' '+showName(r.endorsedBy)}</p>
    {item?.payload?.lines&&<Table head={[T('科目','Account'),T('借方','Debit'),T('贷方','Credit')]}>{item.payload.lines.map((l,i)=><tr key={i}><td>{account(l.account,demo)}</td><td>{l.dr_cr==='D'?cash(l.amount_cents):'—'}</td><td>{l.dr_cr==='C'?cash(l.amount_cents):'—'}</td></tr>)}</Table>}
    <div className="flex">
    <B i={ArrowRight} onClick={()=>go(r.status==='approved'&&r.scope==='ledger'&&item?6:r.scope==='delivery'||r.scope==='reporting'?7:id&&!item?8:4)}>{T('到业务页面核对','Open workflow')}</B>
    {u.role==='review'&&r.required&&!r.endorsedBy&&u.id!==r.creator&&u.id!==r.assigned&&<B i={UserRoundCheck} onClick={()=>Act('endorse')}>{T('记录初审','First review')}</B>}
    {(u.id===r.creator||u.role==='review'&&(!r.assigned||r.assigned===u.id))&&<B onClick={()=>Act('assign')}>{T('指派或移交','Assign or hand off')}</B>}</div>
    {act==='endorse'&&<form onSubmit={e=>{e.preventDefault();apply('team_endorse',{key:r.key,stamp:r.stamp})}}><label className="tick"><input type="checkbox" required/>{T('我已在业务页面核对依据和本版本金额，后续由另一名复核人终审','I checked this version and amount in the workflow. A different reviewer must approve.')}</label>
    <button className="b ink">{T('确认初审','Confirm first review')}</button></form>}
    {act==='assign'&&<form onSubmit={e=>{e.preventDefault();apply('team_assign',{key:r.key,stamp:r.stamp,...Object.fromEntries(new FormData(e.currentTarget))})}}>
    <div className="je-filter"><label>{T('最终复核或过账人','Final reviewer or poster')}<select name="uid" defaultValue="" required={!r.assigned}><option value="">{r.assigned?T('解除指派','Release assignment'):T('请选择','Select')}</option>{eligible.filter((o,i)=>eligible.findIndex(a=>a.id===o.id)===i).map(x=><option key={x.id} value={x.id}>{sample(x.name,demo)}</option>)}</select></label><label>{T('交接说明','Handoff note')}<input required name="reason" maxLength={180}/></label></div><button className="b ink">{T('确认移交','Confirm handoff')}</button></form>}
   </div>
 }
 if(!fund)return <Empty>{T('请先创建基金并分配基础角色','Create a fund and assign primary roles first')}</Empty>
 return <div className="je-desk team-view"><div className="je-inner">
 <div className="linehead"><h3>{admin?T('临时授权与复核规则','Acting roles and controls'):T('当前工作角色','Acting role')}</h3><div className="flex">
 {admin&&<select value={selected} disabled={busy} onChange={e=>Selected(e.target.value)} aria-label={T('授权基金','Fund for access')}>{u.funds.map(f=><option key={f.id} value={f.id}>{sample(f.name,demo)}</option>)}</select>}
 <B i={RefreshCw} disabled={busy} onClick={()=>run(sync)}>{T('刷新协作信息','Refresh team')}</B></div></div>
 {!admin&&<form onSubmit={choice} key={u.duty||'base'} className="role-switch">
 <select aria-label={T('工作角色','Acting role')} defaultValue={u.duty||''} name="roleId"><option value="">{T('基础','Primary')} · {roles[u.baseRole]}</option>
 {u.duties?.map(d=><option key={d.id} value={d.id}>{roles[d.role]} · {names[d.scope]} · {d.end} · {limit(d.limit)}</option>)}</select>
 <button className="b ink" disabled={busy||!u.duties?.length}>{T('切换工作角色','Switch acting role')}</button></form>}
 {!admin&&<p>{T('仅切换本次登录在本基金中的角色。授权按上海日期生效，金额按人民币元。','Changes only this fund in this session. Dates follow Shanghai time, amounts are CNY.')}</p>}
 {error&&<Note bad>{explain(error)}</Note>}
 {data&&<fieldset disabled={busy}>
 {admin?<><div className="stats"><div><small>{T('当前有效临时授权','Active acting roles')}</small><b>{data.duties.filter(x=>x.effective).length}</b></div><div><small>{T('双人复核门槛 · CNY','Two-reviewer threshold · CNY')}</small><b>{data.threshold?cash(data.threshold):T('未启用','Off')}</b></div><div><small>{T('已指派待办','Assigned tasks')}</small><b>{data.assignments.length}</b></div></div>
 <details className="fin-layout" key={'limit'+data.version}><summary>{T('调整双人复核门槛','Change approval threshold')}</summary>
 <p>{T('单据金额达到门槛时，需先初审，再由另一人核准。修改门槛会使在途初审失效，留空关闭。','Items at or above this amount require two independent reviewers. A change invalidates pending first reviews. Leave blank to disable.')}</p>
 <form onSubmit={e=>{e.preventDefault();apply('team_limit',{version:data.version,...Object.fromEntries(new FormData(e.currentTarget))})}}>
 <div className="je-filter"><label>{T('门槛 · 元','Threshold · CNY')}<input name="threshold" defaultValue={data.threshold?data.threshold/100:''} inputMode="decimal"/></label><label>{T('调整依据','Reason')}<input name="reason" required/></label></div><button className="b ink">{T('保存门槛','Save threshold')}</button></form></details>
 <details open className="fin-layout" key={fund+'-'+data.duties.length}><summary>{T('增加限时工作角色','Add temporary role')}</summary>
 {assignedUsers.length?<form onSubmit={e=>{e.preventDefault();apply('duty_grant',Object.fromEntries(new FormData(e.currentTarget)))}}>
 <div className="je-filter"><label>{T('授权对象','Person')}<select name="uid" required defaultValue=""><option value="">{T('请选择','Select')}</option>{assignedUsers.map(x=><option value={x.id} key={x.id}>{asName(x.id)}</option>)}</select></label>
 <label>{T('临时岗位','Temporary role')}<select name="role" value={role} onChange={e=>Role(e.target.value)}>{opts({review:roles.review,prepare:roles.prepare,ir:roles.ir})}</select></label>
 <label>{T('业务范围','Scope')}<select name="scope" key={role} required defaultValue=""><option value="">{T('请选择','Select')}</option>{opts(role==='ir'?{delivery:names.delivery}:names)}</select></label>
 <label>{T('生效日','Start date')}<input name="start" type="date" required defaultValue={dateHere()}/></label><label>{T('到期日（含）','Through date')}<input name="end" type="date" required defaultValue={dateHere()}/></label>
 {role==='review'&&<label>{T('单笔及单批复核上限 · 元','Approval limit · CNY')}<input name="limit" inputMode="decimal" placeholder={T('留空不设限','Blank for no limit')}/></label>}
 <label>{T('授权依据','Authority')}<input name="reason" required maxLength={200}/></label></div>
 <button className="b ink">{T('确认新增授权','Grant temporary role')}</button></form>:<Note>{T('先在权限管理授予基金基础角色。','Grant a primary fund role in Access first.')}</Note>}</details>
 {data.duties.length>0&&<Table head={[T('用户','User'),T('岗位','Role'),T('范围','Scope'),T('有效期','Dates'),T('额度','Limit'),T('操作','Action')]}>{data.duties.map(r=><tr key={r.id}><td>{asName(r.uid)}<small>{r.reason}</small></td><td>{roles[r.role]}</td><td>{names[r.scope]}</td><td>{r.start} – {r.end}</td><td>{limit(r.limit)}</td><td>{r.revoked?T('已撤销','Revoked'):<B onClick={()=>Task(r.id)}>{T('撤销授权','Revoke')}</B>}</td></tr>)}</Table>}
 {data.assignments.map(r=><div key={r.key} className="flex mail-preview">{r.key.slice(0,18)}… · {sample(r.name,demo)}<B onClick={()=>Task(r.key)}>{T('解除指派','Release assignment')}</B></div>)}
 {task&&<form className="je-filter" onSubmit={e=>{e.preventDefault();const reason=new FormData(e.currentTarget).get('reason');const x=data.assignments.find(x=>x.key===task);x?apply('team_assign',{uid:'',key:task,stamp:x.stamp,reason}):apply('duty_revoke',{id:task,reason})}}>
 <label>{T('解除依据','Reason for removal')}<input name="reason" required/></label><button className="b ink">{T('确认解除','Confirm removal')}</button></form>}</>:may&&<>
 <div className="linehead balance"><h3>{T('协作待办','Review queue')} · {data.rows.length}</h3><small>{T('双人门槛','Two reviewers from')}　{data.threshold?cash(data.threshold):T('未启用','Off')}</small></div>
 <label className="tick"><input type="checkbox" checked={mine} onChange={e=>Mine(e.target.checked)}/>{T('只看指派给我或由我发起的事项','Only items assigned to me or created by me')}</label>
 <div className="je-scroll"><Table head={[T('事项','Item'),T('业务域','Scope'),'CNY',T('步骤','Stage'),T('指派给','Assigned to'),T('操作','Actions')]}>{data.rows.filter(r=>!mine||[r.creator,r.assigned].includes(u.id)).map(r=><tr key={r.key}><td>{r.number}<small>R{r.version}</small></td><td>{names[r.scope]}</td><td>{cash(r.amount)}</td><td>{r.status==='approved'?T('待过账','Post'):r.required?!r.endorsedBy?T('待初审','First review'):T('待终审','Final review'):T('待核准','Review')}</td><td>{asName(r.assigned)||'—'}</td><td><B onClick={()=>{Task(r.key);Act('')}}>{T('处理待办','Open task')}</B></td></tr>)}</Table></div>
 {selectedTask&&assignment(selectedTask)}</>}
 </fieldset>}
 </div></div>
}
