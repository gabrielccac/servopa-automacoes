# Resposta à oferta no n8n (não ativada)

1. Em homologação, valide 006–009, UNIQUE em lances.nr_contrato, campos
   opcionais de lances e tipos de reminder_logs, bd_producao e lances contra
   sql/check_offer_reply.sql. Esse arquivo de teste é só para banco descartável.
   Confirme que o ID enviado coincide com referenceMessageId e que os telefones
   incluem o mesmo DDI e nono dígito. Divergências exigem revisão manual.
2. Autentique o webhook na entrada com credencial de cabeçalho do provedor.
   Configure a variável SERVOPA_INSTANCE_ID. No ramo reservado às ofertas,
   cole scripts/n8n-offer-reply.js em Code (Run Once for All Items).
   Desative Always Output Data. Não conecte ao antigo upsert direto.
3. HTTP POST /rest/v1/rpc/apply_offer_reply, credencial protegida do servidor
   (service_role), corpo JSON em expressão {{ $json }}. Sem credencial no código.
   Não registre payloads ou cabeçalhos. Teste apenas com banco e instância de teste.
4. Switch por status: applied → uma confirmação por grupo; questions → suporte;
   duplicate → encerrar. Usar phone, contratos, tp_lance e pct_lance da RPC.
   Em erro, não confirmar; investigar o envio original e o cadastro. A pergunta
   não impede um aceite posterior. A RPC não envia mensagens nem registra
   lance no portal. A confirmação externa não é transacional: se falhar após
   o commit, reconciliar manualmente antes de reenviar.
5. Para interromper, pause o ramo, preserve o histórico e reconcilie pendências.
   Não retome o upsert paralelo. O código não altera o n8n instalado.
