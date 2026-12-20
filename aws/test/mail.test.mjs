import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { dkimSign } from "mailauth";
import { extractCodes, extractLinks, htmlToText } from "../lambda-mail/extract.mjs";
import { localParts, processEmail, signatures } from "../lambda-mail/receive.mjs";

// A signing key for "shop.example" published through a fake DNS resolver.
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
const resolver = async (name, type) => {
  if (type === "TXT" && name === "s1._domainkey.shop.example") return [[`v=DKIM1; k=rsa; p=${pub}`]];
  const e = new Error("not found"); e.code = "ENOTFOUND"; throw e;
};
const message = ({ from = "Shop <no-reply@shop.example>", subject = "Your verification code", body = "Your verification code is 482 913.\r\nIt expires in 10 minutes." } = {}) =>
  Buffer.from([`From: ${from}`, "To: abc123def456@in.example.test", `Subject: ${subject}`, "Date: Fri, 18 Dec 2026 10:00:00 +0000",
    "Message-ID: <m1@shop.example>", "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "", body, ""].join("\r\n"));
async function signed(raw, domain = "shop.example") {
  const { signatures: sig } = await dkimSign(raw, { signatureData: [{ signingDomain: domain, selector: "s1", privateKey: privateKey.export({ type: "pkcs8", format: "pem" }) }] });
  return Buffer.concat([Buffer.from(sig), raw]);
}

test("codes: digits after a keyword, in any language, with spaces", () => {
  assert.deepEqual(extractCodes({ text: "Your verification code is 482 913." }), ["482913"]);
  assert.deepEqual(extractCodes({ text: "קוד האימות שלך: 551177" }), ["551177"]);
  assert.deepEqual(extractCodes({ subject: "123456 is your login code" }), ["123456"]);
  assert.deepEqual(extractCodes({ text: "Use code K7P-2QX to continue" }), ["K7P-2QX"]);
  assert.deepEqual(extractCodes({ text: "Order #4411 total $25.00, call +1 555 0100" }), []);
  assert.deepEqual(extractCodes({ text: "Hello\nYour code\n\n  889900  \nThanks" }), ["889900"]);
  assert.deepEqual(extractCodes({ subject: "SPD6TJ is your verification code" }), ["SPD6TJ"]);
  assert.deepEqual(extractCodes({ subject: "123 456 is your Instagram code" }), ["123456"]);
  assert.deepEqual(extractCodes({ subject: "WELCOME is your theme" }), []);
  assert.deepEqual(extractCodes({ subject: "Verifying it's you", text: "As an added layer of security, you're required to verify your identity.\n\nTo access Atlassian, enter the following code:\n\nTMWKBL\n\nYou are receiving this verification request because" }), ["TMWKBL"]);
  assert.deepEqual(extractCodes({ text: "Your verification code is:\n80190327\n" }), ["80190327"]);
  assert.deepEqual(extractCodes({ text: "Enter the code below\nThanks,\nThe Team" }), [], "ordinary words on the next line are not codes");
  // Atlassian's resent email: a link right after "two-step verification" has digits in it.
  const resent = "To access Atlassian, enter the following code:\n\n5T8MXP\n\nYou are receiving this because two-step verification<https://support.atlassian.com/atlassian-account/docs/1234e567-89ab-cdef> is not enabled.\nTime 2026-12-20 09:28:00 UTC";
  assert.deepEqual(extractCodes({ subject: "Verifying it's you", text: resent }), ["5T8MXP"], "no digits from links or dates");
});

test("codes: HTML emails", () => {
  const html = "<html><style>.x{color:red}</style><body><p>Enter this code:</p><div><b>7 3 1 9 4 2</b></div></body></html>";
  assert.match(htmlToText(html), /Enter this code:\s*7 3 1 9 4 2/);
  assert.deepEqual(extractCodes({ html }), ["731942"]);
});

test("links: only https verification or sign-in links", () => {
  const html = `<a href="https://id.shop.example/verify?t=abc&amp;u=1">Verify email</a> <a href="http://shop.example/login">x</a> <a href="https://shop.example/unsubscribe">Unsubscribe</a>`;
  assert.deepEqual(extractLinks({ html }), ["https://id.shop.example/verify?t=abc&u=1"]);
});

test("addresses: only ours, lower-cased, sane local parts", () => {
  assert.deepEqual(localParts(["ABC123def456@In.Example.Test", "x@other.test", "ab@in.example.test"], "in.example.test"), ["abc123def456"]);
});

test("signatures: a valid DKIM signature from the From domain", async () => {
  const s = await signatures(await signed(message()), resolver);
  assert.deepEqual(s.signedBy, ["shop.example"]);
  assert.equal(s.fromAligned, true);
  assert.equal(s.fromDomain, "shop.example");
});

test("signatures: a forged From with no or another domain's signature is not aligned", async () => {
  const plain = await signatures(message(), resolver);
  assert.deepEqual(plain.signedBy, []);
  assert.equal(plain.fromAligned, false);
  const tampered = await signed(message());
  const bad = Buffer.from(tampered.toString().replace("482 913", "000 000"));
  assert.deepEqual((await signatures(bad, resolver)).signedBy, [], "edited body fails the signature");
});

function fakeDb(accounts) {
  const puts = [];
  return {
    puts,
    deps: {
      domain: "in.example.test", resolver,
      getItem: async ({ Key }) => ({ Item: accounts.includes(Key.account.S) ? { account: Key.account } : undefined }),
      putItem: async (p) => { puts.push(p.Item); },
    },
  };
}

test("processEmail: stores codes and signers for an active address", async () => {
  const { puts, deps } = fakeDb(["abc123def456"]);
  const out = await processEmail({ messageId: "id1", recipients: ["abc123def456@in.example.test"], raw: await signed(message()), receivedAt: 1797000000000, spam: "PASS", deps });
  assert.equal(out.stored, 1);
  const item = puts[0];
  assert.equal(item.account.S, "abc123def456");
  assert.equal(item.sk.S, "m#1797000000000#id1");
  assert.deepEqual(item.codes.L.map((x) => x.S), ["482913"]);
  assert.deepEqual(item.signedBy.L.map((x) => x.S), ["shop.example"]);
  assert.equal(item.fromAligned.BOOL, true);
  assert.equal(Number(item.expiresAt.N), 1797000000 + 24 * 3600);
});

test("processEmail: unknown addresses are dropped before anything is parsed", async () => {
  const { puts, deps } = fakeDb([]);
  const out = await processEmail({ messageId: "id2", recipients: ["nobody99@in.example.test"], raw: Buffer.from("not even an email"), receivedAt: 1, deps });
  assert.deepEqual(out, { stored: 0, dropped: "unknown address" });
  assert.equal(puts.length, 0);
});

// Outlook / Microsoft 365 "Redirect": the original DKIM signature is gone, Microsoft's own record remains.
import { forwarderVerdict } from "../lambda-mail/receive.mjs";
const redirected = (extra = "") => Buffer.from([
  "ARC-Seal: i=1; a=rsa-sha256; s=arcselector10001; d=microsoft.com; cv=none; b=x",
  "From: Atlassian <noreply+abc@id.atlassian.com>",
  "To: Assistant <assistant@nyo.example>",
  "Subject: Verifying it's you",
  extra,
  "authentication-results: mx.microsoft.com 1; spf=pass smtp.mailfrom=atlassian-bounces.atlassian.com; dkim=pass",
  " (signature was verified) header.d=atlassian.com;dkim=pass (signature was verified) header.d=amazonses.com;dmarc=pass action=none header.from=id.atlassian.com;compauth=pass reason=100",
  "Content-Type: text/plain", "", "enter the following code:", "", "TMWKBL", ""].filter(Boolean).join("\r\n"));
const FWD = ["nyo.example"];

test("trusted forwarder: mail the user's own mailbox forwarded is trusted", () => {
  assert.deepEqual(forwarderVerdict({ envelope: "assistant@nyo.example", spf: "PASS", forwarders: FWD }), { trustedVia: "nyo.example" });
  assert.deepEqual(forwarderVerdict({ envelope: "bounce@x.example", spf: "FAIL", signedBy: ["nyo.example"], forwarders: ["nyo.example"] }), { trustedVia: "nyo.example" }, "or its DKIM signature");
});

test("trusted forwarder: not without SPF or DKIM, from another domain, or when not listed", () => {
  assert.equal(forwarderVerdict({ envelope: "assistant@nyo.example", spf: "FAIL", forwarders: FWD }), null);
  assert.equal(forwarderVerdict({ envelope: "someone@other.example", spf: "PASS", forwarders: FWD }), null);
  assert.equal(forwarderVerdict({ envelope: "assistant@nyo.example", spf: "PASS", forwarders: [] }), null);
  assert.equal(forwarderVerdict({ envelope: "a@notnyo.example", spf: "PASS", forwarders: ["nyo.example"] }), null, "suffix tricks don't count");
  assert.equal(forwarderVerdict({ envelope: "stranger@gmail.com", spf: "PASS", forwarders: ["gmail.com"] }), null, "a shared provider's whole domain is never trusted");
});

test("trusted forwarder: one Gmail address, matched through Gmail's forwarding envelope", () => {
  const f = ["me.person@gmail.com"];
  assert.deepEqual(forwarderVerdict({ envelope: "me.person+caf_=abc=in.example.test@gmail.com", spf: "PASS", forwarders: f }), { trustedVia: "me.person@gmail.com" });
  assert.equal(forwarderVerdict({ envelope: "someone.else+caf_=abc@gmail.com", spf: "PASS", forwarders: f }), null);
  assert.equal(forwarderVerdict({ envelope: "me.personx@gmail.com", spf: "PASS", forwarders: f }), null);
});

test("processEmail: redirected mail is stored as trusted via the forwarder", async () => {
  const puts = [];
  const deps = {
    domain: "in.example.test", resolver,
    getItem: async () => ({ Item: { account: { S: "abc123def456" }, forwarders: { L: [{ S: FWD[0] }] } } }),
    putItem: async (p) => { puts.push(p.Item); },
  };
  await processEmail({ messageId: "r1", recipients: ["abc123def456@in.example.test"], raw: redirected(), receivedAt: 1797000000000, envelope: "assistant@nyo.example", spf: "PASS", deps });
  assert.equal(puts[0].trustedVia.S, "nyo.example");
  assert.equal(puts[0].fromAligned.BOOL, false, "the original signature is gone; trust comes from the forwarder");
  assert.deepEqual(puts[0].codes.L.map((x) => x.S), ["TMWKBL"]);
});

import { sendWebhook, signWebhook } from "../lambda-mail/receive.mjs";
import cryptoMod from "node:crypto";

test("webhook: signed body, https only, short timeout", async () => {
  const calls = [];
  const fetchFn = async (url, opts) => { calls.push({ url, opts }); return { status: 200 }; };
  const out = await sendWebhook({ url: "https://hooks.example/agent", secret: "s3cret", payload: { codes: ["123456"] }, fetchFn });
  assert.deepEqual(out, { status: 200 });
  const h = calls[0].opts.headers;
  const expected = "sha256=" + cryptoMod.createHmac("sha256", "s3cret").update(`${h["x-agent-mail-timestamp"]}.${calls[0].opts.body}`).digest("hex");
  assert.equal(h["x-agent-mail-signature"], expected);
  assert.deepEqual(await sendWebhook({ url: "http://hooks.example/agent", secret: "s", payload: {}, fetchFn }), { skipped: "no https webhook" });
  assert.equal(signWebhook("k", "b", 1).signature, "sha256=" + cryptoMod.createHmac("sha256", "k").update("1.b").digest("hex"));
});

test("processEmail: webhook only for trusted mail with a code", async () => {
  const sent = [];
  const mk = (forwarders) => ({
    domain: "in.example.test", resolver,
    getItem: async () => ({ Item: { account: { S: "abc123def456" }, forwarders: { L: forwarders.map((S) => ({ S })) }, webhookUrl: { S: "https://hooks.example/x" }, webhookSecret: { S: "k" } } }),
    putItem: async () => {},
    sendWebhook: async (a) => { sent.push(a); return { status: 204 }; },
  });
  const base = { messageId: "w1", recipients: ["abc123def456@in.example.test"], raw: redirected(), receivedAt: 1797000000000, envelope: "assistant@nyo.example", spf: "PASS" };
  const out = await processEmail({ ...base, deps: mk(["nyo.example"]) });
  assert.deepEqual(out.webhooks, [{ status: 204 }]);
  assert.equal(sent[0].payload.trusted, "forwarded by nyo.example");
  assert.deepEqual(sent[0].payload.codes, ["TMWKBL"]);
  sent.length = 0;
  await processEmail({ ...base, deps: mk([]) });
  assert.equal(sent.length, 0, "untrusted mail is not sent");
});

test("processEmail: a trusted code from a listed sender goes to the bitwarden-field function", async () => {
  const calls = [];
  const deps = {
    domain: "in.example.test", resolver,
    getItem: async () => ({ Item: { account: { S: "abc123def456" }, forwarders: { L: [{ S: "nyo.example" }] },
      bitwardenFields: { L: [{ M: { from: { S: "atlassian.com" }, item_id: { S: "item-1" }, item_name: { S: "Atlassian" }, field: { S: "Latest email code" }, clear_after_minutes: { N: "10" } } }] } } }),
    putItem: async () => {},
    invokeBitwardenField: async (p) => { calls.push(p); return { status: 202 }; },
  };
  const out = await processEmail({ messageId: "b1", recipients: ["abc123def456@in.example.test"], raw: redirected(), receivedAt: 1797000000000, envelope: "assistant@nyo.example", spf: "PASS", deps });
  assert.deepEqual(out.bitwarden, [{ status: 202 }]);
  assert.equal(calls[0].code, "TMWKBL");
  assert.deepEqual(calls[0].rules.map((r) => [r.item_id, r.field, r.clear_after_minutes]), [["item-1", "Latest email code", 10]]);
  calls.length = 0;
  await processEmail({ messageId: "b2", recipients: ["abc123def456@in.example.test"], raw: redirected(), receivedAt: 1797000000000, envelope: "x@other.example", spf: "PASS", deps });
  assert.equal(calls.length, 0, "untrusted mail never reaches the vault");
});
