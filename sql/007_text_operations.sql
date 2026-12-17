-- PostgreSQL 16, após 006_operations.sql, com o mesmo proprietário.
-- service_role deve existir antes da migração.
begin;

-- Somente um UUID novo autoriza o envio, após o commit da reserva.
create or replace function public.reserve_text_reminder(p_key text)
returns text language plpgsql security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_status text;
  v_token uuid;
begin
  if p_key is null or p_key collate "C" !~ '^[0-9a-fA-F]{64}$' then
    raise exception 'Chave SHA-256 inválida' using errcode = '22023';
  end if;
  p_key := lower(p_key);
  perform servopa_private.enqueue_operation('text_reminder', p_key, 'outbound', '{}');

  -- Serializa também a leitura de estado com a reconciliação de uma tentativa.
  select status into strict v_status
  from servopa_private.operations
  where operation_type = 'text_reminder' and operation_key = p_key
    and direction = 'outbound'
  for update;

  if v_status <> 'pending' then
    return v_status;
  end if;
  v_token := servopa_private.reserve_operation('text_reminder', p_key);
  if v_token is null then
    raise exception 'Reserva não obtida';
  end if;
  return v_token::text;
end;
$$;

create or replace function public.finish_text_reminder(
  p_key text, p_token uuid, p_external_id text
) returns boolean language plpgsql security definer
set search_path = pg_catalog, pg_temp
as $$
begin
  if p_key is null or p_key collate "C" !~ '^[0-9a-fA-F]{64}$' then
    raise exception 'Chave SHA-256 inválida' using errcode = '22023';
  end if;
  -- O ID pode conter dados do destinatário. Não persistir seu conteúdo.
  return servopa_private.finish_operation(
    'text_reminder', lower(p_key), p_token,
    case when p_external_id ~ '[^[:space:]]' then 'completed' else 'uncertain' end,
    '{}'
  );
end;
$$;

-- CREATE OR REPLACE preserva ACLs; remover também grants diretos de defaults
-- do ambiente (por exemplo, anon e authenticated), mesmo na reaplicação.
revoke all on function public.reserve_text_reminder(text),
  public.finish_text_reminder(text, uuid, text) from public;
do $$
declare
  grantee_name name;
begin
  for grantee_name in
    select distinct r.rolname
    from pg_catalog.pg_proc p
    cross join lateral pg_catalog.aclexplode(p.proacl) a
    join pg_catalog.pg_roles r on r.oid = a.grantee
    where p.oid in ('public.reserve_text_reminder(text)'::regprocedure,
                    'public.finish_text_reminder(text,uuid,text)'::regprocedure)
      and a.grantee <> p.proowner
  loop
    execute format('revoke all on function public.reserve_text_reminder(text),
      public.finish_text_reminder(text, uuid, text) from %I', grantee_name);
  end loop;
end;
$$;
grant execute on function public.reserve_text_reminder(text),
  public.finish_text_reminder(text, uuid, text) to service_role;

commit;
