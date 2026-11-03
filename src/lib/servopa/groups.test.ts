import test from "node:test";
import assert from "node:assert/strict";
import { parseGroupDetails, parseGroupListing, parseGroupCatalog, groupNumber } from "./groups.js";
import { parseGroupAssemblyRules, validateGroupAssemblyRules } from "./group-rules.js";
import { groupListingFixture, groupDetailsFixture, groupRulesFixture } from "../../../test-fixtures/groups.js";

test("group parser extracts structured phases, rates and calendar without retired columns", () => {
  const result = parseGroupDetails(groupDetailsFixture(), 9999);
  if (result.cadastro.status !== "ok") throw Error("Missing fixture data");
  assert.equal(result.cadastro.data.numero_consorciados, 5040);
  assert.equal(result.cadastro.data.percentual_seguro, 0.04);
  assert.equal(result.cadastro.data.proxima_assembleia_em, "2026-11-23T16:00:00-03:00");
  assert.equal("regras_texto" in result.cadastro.data, false);
  assert.equal("previsao_reajuste" in result.cadastro.data, false);
  if (result.taxas_administracao.status !== "ok") throw Error("Missing fixture rates");
  assert.deepEqual(result.taxas_administracao.data[0], {
    categoria: "A1", descricao: "Crédito fixture", percentual: 12,
    prazo_original_meses: 240, prazo_meses: 224, valor_credito: 266756,
  });
  if (result.regras_assembleias.status !== "ok") throw Error("Missing fixture rules");
  assert.deepEqual(result.regras_assembleias.data.map((r) => [r.assembleia_inicio, r.assembleia_fim]), [[1, 6], [7, 12], [13, null]]);
  assert.equal(result.regras_assembleias.data[1].modalidades.filter((m) => m.tipo === "SORTEIO").length, 2);
  assert.ok(result.regras_assembleias.data[0].observacoes.some((s) => s.includes("CONFORME SALDO")));
  assert.ok(result.regras_assembleias.data[2].observacoes.some((s) => s.includes("12 PARCELAS")));
  assert.equal(parseGroupListing(groupListingFixture(), 9999).vagas_disponiveis, 1018);
  const unconfirmed = parseGroupDetails(groupDetailsFixture().replace("A realizar", "A confirmar"), 9999).assembleias;
  assert.equal(unconfirmed.status, "ok");
  if (unconfirmed.status === "ok") assert.equal(unconfirmed.data[0].situacao, "A confirmar");
  assert.throws(() => parseGroupDetails(groupDetailsFixture(), 9998), /confirm group/);
  assert.throws(() => groupNumber("1,2oops"), /numeric/);
});

test("unrecognized phases, percentages and modalities fail without erasing other sections", () => {
  const malformed = parseGroupDetails(groupDetailsFixture().replace("266.756,00", "--")
    .replace("23/11/2026 - 16:00h", "31/02/2026 - 16:00h").replace("FIDELIDADE 30%", "FIDELIDADE ESPECIAL"), 9999);
  assert.equal(malformed.taxas_administracao.status, "falha");
  assert.equal(malformed.assembleias.status, "falha");
  assert.equal(malformed.regras_assembleias.status, "falha");
  assert.equal(malformed.cadastro.status, "ok");
  assert.throws(() => parseGroupAssemblyRules("Regra desconhecida"), /initial assembly phase/);
  assert.throws(() => parseGroupAssemblyRules(groupRulesFixture.replace("7ª", "8ª")), /Overlapping or incomplete/);
  assert.throws(() => parseGroupAssemblyRules(groupRulesFixture.replace("30%", "130%")), /percentage/);
  assert.throws(() => validateGroupAssemblyRules([{ assembleia_inicio: 7 }]), /Invalid structured/);
});

test("phase boundaries, free bids and fixed bids retain their distinct meanings", () => {
  const rules = parseGroupAssemblyRules(`- ORDEM DAS CONTEMPLAÇÕES ATE A 12ª ASSEMBLEIA:
SORTEIO;
LANCE FIXO 30%;
LANCE LIVRE SEM EMBUTIDO;
LANCE LIVRE COM EMBUTIDO 30%.
- ORDEM DAS CONTEMPLAÇÕES APARTIR DA 13ª ASSEMBLEIA:
SORTEIO;
LANCE FIDELIDADE DE 20% FIXO;
- ORDEM DAS CONTEMPLAÇÕES A PARTOR DA 19ª ASSEMBLEIA:
SORTEIO;
LANCE FIDELIDADE 10%;`);
  assert.deepEqual(validateGroupAssemblyRules(rules).map((r) => [r.assembleia_inicio, r.assembleia_fim]), [[1, 12], [13, 18], [19, null]]);
  assert.deepEqual(rules[0].modalidades[3], { ordem: 4, tipo: "LIVRE", percentual: null, embutido: true, percentual_embutido: 30 });
  assert.equal(rules[0].modalidades[1].tipo, "FIXO");
  const invalid = structuredClone(rules);
  invalid[1].modalidades[1].percentual = null;
  assert.throws(() => validateGroupAssemblyRules(invalid), /Inconsistent/);
});

test("catalog discovers groups without customer contracts and rejects malformed or duplicate listings", () => {
  assert.deepEqual(parseGroupCatalog(groupListingFixture(2100)).map((g) => g.nr_grupo), [2100]);
  assert.throws(() => parseGroupCatalog("<html>Login</html>"), /recognized listing/);
  const html = groupListingFixture(2100);
  const row = /<tbody>([\s\S]*?)<\/tbody>/.exec(html)![1];
  assert.throws(() => parseGroupCatalog(html.replace("</tbody>", row + "</tbody>")), /Duplicate/);
});

test("older numbered group rules preserve unspecified free-bid embedding", () => {
  const rules = parseGroupAssemblyRules("- ORDEM DE CONTEMPLACAO:\n1) SORTEIO\n2) LANCE LIVRE\n3) LANCE FIXO DE 30%");
  assert.equal(validateGroupAssemblyRules(rules)[0].modalidades.length, 3);
  assert.deepEqual(rules[0].modalidades[1], { ordem: 2, tipo: "LIVRE", percentual: null,
    embutido: null, percentual_embutido: null });
  const short = parseGroupAssemblyRules("CONTEMPLACOES:\nSORTEIO.\nLANCE LIVRE.\nPARTICIPA EM APENAS UMA MODALIDADE DE LANCE.");
  assert.equal(validateGroupAssemblyRules(short)[0].modalidades.length, 2);
  assert.ok(short[0].observacoes[0].startsWith("PARTICIPA"));
  const parity = parseGroupAssemblyRules("- CONTEMPLAÇÕES:\nASSEMBLEIAS IMPARES CONTEMPLACAO SORTEIO;\nASSEMBLEIAS PARES CONTEMPLACAO LANCE LIVRE.");
  assert.deepEqual(validateGroupAssemblyRules(parity)[0].modalidades.map((m) => [m.tipo, m.assembleias_paridade]), [["SORTEIO", "IMPAR"], ["LIVRE", "PAR"]]);
  const legacy = parseGroupAssemblyRules("SORTEIO PELA LOTERIA FEDERAL\nDESEMPATE DO LANCE PELA LOTERIA FEDERAL\nLANCE EMBUTIDO DE 10%");
  assert.equal(validateGroupAssemblyRules(legacy)[0].modalidades.length, 1);
  assert.ok(legacy[0].observacoes.includes("LANCE EMBUTIDO DE 10%"));
});

test("Flex Pro rules preserve limited bids, payoff bids, ranges and Fidelidade from assembly 13", () => {
  const rules = parseGroupAssemblyRules(`*GRUPO COM PRODUTO FLEX PRO*
- ORDEM DE CONTEMPLACAO ATE A 12ª ASSEMBLEIA:
SORTEIO
LANCE LIVRE SEM EMBUTIDO
LANCE LIMITADO
LANCE QUITACAO
- ORDEM DE CONTEMPLACAO A PARTIR DA 13ª ASSEMBLEIA:
SORTEIO
LANCE FIDELIDADE DE 30%
LANCE LIMITADO
LANCE QUITACAO
- NA MODALIDADE LANCE LIMITADO, O CONSORCIADO PODERA
OFERTAR LANCE A PARTIR DE 10% ATE NO MAXIMO 45%
- NA MODALIDADE LANCE QUITACAO, O CONSORCIADO DEVERA
OFERTAR LANCE CORRESPONDENTE A 100% DO SALDO DEVEDOR`);
  assert.equal(validateGroupAssemblyRules(rules).length, 2);
  assert.deepEqual(rules.map((r) => [r.assembleia_inicio, r.assembleia_fim]), [[1, 12], [13, null]]);
  assert.deepEqual(rules[0].modalidades[2], { ordem: 3, tipo: "LIMITADO", percentual: null,
    embutido: null, percentual_embutido: null, percentual_minimo: 10, percentual_maximo: 45 });
  assert.equal(rules[0].modalidades[3].tipo, "QUITACAO");
  assert.equal(rules[1].modalidades[1].tipo, "FIDELIDADE");
  const invalid = structuredClone(rules);
  invalid[0].modalidades[2].percentual_minimo = 50;
  assert.throws(() => validateGroupAssemblyRules(invalid), /limited bid range/);
});
