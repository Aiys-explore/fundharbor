pragma journal_mode=WAL;
create table if not exists organization(name text not null);
create table if not exists users(
 id text primary key,name text not null unique collate nocase,salt text,pw text,admin integer default 0,
 active integer default 1, fails integer default 0,blocked integer default 0
);
create table if not exists sessions(token text primary key,user text references users,expires integer);
create table if not exists funds(id text primary key, name text not null unique);
create table if not exists grants(
 user text references users, fund text references funds,
 role text not null check(role in ('prepare','review','ir','read')), primary key(user,fund)
);
create index if not exists scope_lookup on grants(fund);
create table if not exists packets(
 id text primary key, fund text references funds, capital text references actions, interest text references actions,
 cutoff text, rev integer, maker text references users, reviewer text references users, created text,
 status text, note text, meta text, template blob, workbook blob, word blob, pdf blob, pdfhash text, draft text default '',
 unique(fund,capital,interest,cutoff,rev)
);
create table if not exists actions(
 id text primary key, fund text references funds not null, kind text not null, number text not null collate nocase,
 payload text not null, creator text references users not null, dt text not null, reviewer text references users,
 version integer default 1, status text default 'pending', note text default '',
 unique(fund,kind,number)
);
create table if not exists revisions(
 id text references actions, version integer, snapshot text not null, primary key(id,version)
);
create table if not exists audit(
 seq integer primary key,dt text,actor text,action text,ref text,fund text,note text
);
create index if not exists audit_lookup on audit(fund,seq);
create table if not exists postings(
 item text primary key references actions, fund text not null references funds, seq integer not null,
 day text not null, actor text not null references users, dt text not null, snapshot text not null, unique(fund,seq)
);
create table if not exists periods(
 fund text not null references funds, cutoff text not null, actor text not null references users, dt text not null,
 signature text not null,snapshot text not null, primary key(fund,cutoff)
);
create trigger if not exists posted_fixed before update on postings begin select raise(abort,'posted'); end;
create trigger if not exists posted_retained before delete on postings begin select raise(abort,'posted'); end;
create trigger if not exists period_fixed before update on periods begin select raise(abort,'closed'); end;
create trigger if not exists period_retained before delete on periods begin select raise(abort,'closed'); end;
create trigger if not exists audit_nodelete before delete on audit begin select raise(abort,'read only'); end;
create trigger if not exists audit_noupdate before update on audit begin select raise(abort,'read only'); end;
create table if not exists je_versions(
 fund text references funds, revision integer not null, actor text not null references users,
 created text not null, checksum text not null, payload blob not null, primary key(fund,revision)
);
create table if not exists je_sources(
 fund text references funds, digest text not null, content blob not null, primary key(fund,digest)
);
create trigger if not exists je_versions_fixed before update on je_versions begin select raise(abort,'immutable'); end;
create trigger if not exists je_versions_keep before delete on je_versions begin select raise(abort,'immutable'); end;
create trigger if not exists je_sources_fixed before update on je_sources begin select raise(abort,'immutable'); end;
create trigger if not exists je_sources_keep before delete on je_sources begin select raise(abort,'immutable'); end;
create table if not exists financial_reports(
 id text primary key, fund text references funds, month text not null, revision integer not null,
 creator text references users, created text, reviewer text references users, decided text, note text,
 status text not null, version integer not null, signature text not null, payload blob not null,
 xlsx blob, pdf blob, xlsxhash text,pdfhash text,unique(fund,month,revision)
);
create trigger if not exists fin_final before update on financial_reports when old.status!='pending'
begin select raise(abort,'immutable'); end;
create trigger if not exists fin_keep before delete on financial_reports begin select raise(abort,'immutable'); end;
create table if not exists financial_formats(
 id text primary key,fund text references funds,creator text references users,name text not null,
 parameters text not null,created text,unique(fund,name)
);
create table if not exists batch_jobs(
 id text primary key, fund text references funds, maker text references users, created text,
 capital text references actions, cutoff text, engine text, config text, template blob, signature text
);
create table if not exists batch_steps(
 job text references batch_jobs, idx integer not null, input text not null, status text not null, error text,
 packet text references packets, attempts integer default 0, updated text, primary key(job,idx)
);
create table if not exists draft_checks(
 id text primary key, fund text references funds, packet text references packets, requester text references users,
 ref text, conclusion text, created text, reviewer text references users, decision text, decided text
);
create table if not exists duties(
 id text primary key,fund text references funds,uid text references users,role text,scope text,
 start text,end text,cap integer,reason text,created text,byuser text references users,revoked text
);
create index if not exists duties_lookup on duties(fund,uid);
create table if not exists role_choices(
 token text,fund text references funds,user text references users,duty text references duties,primary key(token,fund)
);
create trigger if not exists release_role after delete on sessions begin delete from role_choices where token=old.token; end;
create table if not exists approval_policy(
 fund text primary key references funds,threshold integer,version integer,changed text,byuser text references users
);
create table if not exists workflow_tasks(
 fund text references funds,key text,version integer,revision integer,assigned text,firstuser text,
 firstduty text,policy integer,primary key(fund,key,version)
);
create table if not exists render_leases(
 packet text primary key references packets, owner text not null, expires integer not null
);
create unique index if not exists draft_checks_open on draft_checks(packet) where reviewer is null;
create table if not exists draft_inflight(
 packet text primary key references packets, started integer not null
);

create table if not exists fx_certificates(
 id text primary key, fund text not null references funds, book text not null,
 day text not null, number text not null, maker text not null references users,
 submitted text not null, version_hash text not null, signature text not null unique,
 payload text not null, unique(fund,number)
);
create index if not exists fx_scope on fx_certificates(fund,day,book);
create table if not exists fx_decisions(
 certificate text primary key references fx_certificates, reviewer text not null references users,
 accepted integer not null check(accepted in (0,1)), note text not null, decided text not null
);
create trigger if not exists fx_certificate_update before update on fx_certificates begin select raise(abort,'Immutable certificate'); end;
create trigger if not exists fx_certificate_delete before delete on fx_certificates begin select raise(abort,'Immutable certificate'); end;
create trigger if not exists fx_decision_update before update on fx_decisions begin select raise(abort,'Immutable review'); end;
create trigger if not exists fx_decision_delete before delete on fx_decisions begin select raise(abort,'Immutable review'); end;

create table if not exists security_checks(
 id text primary key, fund text not null references funds, book text not null, day text not null,
 number text not null, maker text not null references users, submitted text not null, version_hash text not null,
 signature text not null unique, payload text not null, unique(fund,number)
);
create index if not exists security_scope on security_checks(fund,book,day);
create table if not exists security_decisions(
 certificate text primary key references security_checks, reviewer text not null references users,
 accepted integer not null check(accepted in (0,1)), note text not null, decided text not null
);
create trigger if not exists security_check_update before update on security_checks begin select raise(abort,'Immutable security mark'); end;
create trigger if not exists security_check_delete before delete on security_checks begin select raise(abort,'Immutable security mark'); end;
create trigger if not exists security_decision_update before update on security_decisions begin select raise(abort,'Immutable approval'); end;
create trigger if not exists security_decision_delete before delete on security_decisions begin select raise(abort,'Immutable approval'); end;
