/* Only the signed-in FundHarbor fund can back this desk. No local path, login or updater endpoints. */
(() => {
  'use strict';
  const network=window.fetch.bind(window), params=new URLSearchParams(location.search);
  const fund=params.get('fund'), asUser=params.get('user'), en=params.get('lang')==='en';
  const response=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json;charset=UTF-8'}});
  const bridge=async(action,data={})=>{
    if(!fund||!asUser) return response({message:'请从 FundHarbor 总账打开'},403);
    const res=await network('/api/je_workspace',{method:'POST',cache:'no-store',
       headers:{'Content-Type':'application/json',['X-'+'FundHarbor']:'1'},body:JSON.stringify({action,fund,asUser,asDuty:params.get('duty')||'',...data})});
    if(res.ok)return res;
    const err=await res.json();
    if([401,403,409].includes(res.status)) status(err.error,true);
    return response({message:err.error,ok:false},res.status);
  };
  let workspace;
  const status=(msg,warn=false)=>{
    const bar=document.getElementById('fh-state');
    if(bar){bar.textContent=msg;bar.classList.toggle('err',warn)}
  };
  const roleText=()=>workspace?.role==='review'?(en?'Review · read-only until close':'复核 · 可查阅和封存'):(en?'Prepare · working copy':'经办 · 工作底稿');
  function paint(){
    if(!workspace||!document.body)return;
    let bar=document.getElementById('fh-strip');
    if(!bar){
      bar=document.createElement('div');bar.id='fh-strip';
      const brand=document.createElement('strong');brand.textContent='FundHarbor';
      const entity=document.createElement('span');entity.id='fh-fund';
      const note=document.createElement('span');note.id='fh-state';note.setAttribute('role','status');
      const exit=document.createElement('button');
      exit.textContent=en?'Close desk':'返回工作台';exit.onclick=()=>{
        const s=window.JEStore?.getSaveState?.();
        if(s&&(s.saving||s.dirty||s.recovery))return status(en?'Resolve pending changes first':'请先处理未保存的更改',true);
        window.close();
        if(!window.closed)status(en?'Switch to the FundHarbor tab':'请切回 FundHarbor 标签页');
      };
      bar.append(brand,entity,note,exit);document.body.prepend(bar)
    }
    document.getElementById('fh-fund').textContent=workspace.name+'  /  '+roleText();
    status(en?'Original JE 0092 · submit vouchers in the ledger':'原版 JE 0092 · 凭证请回总账送审');
  }
  window.fetch=async(url,options={})=>{
    const target=new URL(url,location.href);
    const name=target.pathname.replace(/^\/(?:je92\/)?api\//,'');
    if(target.origin!==location.origin)return response({},403);
    if(name==='workspace'){
      const res=await bridge('workspace');
      if(res.ok){workspace=await res.clone().json();paint()}
      return res;
    }
    if(name==='control/session')return response({ok:!!workspace,user:workspace?.user});
    if(name==='control/users')return response({ok:true,users:[workspace.user]});
    if(name==='db'){
      if(options.method==='PUT'){
        const headers=new Headers(options.headers);
        const scope=headers.get('X-JE-Period-Scope');
        const res=await bridge('write',{candidate:JSON.parse(options.body),operation:headers.get('X-JE-Operation')||'',
            scope:scope?JSON.parse(decodeURIComponent(scope)):null});
        if(res.ok){const rev=(await res.clone().json()).revision;status((en?'Saved working copy · R':'工作底稿已保存 · R')+rev)}
        return res;
      }
      return bridge('read');
    }
    if(name==='control/audit')return bridge('audit',{query:target.search.slice(1)});
    if(name==='workspace/revision')return bridge('revision');
    if(name==='control/lock-book'||name==='control/unlock-book')return bridge(name.endsWith('/lock-book')?'lock':'unlock',{value:JSON.parse(options.body)});
    if(name.startsWith('sources/'))return bridge('source',{id:decodeURIComponent(name.slice(8))});
    if(name==='backup')return bridge('backup');
    if(name==='preferences/appearance')return response({ok:true,appearance:JSON.parse(options.body)});
    if(name==='ping')return response({ok:true});
    if(name==='reference/soi-h1'||name==='flow-query')return response({ok:false},404);
    return response({ok:false,message:en?'Use FundHarbor for system settings. Choose local files directly.':'账户及目录由 FundHarbor 管理，导入请直接选择本机文件。'},403);
  };
  document.addEventListener('DOMContentLoaded',paint,{once:true});
})();
