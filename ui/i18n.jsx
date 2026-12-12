import React,{useSyncExternalStore} from 'react'
import {Globe2} from 'lucide-react'
import labels from './english.json'
import messages from './messages.json'

const langKey='fundharbor_ui'
const listeners=new Set()
function load(){
 try{
  const choice=document.cookie.split('; ').find(x=>x.startsWith(langKey+'='))?.split('=')[1] || localStorage.getItem(langKey)
  return choice==='en'?'en':'zh'
 }catch{return 'zh'}
}
let language=load()
export const english=()=>language==='en'
const subscribe=fn=>{listeners.add(fn);return ()=>listeners.delete(fn)}
export function useLanguage(){return useSyncExternalStore(subscribe,()=>language)}
function apply(){
 document.documentElement.lang=english()?'en':'zh-CN'
 document.title='FundHarbor · '+(english()?'Fund operations':'基金运营')
 listeners.forEach(f=>f())
}
function toggle(){
 language=english()?'zh':'en'
 try{document.cookie=langKey+'='+language+'; Path=/; SameSite=Strict; Max-Age=31536000'}catch{}
 try{localStorage.setItem(langKey,language)}catch{}
 apply()
}
apply()
window.addEventListener('focus',()=>{const v=load();if(v!==language){language=v;apply()}})
export function Language(){
 useLanguage()
 return <button className="locale" type="button" onClick={toggle} lang={english()?'zh-CN':'en'} aria-label={english()?'切换到中文':'Switch to English'} title={english()?'切换到中文':'Switch to English'}><Globe2 size={16}/><span>{english()?'中文':'EN'}</span></button>
}
export const tr=k=>english()?(labels[k]??k):k
const matchers=Object.keys(messages).sort((a,b)=>b.length-a.length)
export function explain(s){
 if(!s)return s
 if(s.includes(' / ')&&/[\u4e00-\u9fff]/.test(s)&&/^[a-zA-Z]/.test(s))return s.split(' / ')[english()?0:1]
 if(!english())return s
 if(messages[s]||labels[s])return messages[s]||labels[s]
 if(!/[\u4e00-\u9fff]/.test(s))return s
 if(s.endsWith(' 超出系统内登记的剩余认缴额度'))return s.replace(' 超出系统内登记的剩余认缴额度',' exceeds the remaining commitment.')
 for(const k of matchers)if(s.includes(k))s=s.replaceAll(k,messages[k])
 return s.replaceAll('、',', ').replaceAll('。','.')
}
export function activity(s){
 if(!english())return s
 if(s.startsWith('提取 '))return 'Downloaded '+s.slice(3)
 if(s.startsWith('导出缴款核对稿 '))return 'Call proof exported · '+s.slice('导出缴款核对稿 '.length)
 return messages[s]??s
}
// Only localize the built-in demo labels. General fund data and document content are not translated.
const people=new Set(['经办01','复核02','分发03','只读04','管理05','示例成长二期','示例创投一期','示例资产 · 样例','样例甲实业','样例乙投资','示例合伙','主协议 §6.1','补充协议 B §2','GP 费用豁免 §4'])
export const sample=(s,demo)=>demo&&people.has(s)?tr(s):s
// The ledger groups entries by the original account name. Never replace a user-entered key.
export function account(s,demo){
 if(!english())return s
 const a={'应付业绩报酬留存':'Contractual Carry holdback','证券估值调整':'Securities valuation adjustment','证券公允价值变动损益':'Fair value gain or loss on securities',...{"现金":"Cash","库存现金":"Cash on hand","证券结算款":"Securities settlement cash","其他货币资金":"Other monetary funds","应收利息":"Interest receivable","应收股利":"Dividends receivable","其他应收款":"Other receivables","交易性金融资产":"Trading assets","公允价值调整":"Fair value adjustment","应收清算款":"Settlement receivable","存出保证金":"Deposits posted","固定资产":"Fixed assets","证券投资成本":"Securities at cost","应付管理费":"Management fees payable","其他应付款":"Other payables","应付清算款":"Settlement payable","应交税费":"Taxes payable","短期借款":"Short-term borrowings","应付托管费":"Custody fees payable","应付利息":"Interest payable","应付审计费":"Audit fees payable","托管留存款":"Escrow retention","实收资本":"Paid-in capital","合伙人资本":"Partners’ capital","实收基金":"Paid-in fund capital","资本公积":"Capital reserve","未分配利润":"Retained earnings","本年利润":"Current year earnings","期初权益":"Opening equity","公允价值变动损益":"Changes in fair value","股利收入":"Dividend income","汇兑损益":"FX gain or loss","其他收益":"Other gains","其他收入":"Other income","分红收入":"Distributions received","汇兑收益":"FX gains","审计费":"Audit fees","管理费":"Management fees","托管费":"Custody fees","手续费":"Service charges","交易费用":"Transaction costs","财务费用":"Finance costs","所得税费用":"Income tax expense","税费":"Taxes and levies","其他费用":"Other expenses"},'代收补偿利息':'Equalisation held for partners','业绩报酬费用':'Carried interest expense','预提业绩报酬':'Accrued carried interest','利息收入':'Interest income','银行手续费':'Bank fees','银行存款':'Bank deposits','投资人来款待分配':'Unallocated investor funds','长期股权投资':'Long-term equity investments','投资收益':'Investment income','应收退出款':'Exit proceeds receivable','应付投资人分配':'Distributions payable','应付业绩报酬':'Carry payable','利润分配':'Profit allocation','预提费用':'Accrued expenses','应付费用':'Expenses payable','预付费用':'Prepaid expenses'}
 const en=Object.hasOwn(a,s)?a[s]:s.startsWith('费用 · ')?'Expense · '+s.slice(5):null
 return en?(demo?en:s+' · '+en):s
}
export const actionResult=(decision,s)=>english()?({approve:'approved',reject:'returned',void:'voided',resubmit:'resubmitted'})[decision]:'已'+s
export const confirmLabel=(decision,s)=>english()?({approve:'Confirm approval',reject:'Confirm return',void:'Confirm void',resubmit:'Confirm resubmission'})[decision]:'确认'+s

