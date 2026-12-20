# Security

## Reporting a vulnerability

Please report security issues privately through GitHub's **Report a vulnerability** button on this
repository (Security tab), not in public issues.

## Threat model

**Protects against**
- Strangers posting fake texts: every request needs `X-Signature`, a hex HMAC-SHA256 of the exact
  body keyed with your secret, compared in constant time. Unsigned or altered requests get 401.
- Strangers reading texts: there is no read endpoint. Texts are read from DynamoDB with your own
  AWS credentials.
- Floods running up a bill: the function has a reserved concurrency of 2 and a 16 KB body limit.
- Texts piling up: DynamoDB deletes them after 30 days (TTL).

**Does not protect against**
- Anyone with read access to your AWS account: they can read texts and see the secret in the Lambda
  environment and the CloudFormation template.
- A replayed signed request: the app's signature has no timestamp. A replay can only re-store the
  same text (same key), not create a new one.
- Someone with your phone: they can read its texts and the secret in the app's settings.
- An agent you give these tools to: it can read every text on the number, including codes for
  accounts that aren't its own. Use a number dedicated to the agent.

## Threat model: email codes (`AgentMail`)

**Protects against**
- Strangers' mail being used: a code is used only from an email the user's own mailbox forwarded (a
  registered trusted forwarder: envelope sender in its domain with SPF pass, or its DKIM signature; on a
  shared provider such as Gmail, the user's exact address) or one sent straight to the address and signed
  by the sender's own domain (DKIM aligned with From). A shared provider's whole domain can't be registered.
- Mail to addresses that don't exist: deleted on arrival, before parsing.
- Strangers reading mail: there is no read endpoint; the table is read with your own AWS credentials.
- Codes reaching the agent: agent-autofill types the code into the page and returns only "filled".
  `list_email_codes` masks codes in subjects and never returns codes or links.
- Floods: the function has a reserved concurrency of 5; mail is deleted after 1 day; optional budget alarm.

**Does not protect against**
- Anyone with read access to your AWS account: they can read received mail in S3 and DynamoDB for a day.
- Mail that reaches the user's own mailbox and matches their forwarding rule: it is trusted by design (it
  proves the user's mailbox received it). Keep forwarding rules narrow (sender + subject).
- Someone who learns an address: they can send to it and use up a little SES cost, but their mail is never
  used unless it is signed as the sender the agent asked for. Rotate with `agent-autofill mail create --replace`.
- An optional webhook sends codes to the URL you set (HTTPS only, signed with a secret stored in the table). Point it
  only at an endpoint you control, and verify the signature and timestamp there.
- The optional Bitwarden-field function holds a vault account's credentials (SSM SecureString). Use a dedicated
  agent account that only sees what agents need; anyone with admin access to the AWS account can read them.
