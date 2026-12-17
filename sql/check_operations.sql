-- Após 006_operations.sql, como proprietário, em banco de teste PostgreSQL 16.
begin;
set local plpgsql.check_asserts = on;
set local search_path = pg_catalog, servopa_private;

do $$
declare
  k text := 'check:' || gen_random_uuid()::text;
  first_token uuid;
  next_token uuid;
  op servopa_private.operations%rowtype;
begin
  assert enqueue_operation('reply', k, 'inbound', '{"choice":1}');
  assert not enqueue_operation('reply', k, 'inbound', '{"choice":2}');
  assert enqueue_operation('send', k, 'outbound', '{}');
  assert not enqueue_operation('send', k, 'outbound', '{}');
  assert (select count(*) from operations where operation_key = k) = 2;

  first_token := reserve_operation('reply', k);
  assert first_token is not null;
  assert reserve_operation('reply', k) is null;
  assert not finish_operation('reply', k, gen_random_uuid(), 'completed', '{}');
  assert finish_operation('reply', k, first_token, 'completed', '{"ok":true}');
  assert not finish_operation('reply', k, first_token, 'uncertain', '{}');
  assert not enqueue_operation('reply', k, 'inbound', '{}');
  assert reserve_operation('reply', k) is null;
  select * into strict op from operations where operation_type = 'reply' and operation_key = k;
  assert op.direction = 'inbound' and op.payload = '{"choice":1}'::jsonb;
  assert op.status = 'completed' and op.result = '{"ok":true}'::jsonb;
  assert op.attempts = 1 and op.reservation_token is null;

  first_token := reserve_operation('send', k);
  assert first_token is not null;
  assert not reconcile_operation('send', k, first_token, false, '{"found":false}');
  assert not finish_operation('send', k, first_token, 'pending', '{}');
  assert finish_operation('send', k, first_token, 'uncertain', '{"timeout":true}');
  assert not enqueue_operation('send', k, 'outbound', '{}');
  assert not finish_operation('send', k, first_token, 'completed', '{}');
  assert not reconcile_operation('send', k, first_token, null, '{}');
  assert not reconcile_operation('send', k, first_token, false, null);
  assert not reconcile_operation('send', k, first_token, false, '{}');
  assert not reconcile_operation('send', k, first_token, false, '[]');
  assert reserve_operation('send', k) is null;

  assert reconcile_operation('send', k, first_token, false, '{"found":false}');
  assert not reconcile_operation('send', k, first_token, false, '{"found":false}');
  next_token := reserve_operation('send', k);
  assert next_token <> first_token;
  assert not finish_operation('send', k, first_token, 'completed', '{}');
  assert finish_operation('send', k, next_token, 'uncertain', '{"timeout":true}');
  assert not reconcile_operation('send', k, first_token, false, '{"found":false}');
  assert reconcile_operation('send', k, next_token, true, '{"receipt":42}');
  assert not reconcile_operation('send', k, next_token, false, '{"found":false}');
  assert reserve_operation('send', k) is null;
  select * into strict op from operations where operation_type = 'send' and operation_key = k;
  assert op.status = 'completed' and op.direction = 'outbound' and op.attempts = 2;
  assert op.reservation_token is null and op.reconciliation = '{"receipt":42}'::jsonb;
end;
$$;

rollback;
