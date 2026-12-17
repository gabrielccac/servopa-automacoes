// n8n Code: Run Once for All Items, após autenticação do webhook.
// Configurar SERVOPA_INSTANCE_ID nas variáveis do n8n.
const instance = $vars.SERVOPA_INSTANCE_ID;
if (!instance) throw new Error("Instância não configurada");

return $input.all().flatMap(({ json }, item) => {
  const b = json.body;
  const button = b?.buttonReply;
  if (b?.type !== "ReceivedCallback" || b.instanceId !== instance ||
      b.fromMe !== false || b.isGroup !== false || b.forwarded || b.fromApi ||
      b.status !== "RECEIVED" || typeof button?.buttonId !== "string" ||
      !button.buttonId.startsWith("offer|")) return [];
  const ref = button.referenceMessageId ?? b.referenceMessageId;
  if (typeof ref !== "string" || !ref.trim() ||
      (b.referenceMessageId && ref !== b.referenceMessageId) ||
      typeof b.phone !== "string" || !/^\d{10,15}$/.test(b.phone)) return [];

  let data;
  try {
    data = JSON.parse(decodeURIComponent(button.buttonId.slice(6)));
  } catch {
    return [];
  }
  if (data?.v !== 1 || !["accept_offer_group", "offer_questions"].includes(data.action) ||
      !Array.isArray(data.contratos) || !data.contratos.length) return [];
  const ids = data.contratos.map(c => typeof c?.nr_contrato === "string" ? c.nr_contrato.trim() : "");
  if (ids.includes("") || new Set(ids).size !== ids.length) return [];
  return [{
    pairedItem: { item },
    json: { p_reference: ref, p_phone: b.phone, p_action: data.action, p_contracts: ids },
  }];
});
