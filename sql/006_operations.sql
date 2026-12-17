-- PostgreSQL 16. Incluir na mesma transação da mudança de negócio.
begin;

create schema if not exists servopa_private;
revoke all on schema servopa_private from public;

create table if not exists servopa_private.operations (
  operation_type text check (btrim(operation_type) <> ''),
  operation_key text check (btrim(operation_key) <> ''),
  direction text not null check (direction in ('inbound', 'outbound')),
  payload jsonb not null,
  status text not null default 'pending'
    check (status in ('pending', 'reserved', 'uncertain', 'completed')),
  reservation_token uuid,
  attempts integer not null default 0,
  result jsonb,
  reconciliation jsonb,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (operation_type, operation_key),
  check ((reservation_token is not null) = (status in ('reserved', 'uncertain')))
);

revoke all on servopa_private.operations from public;
alter table servopa_private.operations enable row level security;
create index if not exists operations_pending_idx
  on servopa_private.operations (created_at) where status = 'pending';

-- A primeira entrada vence. Repetições não alteram o conteúdo nem o estado.
create or replace function servopa_private.enqueue_operation(
  p_type text, p_key text, p_direction text, p_payload jsonb
) returns boolean language plpgsql as $$
begin
  insert into servopa_private.operations (operation_type, operation_key, direction, payload)
  values (p_type, p_key, p_direction, p_payload)
  on conflict (operation_type, operation_key) do nothing;
  return found;
end;
$$;

-- Confirmar a transação da reserva antes do efeito externo. NULL não autoriza envio.
-- Sem expiração automática: investigar reservas abandonadas antes de marcá-las incertas.
create or replace function servopa_private.reserve_operation(p_type text, p_key text)
returns uuid language sql as $$
  update servopa_private.operations
  set status = 'reserved', reservation_token = gen_random_uuid(),
      attempts = attempts + 1, updated_at = clock_timestamp()
  where operation_type = p_type and operation_key = p_key and status = 'pending'
  returning reservation_token;
$$;

create or replace function servopa_private.finish_operation(
  p_type text, p_key text, p_token uuid, p_status text, p_result jsonb
) returns boolean language plpgsql as $$
begin
  update servopa_private.operations
  set status = p_status, result = p_result, updated_at = clock_timestamp(),
      reservation_token = case when p_status = 'uncertain' then p_token end
  where operation_type = p_type and operation_key = p_key
    and status = 'reserved' and reservation_token = p_token
    and p_status in ('completed', 'uncertain');
  return found;
end;
$$;

-- Somente após verificar a tentativa na origem. Ausência de resposta não é
-- prova de ausência do efeito. Uma decisão antiga não vale para outro token.
create or replace function servopa_private.reconcile_operation(
  p_type text, p_key text, p_token uuid, p_effect_confirmed boolean, p_evidence jsonb
) returns boolean language plpgsql as $$
begin
  update servopa_private.operations
  set status = case when p_effect_confirmed then 'completed' else 'pending' end,
      reservation_token = null, reconciliation = p_evidence, updated_at = clock_timestamp()
  where operation_type = p_type and operation_key = p_key
    and status = 'uncertain' and reservation_token = p_token
    and p_effect_confirmed is not null and jsonb_typeof(p_evidence) = 'object'
    and p_evidence <> '{}'::jsonb;
  return found;
end;
$$;

revoke execute on function
  servopa_private.enqueue_operation(text, text, text, jsonb),
  servopa_private.reserve_operation(text, text),
  servopa_private.finish_operation(text, text, uuid, text, jsonb),
  servopa_private.reconcile_operation(text, text, uuid, boolean, jsonb)
from public;

commit;
