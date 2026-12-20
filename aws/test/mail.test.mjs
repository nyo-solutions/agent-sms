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
