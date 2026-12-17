-- SOMENTE banco descartável, PostgreSQL 16. Criar service_role NOLOGIN antes
-- da 007. Aplicar 006–009 como proprietário com permissão de SET ROLE.
-- Sem IF NOT EXISTS: abortar se as tabelas de negócio já existirem.
begin;
set local plpgsql.check_asserts = on;
set local search_path = pg_catalog, pg_temp;

create table public.reminder_logs (
  external_message_id text, status text, nr_contrato text, reminder_type text,
  cd_whatsapp text, sent_at timestamptz
);
create table public.bd_producao (
  nr_contrato text, nm_cpfcnpj_consorciado text, cd_whatsapp text,
  nm_consorciado text, nr_grupo text, nr_cota text, dt_cancelamento date
);
create table public.lances (
  nr_contrato text primary key, tp_lance text, pct_lance numeric,
  diluicao_em_parcelas boolean, manual text
);
revoke all on public.reminder_logs, public.bd_producao, public.lances from public, service_role;

insert into public.bd_producao values
  ('001','123.456.789-00','+55 (00) 90000-0000','Teste','01','1-1',null),
  ('002','12345678900','5500900000000','Teste','02','2-2',null),
  ('003','12345678900','5500900000000','Teste','03','3-3',null);
insert into public.reminder_logs
select 'ref', 'sent', nr_contrato, 'offer_fidelidade_15', '55 00 90000-0000', date '2000-01-02'
from public.bd_producao;
insert into public.reminder_logs values
  ('older','sent','002','offer_fidelidade_30','5500900000000','2000-01-01'),
  ('failed','failed','001','offer_fidelidade_10','5500900000000','2000-01-03');
insert into public.lances values
  ('001','FIDELIDADE',30,false,'preservar'), ('003','FIDELIDADE',10,false,'manual');

do $$
declare
  fn regprocedure := 'public.apply_offer_reply(text,text,text,text[])'::regprocedure;
begin
  assert has_function_privilege('service_role', fn, 'EXECUTE');
  assert (select prosecdef and 'search_path=pg_catalog, pg_temp' = any(proconfig)
          from pg_proc where oid = fn);
  assert not exists (
    select from pg_proc p
    cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
    where p.oid = fn and a.grantee <> p.proowner
      and (a.grantee <> 'service_role'::regrole or a.is_grantable)
  );
end;
$$;

create function pg_temp.reject_reply(
  ref text default 'ref', action text default 'accept_offer_group',
  phone text default '5500900000000', contracts text[] default array['001','002','003']
) returns void language plpgsql as $$
begin
  perform public.apply_offer_reply(ref, action, phone, contracts);
  raise exception 'Deveria ter rejeitado a resposta';
exception when invalid_parameter_value then null;
end;
$$;

do $$
declare
  bad text;
begin
  -- Retirar o bloqueio por downgrade para isolar os demais cenários.
  update public.lances set pct_lance = 30 where nr_contrato = '003';
  perform pg_temp.reject_reply(ref => null);
  perform pg_temp.reject_reply(action => 'other');
  perform pg_temp.reject_reply(phone => '5500900000001');
  perform pg_temp.reject_reply(contracts => null);
  perform pg_temp.reject_reply(contracts => '{}');
  perform pg_temp.reject_reply(contracts => array['001','002']);
  perform pg_temp.reject_reply(contracts => array['001','002','004']);
  perform pg_temp.reject_reply(contracts => array['001','002','003','003']);
  perform pg_temp.reject_reply(contracts => array['001','002','003','004']);
  perform pg_temp.reject_reply(contracts => array['001','002',null]);
  perform pg_temp.reject_reply(ref => 'failed', contracts => array['001']);
  perform pg_temp.reject_reply(ref => 'older', contracts => array['002']);
  update public.reminder_logs set sent_at = date '2000-01-02' where external_message_id = 'older';
  perform pg_temp.reject_reply();
  update public.reminder_logs set sent_at = date '2000-01-01' where external_message_id = 'older';

  update public.reminder_logs set cd_whatsapp = null where nr_contrato = '003';
  perform pg_temp.reject_reply();
  update public.reminder_logs set cd_whatsapp = '5500900000000', reminder_type = 'offer_fidelidade_20'
    where nr_contrato = '003';
  perform pg_temp.reject_reply();
  foreach bad in array array[null,'payment','offer_fidelidade_0','offer_fidelidade_101','offer_fidelidade_15x'] loop
    update public.reminder_logs set reminder_type = bad where external_message_id = 'ref';
    perform pg_temp.reject_reply();
  end loop;
  update public.reminder_logs set reminder_type = 'offer_fidelidade_15' where external_message_id = 'ref';
  update public.bd_producao set dt_cancelamento = date '2000-01-03' where nr_contrato = '003';
  perform pg_temp.reject_reply();
  update public.bd_producao set dt_cancelamento = null, cd_whatsapp = '5500900000001' where nr_contrato = '003';
  perform pg_temp.reject_reply(action => 'offer_questions');
  update public.bd_producao set cd_whatsapp = '5500900000000' where nr_contrato = '003';
  foreach bad in array array[null,'11111111111','98765432100'] loop
    update public.bd_producao set nm_cpfcnpj_consorciado = bad where nr_contrato = '003';
    perform pg_temp.reject_reply();
  end loop;
  update public.bd_producao set nm_cpfcnpj_consorciado = '12345678900' where nr_contrato = '003';
  update public.lances set tp_lance = 'LIVRE' where nr_contrato = '003';
  perform pg_temp.reject_reply();
  update public.lances set tp_lance = 'FIDELIDADE', pct_lance = 15 where nr_contrato = '003';
  perform pg_temp.reject_reply();
  update public.lances set pct_lance = 10 where nr_contrato = '003';
  perform pg_temp.reject_reply();
  assert (select pct_lance = 30 from public.lances where nr_contrato = '001');
  assert not exists (select from public.lances where nr_contrato = '002');
  assert not exists (select from servopa_private.operations where operation_type = 'apply_offer_reply');
  update public.lances set tp_lance = 'FIXO' where nr_contrato = '003';
end;
$$;

set local role service_role;
do $$
declare
  ids text[] := array['003','001','002'];
  reply jsonb;
begin
  reply := public.apply_offer_reply('ref','offer_questions','+55 (00) 90000-0000',ids);
  assert reply @> '{"status":"questions","phone":"5500900000000","pct_lance":15}'::jsonb;
  assert jsonb_array_length(reply->'contratos') = 3;
  assert reply #>> '{contratos,0,nr_contrato}' = '001';
  assert public.apply_offer_reply('ref','offer_questions','5500900000000',ids)->>'status' = 'duplicate';
end;
$$;
reset role;
do $$
begin
  assert (select count(*) = 2 from public.lances);
  assert (select pct_lance = 30 from public.lances where nr_contrato = '001');
  assert (select tp_lance = 'FIXO' from public.lances where nr_contrato = '003');
end;
$$;

set local role service_role;
do $$
declare
  reply jsonb;
begin
  reply := public.apply_offer_reply('ref','accept_offer_group','5500900000000',array['003','002','001']);
  assert reply @> '{"status":"applied","tp_lance":"FIDELIDADE","pct_lance":15}'::jsonb;
  assert public.apply_offer_reply('ref','accept_offer_group','5500900000000',
                                  array['001','002','003']) = '{"status":"duplicate"}'::jsonb;
end;
$$;
reset role;
do $$
begin
  assert (select count(*) = 3 from public.lances where tp_lance = 'FIDELIDADE' and pct_lance = 15);
  assert (select manual = 'preservar' and not diluicao_em_parcelas from public.lances where nr_contrato = '001');
  assert (select diluicao_em_parcelas from public.lances where nr_contrato = '002');
  assert (select manual = 'manual' and not diluicao_em_parcelas from public.lances where nr_contrato = '003');
  assert (select count(*) = 2 from servopa_private.operations
          where operation_type = 'apply_offer_reply' and direction = 'inbound'
            and status = 'completed' and attempts = 1 and reservation_token is null);
end;
$$;
rollback;
