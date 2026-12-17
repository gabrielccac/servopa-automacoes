-- PostgreSQL 16, após 006–008, mesmo proprietário. Requer UNIQUE (nr_contrato)
-- em lances. Os demais campos de lances devem aceitar ausência no INSERT.
-- n8n autentica a origem antes da RPC e usa o remetente e a referência do
-- evento, não os dados de identificação ou percentuais do botão.
begin;

create or replace function public.apply_offer_reply(
  p_reference text, p_action text, p_phone text, p_contracts text[]
) returns jsonb language plpgsql security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_phone text := regexp_replace(p_phone, '[^0-9]', '', 'g');
  v_contracts text[];
  v_key text;
  v_token uuid;
  v_type text;
  v_pct numeric;
  v_doc text;
  v_holder text;
  v_count integer := 0;
  v_status text;
  v_details jsonb := '[]';
  r record;
begin
  if p_reference is null or p_reference !~ '[^[:space:]]'
     or p_action is null or p_action not in ('accept_offer_group', 'offer_questions')
     or v_phone is null or length(v_phone) not between 10 and 15
     or p_phone !~ '^[+0-9().[:space:]-]+$'
     or coalesce(cardinality(p_contracts),0) = 0 or array_ndims(p_contracts) <> 1
     or exists (select from unnest(p_contracts) c where c is null or c !~ '[^[:space:]]') then
    raise exception 'Resposta inválida' using errcode = '22023';
  end if;
  select array_agg(distinct btrim(c) collate "C" order by btrim(c) collate "C")
  into v_contracts from unnest(p_contracts) c;
  if cardinality(v_contracts) <> cardinality(p_contracts) then
    raise exception 'Contrato repetido' using errcode = '22023';
  end if;

  -- Não filtrar por telefone, tipo ou contrato antes de conferir o grupo todo.
  for r in
    select nr_contrato, reminder_type, cd_whatsapp, sent_at
    from public.reminder_logs
    where external_message_id = p_reference and status = 'sent'
    order by nr_contrato collate "C" for share
  loop
    v_count := v_count + 1;
    if r.nr_contrato is null or r.nr_contrato is distinct from v_contracts[v_count]
       or regexp_replace(r.cd_whatsapp, '[^0-9]', '', 'g') is distinct from v_phone
       or r.sent_at is null or r.reminder_type is null
       or r.reminder_type collate "C" !~ '^offer_fidelidade_(0|[1-9][0-9]{0,2})([.][0-9]+)?$'
       or (v_type is not null and v_type <> r.reminder_type) then
      raise exception 'Envio incompatível' using errcode = '22023';
    end if;
    v_type := r.reminder_type;
  end loop;
  if v_count <> cardinality(v_contracts) then
    raise exception 'Grupo não corresponde ao envio' using errcode = '22023';
  end if;
  v_pct := substr(v_type, length('offer_fidelidade_') + 1)::numeric;
  if v_pct <= 0 or v_pct > 100 then
    raise exception 'Percentual inválido' using errcode = '22023';
  end if;

  v_count := 0;
  for r in
    select nr_contrato, nm_cpfcnpj_consorciado, cd_whatsapp, nm_consorciado, nr_grupo, nr_cota
    from public.bd_producao
    where nr_contrato = any(v_contracts) and dt_cancelamento is null
    order by nr_contrato collate "C" for share
  loop
    v_count := v_count + 1;
    v_doc := regexp_replace(r.nm_cpfcnpj_consorciado, '[.[:space:]/-]', '', 'g');
    if r.nr_contrato is distinct from v_contracts[v_count]
       or regexp_replace(r.cd_whatsapp, '[^0-9]', '', 'g') is distinct from v_phone
       or v_doc is null or v_doc collate "C" !~ '^([0-9]{11}|[0-9]{14})$'
       or v_doc ~ '^([0-9])\1+$' or (v_holder is not null and v_doc <> v_holder) then
      raise exception 'Cadastro incompatível' using errcode = '22023';
    end if;
    v_holder := v_doc;
    v_details := v_details || jsonb_build_object(
      'nr_contrato', r.nr_contrato, 'nr_grupo', r.nr_grupo,
      'nr_cota', r.nr_cota, 'nm_consorciado', r.nm_consorciado
    );
  end loop;
  if v_count <> cardinality(v_contracts) then
    raise exception 'Cadastro ativo ausente' using errcode = '22023';
  end if;

  -- Namespace inbound distinto do efeito outbound offer_reply da 008.
  v_key := encode(sha256(convert_to(jsonb_build_array(p_reference,p_action)::text,'UTF8')), 'hex');
  if not servopa_private.enqueue_operation('apply_offer_reply', v_key, 'inbound', '{}') then
    return jsonb_build_object('status', 'duplicate');
  end if;
  v_token := servopa_private.reserve_operation('apply_offer_reply', v_key);
  if v_token is null then
    raise exception 'Falha na reserva da resposta';
  end if;

  -- Empate ou falta de data em outro envio não permite estabelecer o mais recente.
  if exists (
    select from public.reminder_logs original
    join public.reminder_logs other on other.nr_contrato = original.nr_contrato
    where original.external_message_id = p_reference and original.status = 'sent'
      and other.status = 'sent' and other.reminder_type ~ '^offer_fidelidade_'
      and other.external_message_id is distinct from p_reference
      and (other.sent_at is null or other.sent_at >= original.sent_at)
  ) then
    raise exception 'Oferta superada ou ambígua' using errcode = '22023';
  end if;

  v_status := 'questions';
  if p_action = 'accept_offer_group' then
    -- A condição é avaliada sobre a linha bloqueada pelo UPSERT, inclusive
    -- se outra transação acabou de inserir o lance. Fidelidade evolui 30 → 15.
    insert into public.lances as l (nr_contrato, tp_lance, pct_lance, diluicao_em_parcelas)
    select c, 'FIDELIDADE', v_pct, true from unnest(v_contracts) c order by c collate "C"
    on conflict (nr_contrato) do update
    set tp_lance = excluded.tp_lance, pct_lance = excluded.pct_lance
    where upper(btrim(l.tp_lance)) = 'FIXO'
       or (upper(btrim(l.tp_lance)) = 'FIDELIDADE'
           and l.pct_lance > excluded.pct_lance and l.pct_lance <= 100)
       or (nullif(btrim(l.tp_lance), '') is null and l.pct_lance is null);
    get diagnostics v_count = row_count;
    if v_count <> cardinality(v_contracts) then
      raise exception 'Lance atual incompatível com a oferta' using errcode = '22023';
    end if;
    v_status := 'applied';
  end if;

  if not servopa_private.finish_operation(
    'apply_offer_reply', v_key, v_token, 'completed', jsonb_build_object('status', v_status)
  ) then
    raise exception 'Falha ao concluir resposta';
  end if;
  return jsonb_build_object('status', v_status, 'phone', v_phone, 'tp_lance', 'FIDELIDADE',
                            'pct_lance', v_pct, 'contratos', v_details);
end;
$$;

revoke all on function public.apply_offer_reply(text,text,text,text[]) from public;
do $$
declare
  grantee_name name;
begin
  for grantee_name in
    select distinct r.rolname from pg_proc p
    cross join lateral aclexplode(p.proacl) a
    join pg_roles r on r.oid = a.grantee
    where p.oid = 'public.apply_offer_reply(text,text,text,text[])'::regprocedure
      and a.grantee <> p.proowner
  loop
    execute format('revoke all on function public.apply_offer_reply(text,text,text,text[]) from %I',
                   grantee_name);
  end loop;
end;
$$;
grant execute on function public.apply_offer_reply(text,text,text,text[]) to service_role;
commit;
