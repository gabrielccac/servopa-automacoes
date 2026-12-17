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
2. Entrada de lance fictícia com vencimento 8. Não comprova disponibilidade,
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
aplica 006 duas vezes, valida transições, rollback e disputa entre três sessões.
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

## Sequência

| Etapa | Evidência para revisão |
| --- | --- |
| 0. Referência e CI | Separar versão Git, alterações locais e worker ativo. Reproduzir testes sem integrações. |
| 1A. Segurança de execução | Entradas manuais, lotes e tarefas filhas respeitam dryRun. Contexto divergente impede oferta e lance. |
| 1B. Integridade | D28+ com referência válida, relatórios incompletos não encerram ciclos, falhas parciais visíveis e protocolos anteriores para revisão. |
| 2. Operações | Chave única por operação, fila transacional, respostas deduplicadas e reconciliação após resposta incerta. |
| 3. Histórico | Reproduzir decisão por snapshot e versão da regra. Comparar contrato, assembleia e elegibilidade. |
| 4. Organização | Migrar por domínio, comparando planos antes/depois. Manter entradas finas no Trigger. |
| 5. Diagnóstico | Prévia e explicação de inclusão/exclusão por contrato para todos os fluxos. |

Antes de migrar cada domínio, separar mudanças locais anteriores em revisões próprias.
Conferir contratos de integração do n8n e esquema de banco antes de ativar funcionalidades
dependentes. Painel e troca de plataforma estão fora desta sequência.
