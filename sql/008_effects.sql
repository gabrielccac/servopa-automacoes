-- PostgreSQL 16, após 006 e 007, com o mesmo proprietário.
begin;

create index if not exists operations_reservation_token_idx
  on servopa_private.operations (reservation_token) where reservation_token is not null;

create or replace function servopa_private.effect_keys(p_kind text, p_keys text[])
returns text[] language plpgsql immutable
set search_path = pg_catalog, pg_temp
as $$
begin
  if p_kind is null or p_kind collate "C" not in
      ('offer', 'payment', 'second_copy', 'bid', 'bid_receipt', 'welcome', 'offer_reply')
    or coalesce(cardinality(p_keys), 0) = 0 or array_ndims(p_keys) <> 1
    or exists (select from unnest(p_keys) k
               where k is null or k collate "C" !~ '^[0-9a-fA-F]{64}$') then
    raise exception 'Tipo ou chaves SHA-256 inválidos' using errcode = '22023';
  end if;
  return array(select distinct lower(k collate "C") from unnest(p_keys) k order by 1);
end;
$$;
revoke all on function servopa_private.effect_keys(text, text[]) from public;

-- Só um token novo, após commit, autoriza o efeito externo.
create or replace function public.reserve_effect(p_kind text, p_keys text[])
returns uuid language plpgsql security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  k text;
  v_token uuid := gen_random_uuid();
begin
  foreach k in array servopa_private.effect_keys(p_kind, p_keys) loop
    perform servopa_private.enqueue_operation(p_kind, k, 'outbound', '{}');
    -- Como reserve_operation da 006, mas com um token compartilhado pelo grupo.
    update servopa_private.operations
    set status = 'reserved', reservation_token = v_token,
        attempts = attempts + 1, updated_at = clock_timestamp()
    where operation_type = p_kind and operation_key = k
      and direction = 'outbound' and status = 'pending';
    if not found then
      raise sqlstate 'P8001' using message = 'Chave indisponível';
    end if;
  end loop;
  return v_token;
exception when sqlstate 'P8001' then
  -- Desfaz inclusive enqueues e incrementos anteriores ao conflito.
  return null;
end;
$$;

create or replace function public.finish_effect(
  p_kind text, p_keys text[], p_token uuid, p_external_id text
) returns boolean language plpgsql security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_keys text[] := servopa_private.effect_keys(p_kind, p_keys);
  v_status text := case when p_external_id ~ '[^[:space:]]' then 'completed' else 'uncertain' end;
  k text;
begin
  -- Bloquear e comparar o conjunto inteiro antes de alterar a primeira linha.
  if v_keys <> array(
    select operation_key from servopa_private.operations
    where operation_type = p_kind and reservation_token = p_token
      and direction = 'outbound' and status = 'reserved'
    order by operation_key collate "C" for update
  ) then
    return false;
  end if;
  foreach k in array v_keys loop
    -- Não persistir o ID externo, que pode identificar o destinatário.
    if not servopa_private.finish_operation(p_kind, k, p_token, v_status, '{}') then
      raise exception 'Falha ao finalizar grupo reservado';
    end if;
  end loop;
  return true;
end;
$$;

-- Remover também grants diretos de defaults ou de uma aplicação anterior.
revoke all on function public.reserve_effect(text, text[]),
  public.finish_effect(text, text[], uuid, text) from public;
do $$
declare
  grantee_name name;
begin
  for grantee_name in
    select distinct r.rolname
    from pg_proc p
    cross join lateral aclexplode(p.proacl) a
    join pg_roles r on r.oid = a.grantee
    where p.oid in ('public.reserve_effect(text,text[])'::regprocedure,
                    'public.finish_effect(text,text[],uuid,text)'::regprocedure)
      and a.grantee <> p.proowner
  loop
    execute format('revoke all on function public.reserve_effect(text, text[]),
      public.finish_effect(text, text[], uuid, text) from %I', grantee_name);
  end loop;
end;
$$;
grant execute on function public.reserve_effect(text, text[]),
  public.finish_effect(text, text[], uuid, text) to service_role;

commit;
