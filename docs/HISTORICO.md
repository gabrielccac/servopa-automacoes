# Histórico local — formato 1

A captura importa somente JSON sintético local. Crie a pasta `exports/` na raiz
(já ignorada pelo Git) e salve nela `entrada.json` em UTF-8:

```json
[
  {
    "contract": "TEST-A",
    "group": 1,
    "quota": "01-1",
    "assembly": 3,
    "hierarchy": [30, 15],
    "current": null,
    "available": [30, 15],
    "sent": [],
    "overdue": { "active": true, "first": "2028-02-28" }
  }
]
```

Na raiz do projeto, sem carregar variáveis de ambiente:

```sh
node --import tsx --import ./scripts/offline.mjs scripts/history.ts capture entrada.json --date 2028-02-29 exemplo-v1.json
node --import tsx --import ./scripts/offline.mjs scripts/history.ts replay exemplo-v1.json
node --import tsx --import ./scripts/offline.mjs scripts/history.ts replay exemplo-v1.json --date 2028-03-06
node --import tsx --import ./scripts/offline.mjs scripts/history.ts diff exemplo-v1.json
```

`import` é sinônimo de `capture`. Use nomes simples com extensão .json, sem caminho.
A saída é exclusiva: escolha outro nome para uma nova captura. Replay e diff só
imprimem JSON. Não inclua dados pessoais, tokens, boletos ou exportações reais;
a validação de campos não anonimiza identificadores.

## Entrada

Todos os campos do exemplo são obrigatórios. Campos extras são rejeitados.

- `contract`: identificador único; `quota`: cota. Ambos são textos de 1 a 64
  caracteres (letras ASCII, dígitos, hífen ou sublinhado). `group` e `assembly`
  são inteiros positivos; assembleia pode ser null e serve de contexto, não de filtro.
- `hierarchy`: percentuais de Fidelidade já extraídos do grupo, em pontos
  percentuais. `available`: somente Fidelidades disponíveis individualmente.
  null significa informação indisponível; [] confirma ausência. As listas são
  deduplicadas e ordenadas do maior para o menor.
- `current`: null se desconhecido ou, por exemplo,
  `{"tp_lance":"FIDELIDADE","pct_lance":30}`. Os dois campos aceitam null.
  `sent` lista percentuais com log terminal da oferta (sent/skipped), não aceites.
- `overdue`: null se não há ciclo, ou estado e primeira ocorrência do ciclo.
  Datas são dias civis de São Paulo, YYYY-MM-DD, sem horário.

## Interpretação

O arquivo contém `schemaVersion: 1`, `date`, versões em `rules`, entradas
normalizadas em `contracts` e decisões em `baseline` na mesma ordem por contrato.
Ao mudar políticas, atualize os identificadores em `src/lib/history.ts`.
O arquivo não guarda código executável nem comprova o estado de produção.

O replay usa as funções locais `offerPrecheck`, `getNextOfferStep` e
`resolveReminderStage`. Cada resultado inclui a entrada e a decisão com
`eligible`, `reason` e percentual ou dia selecionado. No exemplo, há oferta de
15% e atraso D1; em 06/03 o atraso passa a D7. A data alternativa não atualiza
o ciclo, as opções, a assembleia ou os logs. Não simula envio, aceite, filtros
cadastrais, idempotência do atraso ou validação de boleto.

O diff mantém a data e os dados da captura. Compara a decisão registrada com
a política local atual e mostra versões, total comparado e apenas contratos
alterados, com regras afetadas e antes/depois. Uma mudança de versão sem
mudança de decisão gera `changes: []`. Não edite o snapshot: o diff confia na
decisão salva e não verifica autenticidade.

## Parcelas pagas: importação de snapshot existente

Este formato é separado do replay de elegibilidade. O backfill lê exclusivamente
`exports/historico-parcelas-pagas-YYYY-MM.json` na raiz do projeto. Não aceita
caminhos, links simbólicos ou o arquivo de conclusões. Informe `--month YYYY-MM`
ou defina `PAYMENT_HISTORY_TARGET_MONTH`; o argumento tem precedência.
Não há mês implícito. Exemplo de validação sem rede:

```sh
node --import tsx --import ./scripts/offline.mjs scripts/backfill-payment-history.ts --month 2028-03
```

O padrão é dry run. Não há login na Servopa nem consultas ao Supabase.
A saída informa mês, modo, contratos, parcelas e quantidade processada.
O mês identifica a coleta, não filtra as datas de pagamento do histórico.

O JSON deve conter `source: "Servopa / Parcelas Pagas"`, `target_month`,
`generated_at` UTC (ISO com milissegundos ou formato legado com hífens),
`overdue_snapshot` e `records` como listas. Exige coleta completa:
`errors: []`, `error_count: 0` e contagens `active_contract_count` e
`successful_contract_count` iguais ao número de registros, maior que zero.
Cada registro contém `customer.nr_contrato` único, `fetched_at` UTC e
`parcelas_pagas`. Cada parcela deve repetir contrato e instante da coleta,
ter origem `servopa_extrato` e chave única por contrato, número, tipo e data de
pagamento. Lançamentos em dias diferentes são preservados individualmente,
sem somar valores nem escolher o último. Se houver colisão na mesma data
(inclusive duas datas nulas), a validação bloqueia o arquivo inteiro.
Datas, inteiros, valores e percentuais são validados antes de qualquer escrita.
Somente colunas das parcelas são enviadas; cadastro e atrasos não são importados.

**Aplicação:** somente com autorização, configuração do banco de destino e
SQL 005 atualizado (PostgreSQL 15+), use `node --import tsx scripts/backfill-payment-history.ts --month 2028-03 --apply`.
Se a tabela já existe com a chave antiga, é necessário reaplicar o SQL 005
antes da importação. Ele cria o índice único com `NULLS NOT DISTINCT` e só
então remove a restrição antiga, sem excluir linhas.
Essa operação escreve no Supabase sem consultar a Servopa. O upsert por
`nr_contrato,nr_parcela,ds_tipo,dt_pagamento` pode substituir valores mais recentes se o
snapshot for antigo. Confira a origem antes de aplicar. Os lotes de até 100
parcelas não formam uma transação única: em falha, os lotes confirmados
permanecem gravados. Confira o destino antes de repetir.

**Exportação:** `scripts/export-payment-history-local.ts` é uma coleta online
separada, desnecessária para importar. Usa o mesmo seletor de mês. Antes de
consultar, bloqueia execuções simultâneas do mês e recusa qualquer destino
existente (histórico ou `conclusoes-6-12-YYYY-MM.json`). Consulta cada contrato
uma vez, em sequência. Após interrupção abrupta, verifique se ainda há coleta
ativa antes de tratar um bloqueio residual `.payment-history-YYYY-MM.lock`.
Os arquivos podem conter dados pessoais: mantenha-os em `exports/`, fora do Git.
