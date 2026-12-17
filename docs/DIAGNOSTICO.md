# Diagnóstico offline: cenários sintéticos e histórico

Na raiz do projeto, com as dependências locais e Node 24:

```sh
npm run diagnose -- --date 2027-01-01
node --import tsx scripts/diagnose.ts --date 2026-12-31 --contract SIM-007 --workflow payment
node --import tsx scripts/diagnose.ts --help
```

Use uma data civil válida de São Paulo (YYYY-MM-DD). O contrato é um **rótulo
fictício** de 1 a 64 letras ASCII, dígitos, hífens ou sublinhados. O padrão é
`SIM-001`. Zeros iniciais são preservados. Não informe dados reais: a saída
repete o rótulo. Sem `--snapshot`, não há leitura de histórico.

Sem `--workflow`, a opção é `all`. Cada caso é independente: o mesmo contrato
pode representar uma parcela em dia em um caso e outra em atraso no próximo.
A data ancora os exemplos; não é uma previsão dos disparos do dia.

## Selecionar um contrato do histórico local

Use um snapshot **já sanitizado** no formato do histórico, em `exports/`.
Informe apenas o nome do JSON, sem diretório. Exemplo com identificador fictício:

```sh
node --import tsx scripts/diagnose.ts --date 2028-03-06 --snapshot demo.json --contract 001 --workflow overdue
```

A CLI usa somente o comando de leitura `replay` de `scripts/history.ts`. Ele valida
o snapshot e recalcula as decisões na data solicitada. A validação de estrutura
não anonimiza dados. O filtro exige correspondência exata (`001` não é `1`).
Contrato ausente ou omitido gera erro, sem substituição por cenário sintético.
O relatório não copia os registros de entrada nem as decisões de outros contratos.

O histórico contém decisões de `offers` e `overdue`. Em `all`, apenas esses dois
fluxos usam o snapshot; os demais continuam sintéticos. Selecionar outro fluxo
isolado com `--snapshot` gera erro. Não há busca automática de arquivos.

## Leitura do JSON

Em `results`, `synthetic` significa que a CLI chamou a função indicada abaixo.
`snapshot` indica uma decisão do replay. Confira o modo por fluxo: no cabeçalho,
`synthetic: false` indica que há histórico no relatório. `suggestedTests` contém comandos
para rodar separadamente, não resultados; lista vazia indica que não foi
identificado teste específico. Saída zero indica que o diagnóstico terminou,
não que houve entrega, aprovação, registro ou cobertura integral.

| Workflow | O que é exercitado |
| --- | --- |
| payment | Seleção D-5, D-2 e D0, boleto versus cartão, vencimento e chave. Não verifica o extrato. |
| overdue | Ciclos D1, D7, D14, D15 fora da agenda e D28. Em 2027-01-01, D28 usa 2026-12-04 e o sufixo day-28. |
| bids | Chave mensal, envio anterior, revisão, falha e protocolo zerado ou existente. Não simula o portal nem aprova lances. |
| offers | Hierarquia e opções individuais fictícias 30/15 com estado desconhecido, 30 ou 15. Não verifica logs anteriores. |
| contemplation | Hoje, ontem e anteontem; seleção normal e somente hoje. Chave construída com a data do evento. |
| birthday | Nascimento no dia ou fora dele, documento repetido nas duas fontes e identidade da chave. |
| second-copy | Interpretação de buttonReply individual e em grupo. Não baixa PDFs. |
| payment-history | Conversão de parcela em linha de histórico, sem gravar. |
| groups | Leitura de regras e extração da hierarquia, sem sincronizar. |
| daily-sync | Planejamento de encerramentos com contrato ainda presente. |
| daily | Permissão para processar atraso com sincronização bem-sucedida ou não. |
| welcome | Primeira carga, cliente novo com dois contratos e cliente conhecido. Fila em memória e prévia do texto. |
| monthly | Data informada e dias 1, 6, 14, 15, 18 e 19 do mesmo mês. Registra bloqueios e parâmetros das chamadas simuladas para lances, ofertas e grupos. |
| evening | Atualização da produção antes da seleção de hoje; uma falha simulada interrompe a sequência. |
| active | Evidência de consultoria por CPF fictício: término amanhã, hoje, ontem e inválido. Mostra propostas de mudança e proteção contra inativação em massa. |
| fidelidade | Grupo com e sem evidência, grupo ausente e valores já preenchidos. As atualizações propostas ficam em memória. |

**Limite em active:** com e sem `asOfDate`, a comparação usa o início do dia
civil. Um contrato que termina na própria data ainda está vigente.

## Verificações independentes

```sh
node --import tsx --import ./scripts/offline.mjs --test scripts/diagnose.ts
node --import tsx --import ./scripts/offline.mjs --test src/lib/monthly-schedules.test.ts
node --import tsx --import ./scripts/offline.mjs --test src/trigger/scheduled-evening-contemplation.test.ts
node --import tsx --import ./scripts/offline.mjs --test src/lib/reminders/welcome.test.ts
```

O primeiro comando roda os autotestes da CLI, incluindo ativos, Fidelidade,
agendamentos e replay em memória. Os demais são testes existentes.
Não carregue arquivos de ambiente. A CLI importa `scripts/offline.mjs` para
bloquear fetch, sockets e o cliente nativo. Isola o SDK, o banco dos seletores,
de ativos e da sincronização, além do relógio das agendas. Cada dia simulado
é tratado como o dia corrente. Os agendadores e a verificação de ativos usam
`dryRun: true`; não há registro nem disparo de tarefas. A função de Fidelidade
recebe tabelas fictícias e seu POST é substituído por uma coleta em memória.

## Imports para migração (fase 4)

Caminhos relativos a `src/`, sem extensão. Mantenha a ordem de carregamento:
nenhum import estático adicional deve carregar customers antes da interceptação.

| Módulo | Símbolos usados |
| --- | --- |
| trigger/birthday-reminder | getBirthdayReminderIdentity |
| lib/reminders/overdue-policy | resolveReminderStage, getOverdueLogIdentity |
| trigger/daily-orchestrator | canRunOverdue |
| trigger/monthly-schedules | runScheduledBids, runScheduledGroups, runScheduledOffers |
| trigger/scheduled-evening-contemplation | runEveningContemplation |
| trigger/verify-active-customers | callback run capturado pelo substituto do SDK via daily-orchestrator |
| lib/supabase/customers | getTodayIsoDateInSaoPaulo (relógio das agendas) |
| lib/supabase/customers | fetchActiveBirthdayCustomersToday, fetchActiveRecentContemplationCustomers, fetchUpcomingPaymentReminderCustomers, getPaymentDueDateInSaoPaulo |
| lib/supabase/reminder-logs | BIRTHDAY_REMINDER_TYPE, CONTEMPLATION_REMINDER_TYPE, PAYMENT_DUE_D5_REMINDER_TYPE, PAYMENT_DUE_D2_REMINDER_TYPE, PAYMENT_DUE_DAY_REMINDER_TYPE |
| lib/idempotency | buildDateScopedReminderIdempotencyKey (dateKey), buildOfferReminderIdempotencyKey |
| lib/reminders/offer-policy | getNextOfferStep, offerPrecheck, parseGroupOfferHierarchy |
| lib/servopa/group-rules | parseGroupAssemblyRules |
| lib/supabase/bid-logs | buildBidSubmissionIdempotencyKey, classifyMonthlyBidLogs, prepareBidRegistration |
| lib/supabase/payment-history | toPaymentHistoryRows |
| lib/reminders/payment-second-copy | parseSecondCopyRequest, SECOND_COPY_BUTTON_ID |
| lib/supabase/daily-sync | planOverdueClosures, syncBdProducaoFidelidadeFields |
| lib/history | capture, readSnapshot, replay (autoteste); leitura da CLI via historyCli de scripts/history.ts |
| lib/whatsapp/templates | buildWelcomeMessage |

Infraestrutura: `./offline.mjs`, `node:module` (registerHooks), `node:util`
(parseArgs), módulo de tabelas em memória e, nos autotestes, `node:test`
e `node:assert/strict`.
