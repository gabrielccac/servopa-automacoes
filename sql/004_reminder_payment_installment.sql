alter table public.reminder_logs
  add column if not exists payment_installment jsonb;

create index if not exists reminder_logs_payment_message_idx
  on public.reminder_logs (external_message_id)
  where payment_installment is not null;
