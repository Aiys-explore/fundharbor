import json, os, subprocess, sys, tempfile, unittest
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.error import HTTPError

TEAM_PASSWORD = os.urandom(20).hex()  # ephemeral, shared only within this test process

ROOT=Path(__file__).resolve().parents[1]

class Client:
    def __init__(self,url):
        self.url=url
        self.cookie=''
    def close_period(self,*,fund,month,signature,accept_warnings):
        """Exercise the same two-step close as the reviewer dashboard."""
        check=self.post('ledger',fund=fund,month=month,precheck=True)
        assert check['signature']==signature and 'precheck' in check
        if check['warnings'] and not accept_warnings:
            raise AssertionError(check['warnings'])
        return self.post('close',fund=fund,month=month,signature=signature,precheck=check['precheck'],
                         acceptWarnings=bool(check['warnings']) and accept_warnings)
    def post(self,path,expected=200,**params):
        req=Request(self.url+'/api/'+path,json.dumps(params).encode(),{
            'Origin':self.url,'Content-Type':'application/json','Cookie':self.cookie,'X-FundHarbor':'1'})
        try:
            res=urlopen(req,timeout=135 if path=='convert' else 15)
        except HTTPError as ex:
            res=ex
        with res:
            if 'Set-Cookie' in res.headers:
                self.cookie=res.headers['Set-Cookie'].split(';')[0]
            data=res.read()
            if res.status!=expected:
                raise AssertionError((path,expected,res.status,data[:160].decode('utf8','replace')))
            if res.headers.get_content_type()=='application/json':
                return json.loads(data)
            return data

class TestLocal(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name)/'测试 空间'
        self.start()
    def start(self):
        p=subprocess.Popen([sys.executable,'-I','-S','-B',str(ROOT/'app/launch.py'),'--data',str(self.root),'--headless'],
            stdout=subprocess.PIPE,encoding='utf-8',cwd=ROOT)
        self.proc=p
        self.addCleanup(self.stop,p)
        address=p.stdout.readline().strip()
        assert address.startswith('http://127.0.0.1:'),address
        self.url,_,self.key=address.partition('#')
        self.url=self.url.rstrip('/')
        self.admin=Client(self.url)
    @staticmethod
    def stop(p):
        if p.poll() is None:
            p.terminate()
            p.wait(5)
        p.stdout.close()
    def setup_org(self):
        return self.admin.post('setup',key=self.key,user='admin',password='Local-example-903',org='测试管理人')
    def test_login_restart(self):
        self.admin.post('setup',403,key='invalid',user='admin',password='Local-example-903',org='甲')
        self.setup_org()
        self.admin.post('setup',409,key=self.key,user='other',password='Local-example-903',org='乙')
        self.admin.post('logout')
        self.admin.post('state',401)
        self.stop(self.proc)
        self.start()
        self.admin.post('login',401,user='admin',password='error')
        got=self.admin.post('login',user='admin',password='Local-example-903')
        self.assertEqual(got['org'],'测试管理人')
        self.assertTrue(got['admin'])
    def team(self):
        self.setup_org()
        self.f=self.admin.post('fund',name='成长二期')['id']
        self.other=self.admin.post('fund',name='另一只基金')['id']
        def make(name,role):
            i=self.admin.post('user',user=name,password=TEAM_PASSWORD)['id']
            self.admin.post('grant',fund=self.f,uid=i,role=role)
            client=Client(self.url)
            client.post('login',user=name,password=TEAM_PASSWORD)
            client.uid=i
            return client
        self.make=make
        self.prep=make('经办01','prepare')
        self.rev=make('复核02','review')
    def test_grants(self):
        self.team()
        self.prep.post('state',403,fund=self.other)
        self.prep.post('user',403,user='x',password=TEAM_PASSWORD)
        self.admin.post('grant',uid=self.prep.uid,fund=self.f,role='none')
        self.prep.post('state',401,fund=self.f)
    def approved(self,path,**data):
        item=self.prep.post(path,fund=self.f,**data)
        self.prep.post('decision',403,fund=self.f,id=item['id'],version=1,accept=True)
        self.rev.post('decision',fund=self.f,id=item['id'],version=1,accept=True)
        return item['id']
    def seeded(self):
        self.team()
        self.lpids=[self.approved('interest',name=n,code='LP'+str(i),kind=k,commit=c,
            rate=r,clause='合约 1.2',effective='2026-01-01') for i,(n,k,c,r) in enumerate([
            ('样例甲','LP','60000000','2'),('样例乙','LP','38000000','1.5'),('示例','GP','2000000','0')])]
        for i,key in enumerate(self.lpids):
            data=dict(type='kyc',interest=key,number='KYC-'+str(i),ref='QA',category='person',
                      identity='sample',signer='signer',suitability='checked',clearance='passed',screening='checked',
                      day='2026-01-01',signed='2026-01-01',expires='2029-12-31')
            sig=self.prep.post('op_preview',fund=self.f,data=data)['signature']
            row=self.prep.post('op_submit',fund=self.f,data=data,signature=sig)
            self.rev.post('op_review',fund=self.f,id=row['id'],version=1,accept=True)
        self.input=dict(fund=self.f,number='CC-08',investment='5000000',fee=True,quarter='2026-Q3',due='2026-10-15')
    def test_approval(self):
        self.seeded()
        x=self.prep.post('preview',**self.input)
        self.assertEqual(x['total'],544250000)
        self.assertEqual([r['due'] for r in x['rows']],[330000000,204250000,10000000])
        self.prep.post('capital',409,**self.input,signature='stale')
        item=self.prep.post('capital',**self.input,signature=x['signature'])
        self.rev.post('decision',fund=self.f,id=item['id'],version=1,accept=False,note='核对')
        self.rev.post('decision',409,fund=self.f,id=item['id'],version=1,accept=True)
        self.prep.post('resubmit',fund=self.f,id=item['id'],version=2)
        self.rev.post('decision',fund=self.f,id=item['id'],version=3,accept=True)
        self.prep.post('capital',409,**self.input,signature=x['signature'])
    def test_self_review_after_role_change(self):
        self.team()
        item=self.prep.post('interest',fund=self.f,name='样例',code='LP1',kind='LP',commit='10',rate='1',clause='条款',effective='2026-01-01')
        self.admin.post('grant',uid=self.prep.uid,fund=self.f,role='review')
        self.prep.post('login',user='经办01',password=TEAM_PASSWORD)
        self.prep.post('decision',403,fund=self.f,id=item['id'],version=1,accept=True)


    def call(self):
        self.seeded()
        x=self.prep.post('preview',**self.input)
        a=self.prep.post('capital',**self.input,signature=x['signature'])
        self.rev.post('decision',fund=self.f,id=a['id'],version=1,accept=True)
        return a
    def test_bank_partial_and_concurrent(self):
        from concurrent.futures import ThreadPoolExecutor
        a=self.call()
        row=dict(fund=self.f,capital=a['id'],interest=self.lpids[0],source='B-01',amount='1250000.01',day='2026-10-08')
        self.prep.post('journal',422,**dict(row,interest='wrong'))
        item=self.prep.post('journal',**row)
        self.prep.post('journal',409,**row)
        self.prep.post('journal',422,**dict(row,source='B-02',amount='2050000'))
        rev2=self.make('复核乙','review')
        def approve(client):
            try:
                client.post('decision',fund=self.f,id=item['id'],version=1,accept=True)
                return True
            except AssertionError as ex:
                if ex.args[0][2]!=409:raise
                return False
        with ThreadPoolExecutor(2) as ex:
            self.assertEqual(sum(ex.map(approve,[rev2,self.rev])),1)
        state=self.prep.post('state',fund=self.f)
        self.assertEqual(state['balances'][a['id']][self.lpids[0]]['cleared'],125000001)
        self.assertEqual(state['balances'][a['id']][self.lpids[0]]['remaining'],204999999)
        self.prep.post('journal',**dict(row,source='B-02',amount='2049999.99'))
    def test_notice(self):
        import io, zipfile
        from openpyxl import load_workbook
        a=self.call()
        ir=self.make('分发','ir')
        raw=ir.post('export',fund=self.f,id=a['id'],format='notice',interest=self.lpids[1])
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            text=z.read('word/document.xml').decode()
            self.assertIn('2,042,500.00',text)
            self.assertIn('样例乙',text)
            self.assertNotIn('样例甲',text)
            self.assertNotIn('{{',text)
        ir.post('export',403,fund=self.other,id=a['id'],format='notice',interest=self.lpids[1])
        self.prep.post('export',403,fund=self.f,id=a['id'],format='notice',interest=self.lpids[0])
        report=self.rev.post('export',fund=self.f,id=a['id'],format='report')
        wb=load_workbook(io.BytesIO(report))
        self.assertEqual(wb['分户核对']['F3'].value,2042500)
        self.assertEqual(wb['分户核对']['G3'].value,0)
        wb.close()

    def test_manual_reverse(self):
        self.team()
        row=dict(day='2026-11-10',number='M1',memo='预提审计费',lines=[
            dict(side='D',account='审计费',amount='100'),dict(side='C',account='应付费用',amount='100')])
        self.prep.post('manual',422,fund=self.f,**dict(row,lines=row['lines'][:1]))
        i=self.approved('manual',**row)
        self.rev.post('post',fund=self.f,id=i,version=2)
        cmd=dict(original=i,number='REV1',day='2026-11-14',memo='撤销计提')
        j=self.approved('reverse',**cmd)
        self.prep.post('reverse',409,fund=self.f,**dict(cmd,number='REV2'))
        self.rev.post('post',fund=self.f,id=j,version=2)
        self.assertEqual([a['closing'] for a in self.rev.post('ledger',fund=self.f,month='2026-11')['accounts']],[0,0])

    def test_receipt_reversal(self):
        a=self.call()
        cmd=dict(fund=self.f)
        original=self.approved('journal',capital=a['id'],interest=self.lpids[0],source='RX-1',amount='100',day='2026-10-10')
        self.rev.post('post',**cmd,id=original,version=2)
        prior=self.rev.post('ledger',**cmd,month='2026-10')
        self.rev.close_period(accept_warnings=True,**cmd,month='2026-10',signature=prior['signature'])
        opposite=self.approved('reverse',original=original,number='REV1',day='2026-11-02',memo='更正收款')
        def cleared():
            return self.prep.post('state',**cmd)['balances'][a['id']][self.lpids[0]]['cleared']
        self.assertEqual(cleared(),10000)
        self.rev.post('post',**cmd,id=opposite,version=2)
        self.assertEqual(cleared(),0)
        self.assertEqual(self.rev.post('ledger',**cmd,month='2026-10')['signature'],prior['signature'])

    def test_custom_merge(self):
        import io,base64,zipfile
        from openpyxl import load_workbook
        a=self.call()
        cfg=dict(fund=self.f,capital=a['id'],interest=self.lpids[1],cutoff='')
        base=self.prep.post('sheet',**cfg)
        raw=self.prep.post('template',**cfg)
        wb=load_workbook(io.BytesIO(base))
        ws=wb['AFS_Output']
        fields={v[0].value:v[3] for v in list(ws.rows)[5:]}
        fields['EMAIL'].value='recipient@example.invalid'
        def enc(b):return base64.b64encode(b).decode()
        def submit(expect,**data):
            stream=io.BytesIO()
            wb.save(stream)
            return self.prep.post('assemble',expect,**cfg,template=enc(raw),excel=enc(stream.getvalue()),**data)
        fields['TOTAL'].value=1
        self.assertIn('TOTAL',submit(422)['error'])
        fields['TOTAL'].value=2042500
        fields['NAME'].value='其他户'
        self.assertIn('NAME',submit(422)['error'])
        fields['NAME'].value='样例乙'
        extended=io.BytesIO()
        with zipfile.ZipFile(io.BytesIO(raw)) as src,zipfile.ZipFile(extended,'w') as out:
            for part in src.namelist():
                data=src.read(part)
                if part=='word/document.xml':
                    data=data.replace(b'{{CODE}}',b'{{CODE}} / {{EXTRA.NOTE}}')
                out.writestr(part,data)
        raw=extended.getvalue()
        ws.append(['EXTRA.NOTE',None,None,'专项说明'])
        self.assertIn('EXTRA.NOTE',submit(422)['error'])
        ws.cell(ws.max_row,8).value='合同附件 A'
        job=submit(200)
        self.assertEqual(job['status'],'prepared')
        wb.close()
        cmd=dict(fund=self.f,id=job['id'],format='word')
        with zipfile.ZipFile(io.BytesIO(self.prep.post('artifact',**cmd))) as z:
            content=z.read('word/document.xml').decode()
        self.assertIn('2,042,500.00',content)
        self.assertNotIn('样例甲',content)
        self.assertIn('专项说明',content)
        self.assertNotIn('{{',content)
        draft=self.prep.post('convert',fund=self.f,id=job['id'],engine='local')
        pdf=self.rev.post('artifact',fund=self.f,id=job['id'],format='pdf')
        self.assertTrue(pdf.startswith(b'%PDF-'))
        self.rev.post('sign',fund=self.f,id=job['id'],hash=draft['hash'],accept=False,note='重核邮箱')
        self.rev.post('sign',409,fund=self.f,id=job['id'],accept=True)
        self.make('IR','ir').post('artifact',403,**cmd)
        submit(200,previous=job['id'])
        self.prep.post('artifact',409,**cmd)

    def test_office_packet(self):
        from openpyxl import load_workbook
        import io,base64,hashlib,email,email.policy
        a=self.call()
        p=dict(fund=self.f,capital=a['id'],interest=self.lpids[0])
        j=self.approved('journal',capital=a['id'],interest=self.lpids[0],source='CX-78',amount='17800',day='2026-10-13')
        self.rev.post('post',id=j,version=2,fund=self.f)
        m=dict(fund=self.f,month='2026-10')
        view=self.rev.post('ledger',**m)
        closed=self.rev.close_period(accept_warnings=True,**m,signature=view['signature'])
        p['cutoff']=closed['end']
        wb=load_workbook(io.BytesIO(self.prep.post('sheet',**p)))
        rows={r[0].value:r[3] for r in list(wb.active.rows)[5:]}
        self.assertEqual(rows['RECEIVED'].value,17800)
        self.assertEqual(rows['OUTSTANDING'].value,3282200)
        rows['EMAIL'].value='check@example.invalid'
        buf=io.BytesIO()
        wb.save(buf)
        wb.close()
        rec=self.prep.post('assemble',**p,excel=base64.b64encode(buf.getvalue()).decode())
        arg=dict(fund=self.f,id=rec['id'])
        self.rev.post('convert',403,**arg)
        info=self.prep.post('convert',**arg,engine=os.environ.get('CX_ENGINE','local'))
        self.assertEqual(info['status'],'pending')
        self.rev.post('sign',409,**arg,accept=True,hash='stale')
        self.rev.post('sign',**arg,accept=True,hash=info['hash'])
        ir=self.make('分发','ir')
        pdf=ir.post('artifact',**arg,format='pdf')
        self.assertEqual(hashlib.sha256(pdf).hexdigest(),info['hash'])
        self.assertTrue(pdf.startswith(b'%PDF'))
        mail=email.message_from_bytes(ir.post('artifact',**arg,format='eml'),policy=email.policy.default)
        self.assertEqual(str(mail['To']),'check@example.invalid')
        self.assertIn('收款对账单',mail['Subject'])
        self.assertEqual(next(mail.iter_attachments()).get_payload(decode=True),pdf)
        if os.environ.get('CX_QA_PDF'):
            Path(os.environ['CX_QA_PDF']).with_suffix('.eml').write_bytes(mail.as_bytes())
        ir.post('outlook',409,**arg,hash='wrong')
        if os.environ.get('CX_QA_PDF'):
            Path(os.environ['CX_QA_PDF']).write_bytes(pdf)

    def make_pending_pack(self):
        import io,base64
        from openpyxl import load_workbook
        a=self.call()
        cfg=dict(fund=self.f,capital=a['id'],interest=self.lpids[1],cutoff='')
        wb=load_workbook(io.BytesIO(self.prep.post('sheet',**cfg)))
        def body(address):
            wb.active.cell(wb.active.max_row,4).value=address
            stream=io.BytesIO()
            wb.save(stream)
            return dict(cfg,excel=base64.b64encode(stream.getvalue()).decode())
        return body

    def test_patch_distribution_access(self):
        body=self.make_pending_pack()
        self.prep.post('assemble',**body('pending@example.invalid'))
        ir=self.make('发送岗','ir')
        state=ir.post('state',fund=self.f)
        self.assertEqual(len(state['packets']),0)
        self.assertNotIn('pending@example.invalid',str(state))

    def test_patch_distribution_superseded(self):
        body=self.make_pending_pack()
        arg=dict(fund=self.f,id=self.prep.post('assemble',**body('old@example.invalid'))['id'])
        ir=self.make('通知','ir')
        pdf=self.prep.post('convert',**arg,engine='local')
        self.assertEqual(ir.post('state',fund=self.f)['packets'],[])
        self.rev.post('sign',**arg,hash=pdf['hash'],accept=True)
        self.assertEqual([b['id'] for b in ir.post('state',fund=self.f)['packets']],[arg['id']])
        self.prep.post('assemble',**body('new@example.invalid'),previous=arg['id'])
        state=ir.post('state',fund=self.f)
        self.assertEqual(state['packets'],[])
        self.assertNotIn('@example.invalid',str(state))
        for kind in ('pdf','eml'):
            ir.post('artifact',409,**arg,format=kind)

    def test_patch_concurrent_revision(self):
        body=self.make_pending_pack()
        job=self.prep.post('assemble',**body('a@example.invalid'))
        self.prep.post('assemble',409,**body('stale@example.invalid'))
        self.prep.post('assemble',**body('b@example.invalid'),previous=job['id'])
        self.prep.post('assemble',409,**body('old@example.invalid'),previous=job['id'])

    def test_patch_invalid_address(self):
        body=self.make_pending_pack()
        for address in ('a..b@example.invalid','.a@example.invalid','a@bad-.invalid'):
            self.prep.post('assemble',422,**body(address))


    def test_correct_returned_receipt(self):
        a=self.call()
        row=dict(fund=self.f,capital=a['id'],interest=self.lpids[0],source='BK77',amount='800',day='2026-10-08')
        item=self.prep.post('journal',**row)
        cmd=dict(fund=self.f,id=item['id'])
        self.rev.post('decision',**cmd,version=1,accept=False,note='金额不符')
        correction={**row,**cmd,'version':2,'note':'复核原件，属于第二户','interest':self.lpids[1]}
        self.prep.post('correct',422,**dict(correction,amount='6000000'))
        self.prep.post('correct',422,**dict(correction,source='BK88'))
        self.rev.post('correct',403,**correction)
        updated=self.prep.post('correct',**dict(correction,amount='1000'))
        self.assertEqual(updated['version'],3)
        self.assertEqual(updated['payload']['lines'][0]['amount_cents'],100000)
        self.assertEqual(updated['status'],'pending')
        lines=self.prep.post('state',fund=self.f)['balances'][a['id']]
        self.assertEqual(lines[self.lpids[0]]['pending'],0)
        self.assertEqual(lines[self.lpids[1]]['pending'],100000)
        self.rev.post('decision',**cmd,version=3,accept=True)
        self.prep.post('correct',409,**dict(correction,version=4))

    def test_stale_capital(self):
        self.seeded()
        x=self.prep.post('preview',**self.input)
        a=self.prep.post('capital',**self.input,signature=x['signature'])
        self.prep.post('preview',409,**dict(self.input,number='CC-09'))
        self.approved('interest',name='新户',code='LP4',kind='LP',commit='2000000',rate='1',clause='协议',effective='2026-01-01')
        self.rev.post('decision',409,fund=self.f,id=a['id'],version=1,accept=True)

    def test_workspace_isolation(self):
        self.seeded()
        first=self.prep
        org_a=self.f
        self.root=self.root.parent/'第二机构'
        self.start()
        self.admin.post('training',403,user='经办01',key=self.key,password='')
        self.seeded()
        self.assertNotEqual(org_a,self.f)
        self.prep.post('state',403,fund=org_a)
        self.assertTrue(set(i['id'] for i in first.post('state',fund=org_a)['items']).isdisjoint(self.lpids))
        self.prep.cookie=first.cookie
        self.prep.post('session',401)
        self.assertEqual(first.post('session')['id'],first.uid)

    def test_limits_and_read_only(self):
        a=self.call()
        viewer=self.make('观察','read')
        viewer.post('preview',403,**self.input)
        viewer.post('export',403,id=a['id'],fund=self.f,format='report')
        viewer.post('state',409,asUser='wrong')
        self.admin.post('toggle',uid=viewer.uid,active=False)
        viewer.post('state',401)
        small=self.prep.post('preview',**dict(self.input,number='CC-X',fee=False,investment='0.03'))
        self.assertEqual([i['investment'] for i in small['rows']],[2,1,0])
        self.prep.post('preview',422,**dict(self.input,number='CC-Y',fee=False,investment='95000000.01'))

    def test_portable_restore(self):
        self.root=self.root/'data'
        self.start()
        a=self.call()
        base=self.root.parent
        script=ROOT/'app/snapshot.py'
        target=base.parent/'新位置'
        subprocess.run([sys.executable,'-B',script,'--base',base],stdout=subprocess.PIPE,check=True)
        backup=next((base/'backups').glob('*.sqlite'))
        copy=[sys.executable,'-B',script,'--base',target,'--restore',backup]
        subprocess.run(copy,stdout=subprocess.PIPE,check=True)
        self.assertNotEqual(subprocess.run(copy,capture_output=True).returncode,0)
        self.root=target/'data'
        self.start()
        restored=Client(self.url)
        restored.post('login',user='经办01',password=TEAM_PASSWORD)
        row=restored.post('state',fund=self.f)['items'][0]
        self.assertEqual(row['id'],a['id'])
        self.assertEqual(row['payload']['total'],544250000)
        self.assertEqual(row['status'],'approved')

    def test_gl_close(self):
        a=self.call()
        data=dict(fund=self.f,capital=a['id'],interest=self.lpids[0],source='B-001',amount='1829.32',day='2026-10-10')
        j=self.prep.post('journal',**data)
        plan=lambda:self.rev.post('ledger',fund=self.f,month='2026-10')
        approval=dict(fund=self.f,id=j['id'],version=1)
        self.rev.post('post',409,**approval)
        self.rev.post('decision',**approval,accept=True)
        approval['version']=2
        self.prep.post('post',403,**approval)
        self.rev.post('post',**approval)
        self.rev.post('post',409,**approval)
        state=plan()
        self.assertEqual(state['debit'],182932)
        self.assertEqual(state['credit'],182932)
        self.assertEqual(state['blocked'],[])
        close=dict(fund=self.f,month='2026-10',signature=state['signature'])
        self.rev.post('close',409,**dict(close,signature='changed'))
        self.rev.close_period(accept_warnings=True,**close)
        self.prep.post('journal',409,**dict(data,source='B-02'))
        self.assertEqual(plan()['cutoff'],'2026-10-31')
        self.assertEqual(self.rev.post('ledger',fund=self.f,month='2026-11')['accounts'][0]['opening'],182932)
        import io
        from openpyxl import load_workbook
        wb=load_workbook(io.BytesIO(self.rev.post('book',fund=self.f,month='2026-10')))
        self.assertEqual(wb['凭证明细']['F2'].value,1829.32)
        wb.close()

