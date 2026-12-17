-- Validação antes do deploy. Não dispara tarefas nem mantém linhas de teste.
begin;
do $$
declare
  test_key text := 'welcome:check:' || gen_random_uuid()::text;
  contract_id text;
begin
  select nr_contrato into strict contract_id from public.bd_producao
    where dt_cancelamento is null limit 1;
  insert into public.reminder_logs
    (nr_contrato, reminder_type, reference_date, status, idempotency_key)
    values (contract_id, 'welcome', date '2000-01-01', 'pending', test_key)
    on conflict (idempotency_key) do nothing;
  if not found then raise exception 'Falha na reserva da mensagem'; end if;
  update public.reminder_logs set status = 'sending' where idempotency_key = test_key;
end $$;
rollback;
