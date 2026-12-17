import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { HttpClient } from "../servopa/http-client.js";
import { handlePaymentSecondCopy, parseSecondCopyRequest, SECOND_COPY_BUTTON_ID } from "./payment-second-copy.js";

const phone = "5511999990001";
const event = {
  type: "ReceivedCallback", instanceId: "test", fromMe: false, isGroup: false,
  phone, messageId: "reply-1", referenceMessageId: "reminder-1",
  buttonsResponseMessage: { buttonId: SECOND_COPY_BUTTON_ID },
};
Object.assign(process.env, {
  SERVOPA_EFFECTS: "false",
  SERVOPA_CPF_CNPJ: "test", SERVOPA_SENHA: "test",
  SUPABASE_URL: "https://database.test", SUPABASE_SERVICE_ROLE_KEY: "test",
  ZAPI_INSTANCE_ID: "test", ZAPI_INSTANCE_TOKEN: "test", ZAPI_CLIENT_TOKEN: "test",
  ZAPI_BASE_URL: "https://whatsapp.test",
});

function mockDelivery(t: TestContext, options: { laterInstallment?: boolean; otherPhone?: boolean } = {}) {
  const attachments: { phone: string; messageId: string; fileName: string; document: string }[] = [];
  const notices: string[] = [];
  const downloads: string[] = [];
  const reserved = new Set<string>();
  const confirmations: string[] = [];
  let active = "";
  const contracts = ["CONTRACT-A", "CONTRACT-B"];
  const { laterInstallment, otherPhone } = options;

  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/reserve_effect")) {
      const { p_kind, p_keys } = JSON.parse(String(init?.body));
      assert.equal(p_kind, "second_copy");
      assert.equal(p_keys.length, 1);
      if (reserved.has(p_keys[0])) return Response.json(null);
      reserved.add(p_keys[0]);
      return Response.json("00000000-0000-0000-0000-000000000001");
    }
    if (url.pathname.endsWith("/finish_effect")) {
      confirmations.push(JSON.parse(String(init?.body)).p_external_id);
      return Response.json(true);
    }
    if (url.pathname.endsWith("/reminder_logs")) {
      assert.equal(url.searchParams.get("external_message_id"), "eq.reminder-1");
      return Response.json(contracts.map((nr_contrato) => ({
        nr_contrato, cd_whatsapp: phone, status: "sent", external_message_id: "reminder-1",
        payment_installment: { number: 6, kind: "Normal" },
      })));
    }
    if (url.pathname.endsWith("/bd_producao")) {
      return Response.json(contracts.map((nr_contrato, index) => ({
        nr_contrato, nr_grupo: "1575", nr_cota: `${index + 185}-0`,
        cd_whatsapp: otherPhone ? "5511999990002" : phone,
      })));
    }
    if (url.pathname.endsWith("/send-document/pdf")) attachments.push(JSON.parse(String(init?.body)));
    else if (url.pathname.endsWith("/send-text")) notices.push(JSON.parse(String(init?.body)).message);
    else throw new Error(`Unexpected request: ${url.pathname}`);
    return Response.json({ messageId: "sent" });
  });

  const login = t.mock.method(HttpClient.prototype, "login", async () => undefined);
  t.mock.method(HttpClient.prototype, "logout", async () => undefined);
  t.mock.method(HttpClient.prototype, "close", async () => undefined);
  t.mock.method(HttpClient.prototype, "get", async (path: string) => {
    if (path.startsWith("/vendas/painel/")) {
      active = path.split("/").at(-2)!;
      return new Response();
    }
    assert.equal(path, "/vendas/extrato");
    const parcel = laterInstallment && active === "CONTRACT-B" ? 7 : 6;
    return new Response(`
      <div class="main-info-block-col"><span>Contrato</span><strong>${active}</strong></div>
      <div class="block"><h2>Parcelas Emitidas</h2><table><tbody><tr>
      <td>${parcel}</td><td>Normal</td><td>0,00</td><td>100,00</td>
      <td>2%</td><td>100,00</td><td>100,00</td><td>100,00</td>
      <td><a href="/pdf-test/${active}">Gerar Boleto</a></td>
      </tr></tbody></table></div>`);
  });
  t.mock.method(HttpClient.prototype, "getBuffer", async (path: string) => {
    downloads.push(path);
    return Buffer.from(`%PDF-1.7 ${active}`);
  });
  return { attachments, notices, downloads, login, reserved, confirmations };
}

test("dry run accepts buttonReply without login, reservation or delivery", async (t) => {
  process.env.SERVOPA_EFFECTS = "true";
  t.after(() => { process.env.SERVOPA_EFFECTS = "false"; });
  const { attachments, notices, downloads, login, reserved } = mockDelivery(t);
  const reply = { ...event, buttonsResponseMessage: undefined, buttonReply: { id: SECOND_COPY_BUTTON_ID } };
  assert.equal(parseSecondCopyRequest({ ...reply, buttonReply: { id: "other" }, text: { message: "2ª via" } }, "test"), null);
  assert.deepEqual(await handlePaymentSecondCopy({ ...reply, dryRun: true }), { status: "dry-run", sent: 0 });
  assert.equal(attachments.length + notices.length + downloads.length + login.mock.callCount() + reserved.size, 0);
});

test("protects each PDF per reply and contract without a failure notice on replay", async (t) => {
  process.env.SERVOPA_EFFECTS = "true";
  t.after(() => { process.env.SERVOPA_EFFECTS = "false"; });
  const { attachments, notices, confirmations } = mockDelivery(t);
  const reply = { ...event, buttonsResponseMessage: undefined, buttonReply: { buttonId: SECOND_COPY_BUTTON_ID } };
  await handlePaymentSecondCopy(reply);
  assert.equal(attachments.length, 2);
  assert.deepEqual(await handlePaymentSecondCopy(reply), {
    status: "processed", sent: 0, unavailable: 0, failed: 0, blocked: 2,
  });
  assert.equal(attachments.length, 2);
  await handlePaymentSecondCopy({ ...reply, messageId: "reply-2" });
  assert.equal(attachments.length, 4);
  assert.deepEqual(confirmations, Array(4).fill("sent"));
  assert.equal(notices.length, 0);
});

test("replaying a partial delivery does not repeat the PDF or the notice", async (t) => {
  process.env.SERVOPA_EFFECTS = "true";
  t.after(() => { process.env.SERVOPA_EFFECTS = "false"; });
  const { attachments, notices, confirmations } = mockDelivery(t, { laterInstallment: true });
  await handlePaymentSecondCopy(event);
  await handlePaymentSecondCopy(event);
  assert.equal(attachments.length, 1);
  assert.equal(notices.length, 1);
  assert.deepEqual(confirmations, ["sent", "sent"]);
});

test("one click on a grouped reminder delivers the two original installment PDFs in chat", async (t) => {
  const { attachments, downloads, notices } = mockDelivery(t);
  assert.deepEqual(await handlePaymentSecondCopy(event), { status: "processed", sent: 2, unavailable: 0, failed: 0 });
  assert.deepEqual(downloads, ["/pdf-test/CONTRACT-A", "/pdf-test/CONTRACT-B"]);
  assert.deepEqual(attachments.map(({ fileName }) => fileName), [
    "Boleto-1575-185-0-parcela-6.pdf", "Boleto-1575-186-0-parcela-6.pdf",
  ]);
  assert.ok(attachments.every((file) => file.phone === phone && file.messageId === event.messageId &&
    file.document.startsWith("data:application/pdf;base64,")));
  assert.equal(notices.length, 0);
});

test("a quoted text reply sends only the original installment still available", async (t) => {
  const { attachments, downloads, notices } = mockDelivery(t, { laterInstallment: true });
  const reply = { ...event, buttonsResponseMessage: undefined, text: { message: "2ª via" } };
  assert.deepEqual(await handlePaymentSecondCopy(reply), { status: "processed", sent: 1, unavailable: 1, failed: 0 });
  assert.deepEqual(downloads, ["/pdf-test/CONTRACT-A"]);
  assert.equal(attachments.length, 1);
  assert.equal(notices.length, 1);
});

test("ignores unquoted or group requests and never opens Servopa when the registered phone changed", async (t) => {
  const { attachments, downloads, login } = mockDelivery(t, { otherPhone: true });
  assert.equal(parseSecondCopyRequest({ ...event, referenceMessageId: undefined }, "test"), null);
  assert.equal(parseSecondCopyRequest({ ...event, isGroup: true }, "test"), null);
  assert.deepEqual(await handlePaymentSecondCopy(event), { status: "ignored" });
  assert.equal(downloads.length + attachments.length + login.mock.callCount(), 0);
});
