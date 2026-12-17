# Revisão por fases

Reutilizar `codex/revisao-fluxos` com um PR por etapa verificável. Manter só um
PR aberto nessa branch. Após revisão, testes e CI aprovados, integrar por merge
commit e avançar a branch até a main com fast-forward antes da próxima etapa.
Se houver divergência ou revisão pendente, parar e conferir. Merge não autoriza
deploy, migração, envio ou registro de lance. Não publicar dados de clientes,
exportações, links de boleto, credenciais ou payloads reais como evidência.

## Verificação do PR

Com Node 22.23.5 ou 24 atualizado e dependências instaladas, rode
`npm run verify:offline` na raiz, sem carregar .env. Na CI, a instalação
usa a rede; a verificação não requer credenciais. O comando executa:

1. TypeScript estrito, testes recursivos de src e testes de configuração.
2. Duas entradas fictícias com vencimento 8. FIXO 30% encontra a opção exata;
   FIDELIDADE 15% não aceita FIXO 15%. Não comprova disponibilidade no portal,
   simulação, aprovação gerencial nem registro.
3. Seleção de atraso D1/D7, D14, D28 e D42 e exemplos fora da janela.
   Não exercita persistência nem valida a coluna de data do log.

Os processos de teste e das prévias bloqueiam fetch, conexões TCP do Node e
a abertura de sessões via import ESM de wreq-js. Não são uma sandbox de sistema:
não usar novos transportes, processos externos ou scripts de envio nos testes.
Os contadores de efeitos das fixtures são constantes, não telemetria.
Executar uma tarefa em dev ou mudar asOfDate não equivale a reproduzir um snapshot.

## Critérios de passagem

Para a fase 2A, com Docker local e a imagem postgres:16-alpine instalada, rode
`npm run verify:operations`. O teste inicia um banco descartável sem portas,
aplica 005 a 009 duas vezes, valida pagamentos, respostas, transições, rollback e disputa entre três sessões.
Não aponta para o Supabase. As migrações 004 e 005 são independentes desta fila.

A fila privada ainda não tem consumidor em produção. Inserir a intenção junto
com a mudança de negócio em uma transação, sem tokens de acesso ou URLs no payload.
Só o dono da reserva confirmada pode tentar o efeito. Sem resposta, marcar
como incerto. Se o processo morrer, investigar a reserva antes de qualquer
liberação. Reconciliar apenas com evidência do provedor. Nunca apagar histórico
ou liberar uma reserva apenas pela idade. Antes de ativar, validar o acesso
restrito do consumidor, a retenção de dados e a compatibilidade com os logs atuais.

- [ ] PR limitado à fase, revisão independente e CI verde sobre a árvore do PR.
- [ ] Registrar cenários, data, resultado esperado e observado, inclusive exclusões.
- [ ] Para regras alteradas, cobrir repetição, erro parcial e tentativas de efeito
      com dependências simuladas. Não executar fluxos reais para validar o PR.
- [ ] Descrever compatibilidade, pré-requisitos de banco e reversão. Registrar
      lacunas explicitamente e aguardar aprovação.

## Fase 2B: mensagens de texto

Aniversário e contemplação consultam primeiro os logs legados. Com
`SERVOPA_TEXT_OPERATIONS=true`, cada envio válido exige uma reserva da chave
original em SHA-256. Dry runs não reservam e não consultam a fila: a seleção
é uma previsão baseada nos logs, não uma garantia de envio.

Antes de ativar: aplicar 006 e 007 com o mesmo proprietário, verificar permissões
e aguardar o término das execuções antigas. Não misturar consumidores com e
sem reserva. Sem a flag, o caminho anterior permanece disponível. Com a flag
ativa, uma falha na reserva bloqueia o envio; não há fallback automático.

O aceite com ID conclui a operação antes de gravar reminder_logs. Não confirma
entrega. Se o log falhar, conferir o provedor e reparar o log, sem reenviar.
Timeout ou resposta sem ID deixam a operação incerta. Falha ao persistir a
conclusão pode deixá-la reservada. Para reversão, interromper consumidores,
reconciliar as tentativas e conferir logs antes de desligar a flag.

## Fase 2C: efeitos agrupados

Antes do deploy, validar o esquema de reminder_logs com 004 e check_welcome
e as funções 006 a 008 em ambiente separado. A configuração SERVOPA_EFFECTS
controla a reserva adicional para ofertas, pagamentos, cobrança, segunda via,
boas-vindas, registro de lance e comprovante. Não controla o calendário, as
mensagens administrativas nem a seleção dos fluxos. Não publicar sem revisar
a ativação de boas-vindas, a rotina das 20h e os boletos D-5, D-2 e D0.

O grupo exige reserva integral. Se qualquer contrato estiver bloqueado, nenhum
deles recebe a mensagem nessa tentativa. Investigar o conjunto antes de tentar
outro agrupamento. Para conciliar, comparar o SHA-256 da chave do log com
operation_key e verificar o protocolo ou ID real no provedor. Uma reserva
incerta não significa rejeição. Não fazer nova tentativa sem essa verificação.

## Fases 3 e 4: histórico e organização

Consulte [Histórico](HISTORICO.md) para capturar e reproduzir decisões.
O comando `npm run history -- replay exemplo-v1.json` usa o arquivo em exports/.
Para respostas de oferta, siga [Resposta à oferta](RESPOSTA-OFERTA.md).

Em oferta, pagamentos, cobrança e envio de lances, procure primeiro:

- `src/trigger`: ID da tarefa, concorrência, duração e tentativas.
- `src/workflows`: ordem das consultas, validações e efeitos de cada execução.
- `src/lib/reminders`: regras de seleção reutilizadas nas prévias.
- `src/lib/servopa/customer-context.ts`: conversão de grupo, cota e contrato.
  A cobrança usa outro formato, com o grupo embutido na cota.

Ao mudar um seletor, confira o diff do snapshot e os cenários de fronteira.
As tarefas menores ainda podem conter a execução diretamente em src/trigger.
As rotinas de HTTP preservam tentativas limitadas para 403 explícito.
Um timeout de registro não é uma recusa: não repetir sem conferir o protocolo.

## Fase 5: conferir uma data sem disparar tarefas

`npm run diagnose -- --date 2026-12-17` exercita 16 grupos de cenários
independentes com dados fictícios. Para filtrar: `--workflow welcome`.
O resultado esperado de boas-vindas é 0 na primeira carga, 1 para um novo
titular com duas cotas e 0 quando ele já existia. O diagnóstico de ativos
mantém válido o último dia de contrato também com data manual.

Para um contrato do histórico de decisões, use `--snapshot exemplo-v1.json
--contract TEST-A --workflow offers`. Consulte [Diagnóstico](DIAGNOSTICO.md)
para distinguir exemplos, replay e verificações que exigem homologação.
O comando verify:offline inclui os testes do diagnóstico.

## Antes de publicar

1. Validar 004 e check_welcome com o esquema de homologação; 005 é separada.
   Conferir permissões, funções 006–009, formatos de IDs e telefones e o
   contrato da resposta no n8n. Não usar os testes destrutivos em base real.
2. Comparar snapshots e contagens com o worker ativo. Validar os horários,
   o primeiro snapshot de clientes e a política D-5/D-2/D0 com o responsável.
3. Planejar a troca sem execuções concorrentes, autorizar o deploy separadamente
   e observar falhas por etapa, 403, tempo de coleta e operações não concluídas.
   Não ativar o agrupamento de relatórios sem comparar com a coleta sequencial.
4. Se houver divergência, pausar a etapa, preservar reservas e logs e reconciliar
   efeitos externos antes de restaurar a versão anterior.

## Sequência

| Etapa | Evidência para revisão |
| --- | --- |
| 0. Referência e CI | Separar versão Git, alterações locais e worker ativo. Reproduzir testes sem integrações. |
| 1A. Segurança de execução | Entradas manuais, lotes e tarefas filhas respeitam dryRun. Contexto divergente impede oferta e lance. |
| 1B. Integridade | D28+ com referência válida, relatórios incompletos não encerram ciclos, falhas parciais visíveis e protocolos anteriores para revisão. |
| 2A. Operações | Reserva transacional, deduplicação e reconciliação no PostgreSQL. |
| 2B. Texto | Integrar aniversário e contemplação, sem ativação automática. |
| 2C. Demais efeitos | Ofertas e boletos agrupados, cobranças, boas-vindas, segunda via, confirmação de lances e callbacks externos. |
| 3. Histórico | Reproduzir decisão por snapshot e versão da regra. Comparar contrato, assembleia e elegibilidade. |
| 4. Organização | Migrar por domínio, comparando planos antes/depois. Manter entradas finas no Trigger. |
| 5. Diagnóstico | Prévia e explicação de inclusão/exclusão por contrato para todos os fluxos. |

Antes de migrar cada domínio, separar mudanças locais anteriores em revisões próprias.
Conferir contratos de integração do n8n e esquema de banco antes de ativar funcionalidades
dependentes. Painel e troca de plataforma estão fora desta sequência.
