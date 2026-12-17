-- Banco de teste PostgreSQL 16, após 006, 007 e 008 (pode reaplicar 008).
-- Executar como proprietário com permissão de SET ROLE service_role.
begin;
set local plpgsql.check_asserts = on;
set local search_path = pg_catalog, pg_temp;

do $$
declare
  fn regprocedure;
begin
  foreach fn in array array[
    'public.reserve_effect(text,text[])'::regprocedure,
    'public.finish_effect(text,text[],uuid,text)'::regprocedure
  ] loop
    assert has_function_privilege('service_role', fn, 'EXECUTE');
    assert (select prosecdef and 'search_path=pg_catalog, pg_temp' = any(proconfig)
            from pg_proc where oid = fn);
    assert not exists (
      select from pg_proc p
      cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      where p.oid = fn and a.grantee <> p.proowner
        and (a.grantee <> 'service_role'::regrole or a.is_grantable)
    );
  end loop;
  assert servopa_private.enqueue_operation('offer', repeat('1', 64), 'outbound', '{}');
end;
$$;

set local role service_role;
do $$
declare
  a text := repeat('a', 64);
  b text := repeat('b', 64);
  c text := repeat('c', 64);
  t uuid;
  other uuid;
  kind text;
  keys text[];
  ext text;
  i integer := 0;
begin
  for kind, keys in
    values (null::text, array[a]), ('unknown', array[a]), ('offer', null::text[]),
           ('offer', '{}'::text[]), ('offer', array[[a,b]]), ('offer', array[a,null]),
           ('offer', array[repeat('g',64)]), ('offer', array[repeat('a',63)]),
           ('offer', array[repeat('a',65)])
  loop
    begin
      perform public.reserve_effect(kind, keys);
      raise exception 'Reserva aceitou entrada inválida';
    exception when invalid_parameter_value then null;
    end;
    begin
      perform public.finish_effect(kind, keys, gen_random_uuid(), 'id');
      raise exception 'Conclusão aceitou entrada inválida';
    exception when invalid_parameter_value then null;
    end;
  end loop;

  t := public.reserve_effect('offer', array[b,upper(a),a]);
  assert t is not null;
  assert public.reserve_effect('offer', array[a,b]) is null;
  -- Conflito na última chave ordenada, após uma nova e uma pending existente.
  assert public.reserve_effect('offer', array[b,repeat('1',64),repeat('0',64)]) is null;
  other := public.reserve_effect('offer', array[c]);
  assert other <> t;
  assert not public.finish_effect('offer', array[a], t, 'id');
  assert not public.finish_effect('offer', array[a,c], t, 'id');
  assert not public.finish_effect('offer', array[a,b,c], t, null);
  assert not public.finish_effect('offer', array[a,b], null, 'id');
  assert not public.finish_effect('offer', array[a,b], other, 'id');
  assert not public.finish_effect('bid', array[a,b], t, 'id');
  assert public.finish_effect('offer', array[a,upper(b)], t, 'id');
  assert not public.finish_effect('offer', array[b,a], t, null);
  assert public.reserve_effect('offer', array[a]) is null;
  assert public.finish_effect('offer', array[c], other, 'id');

  foreach kind in array array['payment','second_copy','bid','bid_receipt','welcome','offer_reply'] loop
    t := public.reserve_effect(kind, array[a]);
    assert t is not null and public.finish_effect(kind, array[a], t, 'id');
    assert public.reserve_effect(kind, array[a]) is null;
  end loop;
  foreach ext in array array[null, '', E' \t\n'] loop
    i := i + 1;
    keys := array[repeat(i::text,64),repeat((i+3)::text,64)];
    t := public.reserve_effect('payment', keys);
    assert public.finish_effect('payment', keys, t, ext);
    assert not public.finish_effect('payment', keys, t, 'late');
    assert public.reserve_effect('payment', array[keys[1]]) is null;
  end loop;
end;
$$;
reset role;

do $$
declare
  k text := repeat('1',64);
  old_token uuid;
  new_token uuid;
begin
  assert not exists (select from servopa_private.operations
                     where operation_type = 'offer' and operation_key = repeat('0',64));
  assert (select status = 'pending' and attempts = 0 and reservation_token is null
          from servopa_private.operations where operation_type = 'offer' and operation_key = k);
  assert (select count(*) = 3 from servopa_private.operations
          where operation_type = 'offer' and operation_key in (repeat('a',64),repeat('b',64),repeat('c',64))
            and status = 'completed' and attempts = 1 and reservation_token is null
            and payload = '{}'::jsonb and result = '{}'::jsonb);
  assert (select count(*) = 6 and count(distinct reservation_token) = 3
          from servopa_private.operations
          where operation_type = 'payment' and status = 'uncertain'
            and operation_key in (select repeat(n::text,64) from generate_series(1,6) n));

  select reservation_token into strict old_token from servopa_private.operations
  where operation_type = 'payment' and operation_key = k;
  assert servopa_private.reconcile_operation('payment', k, old_token, false, '{"found":false}');
  new_token := public.reserve_effect('payment', array[k]);
  assert new_token <> old_token;
  assert not public.finish_effect('payment', array[k], old_token, 'old');
  assert public.finish_effect('payment', array[k], new_token, 'new');
end;
$$;

rollback;
