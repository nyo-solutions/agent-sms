// SES receipt rule action: the raw email is already in S3 (previous action). For each
// recipient that is an active agent-mail address, store who signed the email and the
// codes/links in it. Mail to unknown addresses is deleted at once. Nothing is sent.
//
// Table (pk "account" = the address's local part):
//   sk "account"                 -> the address exists (label, createdAt); absent = unknown
//   sk "m#<receivedAt 13>#<id>"  -> one received email, deleted by TTL after RETENTION_HOURS
import { DeleteObjectCommand, GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DynamoDBClient, GetItemCommand, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { dkimVerify } from 'mailauth';
import PostalMime from 'postal-mime';
import { extractCodes, extractLinks } from './extract.mjs';

const s3 = new S3Client({});
const db = new DynamoDBClient({});
const { TABLE_NAME, BUCKET, PREFIX = 'raw/', DOMAIN, RETENTION_HOURS = '24' } = process.env;
const pad = (ms) => String(ms).padStart(13, '0');
const S = (v) => ({ S: String(v) });
const L = (xs) => ({ L: xs.map(S) });

/** Local parts of our recipients ("abc" for abc@in.example.com), lower-cased. */
export function localParts(recipients, domain) {
  const suffix = `@${String(domain).toLowerCase()}`;
  return [...new Set(recipients.map((r) => String(r).toLowerCase()).filter((r) => r.endsWith(suffix)).map((r) => r.slice(0, -suffix.length)))]
    .filter((l) => /^[a-z0-9][a-z0-9.-]{2,63}$/.test(l));
}

/** Which signatures verified, and whether one of them is the From domain's own. */
export async function signatures(raw, resolver) {
  const r = await dkimVerify(raw, resolver ? { resolver } : {});
  const passed = (r.results || []).filter((x) => x.status?.result === 'pass');
  return {
    fromDomain: String(r.headerFrom?.[0] || '').split('@').pop().replace(/>$/, '').toLowerCase(),
    signedBy: [...new Set(passed.map((x) => String(x.signingDomain).toLowerCase()))],
    fromAligned: passed.some((x) => Boolean(x.status?.aligned)),
  };
}

// Trusted forwarders: the user's own mailbox domains (account item: forwarders = ["example.com"]).
// Mail they forward is trusted because it comes from the user, whoever originally sent it: the address
// proves the user is the one verifying. Outlook / Microsoft 365 "Redirect" rebuilds messages and drops the
// original sender's DKIM signature, so this is the check that works for every provider. Proof that the
// forwarder really sent it: the envelope sender is that domain and SES's SPF check passed, or the
// forwarder's own DKIM signature verified.
// A forwarder is a domain the user owns ("nyo.solutions") or, on a shared provider, one address
// ("someone@gmail.com": Gmail forwards with the envelope someone+caf_=…@gmail.com).
export const SHARED_PROVIDERS = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'zoho.com']);
export function forwarderVerdict({ envelope, spf, signedBy = [], forwarders = [] }) {
  const env = String(envelope || '').toLowerCase();
  const [envLocal, envDomain = ''] = env.split('@');
  const under = (d, base) => d === base || d.endsWith(`.${base}`);
  for (const f of forwarders) {
    const entry = String(f).toLowerCase().split('|')[0];
    if (entry.includes('@')) {
      const [local, domain] = entry.split('@');
      const mine = envDomain === domain && (envLocal === local || envLocal.startsWith(`${local}+`));
      if (spf === 'PASS' && mine) return { trustedVia: entry };
      continue;
    }
    if (!entry || SHARED_PROVIDERS.has(entry)) continue; // a shared provider's whole domain is everyone
    if ((spf === 'PASS' && under(envDomain, entry)) || signedBy.some((d) => under(d, entry))) return { trustedVia: entry };
  }
  return null;
}

export async function processEmail({ messageId, recipients, raw, receivedAt, spam, envelope, spf, deps = {} }) {
  const get = deps.getItem || ((p) => db.send(new GetItemCommand(p)));
  const put = deps.putItem || ((p) => db.send(new PutItemCommand(p)));
  const active = [];
  for (const account of localParts(recipients, DOMAIN || deps.domain)) {
    const { Item } = await get({ TableName: TABLE_NAME, Key: { account: S(account), sk: S('account') } });
    if (Item && !Item.disabled?.BOOL) active.push({ account, forwarders: (Item.forwarders?.L || []).map((x) => x.S) });
  }
  if (!active.length) return { stored: 0, dropped: 'unknown address' };

  const mail = await PostalMime.parse(raw);
  const sig = await signatures(raw, deps.resolver);
  const codes = extractCodes({ subject: mail.subject, text: mail.text, html: mail.html });
  const links = extractLinks({ text: mail.text, html: mail.html });
  const expiresAt = Math.floor(receivedAt / 1000) + Number(RETENTION_HOURS) * 3600;
  for (const { account, forwarders } of active) {
    const fwd = forwarderVerdict({ envelope, spf, signedBy: sig.signedBy, forwarders });
    const signedBy = sig.signedBy;
    const fromAligned = sig.fromAligned;
    await put({
      TableName: TABLE_NAME,
      Item: {
        account: S(account), sk: S(`m#${pad(receivedAt)}#${messageId}`), id: S(messageId),
        receivedAt: { N: String(receivedAt) }, expiresAt: { N: String(expiresAt) },
        from: S(mail.from?.address || ''), fromDomain: S(sig.fromDomain || String(mail.from?.address || '').split('@').pop().toLowerCase()),
        subject: S(String(mail.subject || '').slice(0, 300)),
        signedBy: L(signedBy), fromAligned: { BOOL: fromAligned }, ...(fwd && { trustedVia: S(fwd.trustedVia) }),
        codes: L(codes), links: L(links), spam: S(spam || 'UNKNOWN'),
      },
    });
  }
  return { stored: active.length, codes: codes.length, links: links.length, signedBy: sig.signedBy };
}

export async function handler(event) {
  for (const rec of event.Records || []) {
    const { mail, receipt } = rec.ses;
    const Key = `${PREFIX}${mail.messageId}`;
    const drop = () => s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key })).catch(() => {});
    if (receipt.virusVerdict?.status === 'FAIL') { await drop(); console.log(JSON.stringify({ id: mail.messageId, dropped: 'virus' })); continue; }
    const recipients = receipt.recipients || mail.destination || [];
    if (!localParts(recipients, DOMAIN).length) { await drop(); continue; }
    const obj = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key }));
    const raw = Buffer.from(await obj.Body.transformToByteArray());
    const out = await processEmail({ messageId: mail.messageId, recipients, raw, receivedAt: Date.parse(mail.timestamp) || Date.now(), spam: receipt.spamVerdict?.status, envelope: mail.source, spf: receipt.spfVerdict?.status });
    if (!out.stored) await drop();
    // No addresses, subjects or codes in the logs.
    console.log(JSON.stringify({ id: mail.messageId, ...out, signedBy: out.signedBy?.length }));
  }
}
