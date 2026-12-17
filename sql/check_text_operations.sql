-- PostgreSQL 16, banco de teste, proprietário com permissão de SET ROLE.
-- Preparação em banco limpo: antes da 007, se a role ainda não existir:
-- CREATE ROLE service_role NOLOGIN;
-- Aplicar 006_operations.sql e 007_text_operations.sql (007 pode ser repetida).
begin;
set local plpgsql.check_asserts = on;
set local search_path = pg_catalog, pg_temp;

do $$
declare
  fn regprocedure;
begin
  foreach fn in array array[
    'public.reserve_text_reminder(text)'::regprocedure,
    'public.finish_text_reminder(text,uuid,text)'::regprocedure
  ] loop
    assert has_function_privilege('service_role', fn, 'EXECUTE');
    assert (select prosecdef and 'search_path=pg_catalog, pg_temp' = any(proconfig)
            from pg_proc where oid = fn);
    -- Inclui PUBLIC (OID 0) e quaisquer grants diretos extras.
    assert not exists (
      select from pg_proc p
      cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      where p.oid = fn and a.grantee <> p.proowner
        and (a.grantee <> 'service_role'::regrole or a.is_grantable)
    );
  end loop;
end;
$$;

set local role service_role;
do $$
declare
  k text := repeat('ab', 32);
  bad text;
  ext text;
  t uuid;
  i integer := 0;
begin
  foreach bad in array array[null, '', repeat('a', 63), repeat('a', 65), repeat('g', 64)] loop
    begin
      perform public.reserve_text_reminder(bad);
      raise exception 'Reserva aceitou chave inválida';
    exception when invalid_parameter_value then null;
    end;
    begin
      perform public.finish_text_reminder(bad, gen_random_uuid(), 'id');
      raise exception 'Conclusão aceitou chave inválida';
    exception when invalid_parameter_value then null;
    end;
  end loop;

  t := public.reserve_text_reminder(upper(k))::uuid;
  assert t is not null;
  assert public.reserve_text_reminder(k) = 'reserved';
  assert not public.finish_text_reminder(k, null, 'id');
  assert not public.finish_text_reminder(k, gen_random_uuid(), null);
  assert not public.finish_text_reminder(repeat('0', 64), t, 'id');
  assert public.reserve_text_reminder(k) = 'reserved';
  assert public.finish_text_reminder(upper(k), t, 'id');
  assert not public.finish_text_reminder(k, t, null);
  assert public.reserve_text_reminder(k) = 'completed';

  foreach ext in array array[null, '', E' \t\n'] loop
    i := i + 1;
    k := repeat(i::text, 64);
    t := public.reserve_text_reminder(k)::uuid;
    assert public.finish_text_reminder(k, t, ext);
    assert public.reserve_text_reminder(k) = 'uncertain';
    assert not public.finish_text_reminder(k, t, 'late');
  end loop;
end;
$$;
reset role;

do $$
declare
  op servopa_private.operations%rowtype;
  k text := repeat('1', 64);
  next_token uuid;
begin
  select * into strict op from servopa_private.operations
  where operation_type = 'text_reminder' and operation_key = repeat('ab', 32);
  assert op.direction = 'outbound' and op.attempts = 1;
  assert op.payload = '{}'::jsonb and op.result = '{}'::jsonb;
  assert op.status = 'completed' and op.reservation_token is null;

  select * into strict op from servopa_private.operations
  where operation_type = 'text_reminder' and operation_key = k;
  assert op.status = 'uncertain' and op.reservation_token is not null;
  assert servopa_private.reconcile_operation(
    'text_reminder', k, op.reservation_token, false, '{"found":false}'
  );
  next_token := public.reserve_text_reminder(k)::uuid;
  assert next_token <> op.reservation_token;
  assert not public.finish_text_reminder(k, op.reservation_token, 'old');
  assert public.finish_text_reminder(k, next_token, 'new');
end;
$$;

rollback;
