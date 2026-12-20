# Email verification codes (`AgentMail`): setup and operations

Agents often meet a sign-in that emails a one-time code. `AgentMail` gives each user a private,
receive-only address on a domain you own. The user forwards verification emails to it from their own
mailbox; agent-autofill's `fill_email_code` waits for the email and types the code into the page. The
agent never sees the code.

```
service ──email──▶ your mailbox (Gmail / Outlook / …)
                     └─ forwarding rule ──▶ <random>@in.example.com
                                              SES (MX, spam/virus scan) ──▶ S3 raw copy (1 day)
                                                                          └▶ Lambda: unknown address? drop.
                                                                             trust check, code + link extraction
                                                                             ──▶ DynamoDB agent-mail (24 h)
agent ── fill_email_code(from: "service.com") ──▶ agent-autofill (your AWS credentials) ──▶ types the code
```

## What counts as a trusted email

The point of the address is to prove that **the user** received the code: it shows the agent is
acting for a real person who controls a mailbox, which is what the service wanted to check. So an
email is trusted when either:

1. **It was forwarded by one of the user's own mailboxes** (a *trusted forwarder*, registered once,
   see step 4). The receiving function checks the forwarder really sent it: the envelope sender is the
   forwarder's domain and SPF passed (or the forwarder's DKIM signature verified). Whoever sent the
   original doesn't matter. This is what makes Outlook work: its Redirect rebuilds the message and
   removes the original sender's signature.
2. **It was sent straight to the address and the sender's own domain signed it** (DKIM, aligned with
   the From domain). Use this when you type the address into a sign-up form.

Anything else (a stranger who learned the address, a forged sender) is stored for a day for
troubleshooting but never used. `fill_email_code` also only takes emails whose From domain is the
sender the agent asked for, and every sender needs the user's approval per site.

## 1. Deploy (once per AWS account)

Prerequisites: the ops repo and GitHub deploy role from [`ops-template/README.md`](../ops-template/README.md),
and a public Route 53 hosted zone for the parent domain.

1. Re-run `aws/setup-github.sh` once so the deploy role may read the `AgentMail` stack's outputs.
2. Set the ops repo settings (no hand-typed values; finds the hosted zone for you):
   ```bash
   GITHUB_REPO=your-org/agent-sms-ops MAIL_DOMAIN=in.example.com ALERT_EMAIL=you@example.com aws/setup-mail-github.sh
   ```
   Use a subdomain nothing else uses: its MX record points at SES, and the parent domain's own mail is
   untouched. `ALERT_EMAIL` (optional) receives an AWS Budget alert when SES passes $5 in a month.
3. Copy [`ops-template/.github/workflows/deploy-mail.yml`](../ops-template/.github/workflows/deploy-mail.yml)
   into the ops repo and run **Deploy agent-mail**.
   - To deploy from your own machine instead of GitHub-hosted runners (no Actions minutes), register a
     self-hosted runner for the ops repo with a label such as `nyo-deploy` and set the repo variable
     `RUNNER` to `["self-hosted","nyo-deploy"]`. Only do this for private repos.
4. Check: `dig MX in.example.com` points at `inbound-smtp.us-east-1.amazonaws.com`, and in SES the
   domain identity shows DKIM **verified** (a few minutes after the first deploy).

Everything is in CDK (`aws/lib/mail-stack.ts`): the SES domain identity and its DKIM records, the MX
record, the receipt rule set and making it the active one, the bucket (1-day expiry), the table (TTL),
the function, the log group and the optional budget. A region has one active receipt rule set; if you
already receive mail with SES in us-east-1, merge the rules first.

Cost: nothing while idle. SES receiving is $0.10 per 1,000 emails plus $0.09 per 1,000 256 KB chunks;
Lambda and DynamoDB stay in the free tier at normal volumes. Mail to unknown addresses is dropped at once,
and the function's concurrency is capped at 5.

## 2. Point agent-autofill at it

In `~/.config/agent-autofill/policy.yaml` on the machine where agents run:

```yaml
mail:
  domain: in.example.com
  # region: us-east-1      # default
  # profile: default       # AWS profile that may read/write the agent-mail table
```

## 3. Create the user's address

```bash
agent-autofill mail create --label noy     # random, long-lived address + forwarding steps
agent-autofill mail address                # show it again
agent-autofill mail setup                  # the forwarding steps again
```

The address is random so nobody can guess it, and lasts until `mail delete` or `mail create --replace`
(rotate it if it leaks; update your forwarding rule afterwards).

## 4. Register the mailbox you forward from

```bash
agent-autofill mail trust-forwarder example.com          # a domain you own (e.g. your Microsoft 365 domain)
agent-autofill mail trust-forwarder you@gmail.com        # on a shared provider: your exact address
agent-autofill mail forwarders                           # list
agent-autofill mail untrust-forwarder example.com
```

A shared provider's whole domain (`gmail.com`, `outlook.com`, …) is refused: it would trust mail forwarded
by anyone. For Gmail, the exact address is matched through Gmail's forwarding envelope
(`you+caf_=…@gmail.com`). For your own Microsoft 365 domain, also turn on DKIM signing for it in Microsoft
Defender (Email authentication settings → DKIM) so forwarded mail carries a signature, not only SPF.

## 5. Forward verification emails

Forward only what agents need, so nothing else ever leaves your mailbox. The email stays in your inbox.

**Outlook / Microsoft 365** (example: Atlassian)
1. Outlook on the web → Settings → Mail → Rules → **Add new rule**.
2. Conditions (all must match):
   - **Sender address includes** `id.atlassian.com`
   - **Subject includes** `verification code` or `Verifying it's you`
3. Action: **Redirect to** your address. Use *Redirect*, not *Forward*: Forward writes a new email from
   your mailbox around the original; Redirect passes the email on.
4. Untick **Stop processing more rules**. Save. One rule per service keeps it precise.
5. Microsoft 365 blocks automatic forwarding outside the organization by default. An admin allows it
   once, only to the agent-mail domain:
   - Exchange admin center → Mail flow → **Remote domains** → Add a remote domain: name `agent-mail`,
     domain `in.example.com`, **Allow automatic forwarding** ticked (out-of-office replies: None).
   - Same page → **Default** (`*`) → Edit reply types → untick **Allow automatic forwarding**. Do this
     before the next step, so there is never a moment when mail can be forwarded anywhere.
   - Microsoft Defender → Email & collaboration → Policies & rules → Threat policies → Anti-spam →
     **Anti-spam outbound policy (Default)** → Edit protection settings → Automatic forwarding rules:
     **On - Forwarding is enabled**.

   Changes can take up to an hour. To allow only some mailboxes, use a custom outbound policy for them
   and leave the default on *Automatic - System-controlled*.

**Gmail**
1. Settings → See all settings → Forwarding and POP/IMAP → **Add a forwarding address** → your address.
2. Gmail emails a confirmation code there. Run `agent-autofill mail confirm-gmail` and enter the code it shows.
3. Leave "Forward a copy of incoming mail" **off** (that forwards everything). Create a filter instead:
   From `id.atlassian.com` and Has the words `"verification code"` → **Forward it to** your address.
   Gmail keeps the email and forwards it unchanged.

**Anything else**: any provider with a forwarding rule works; register its address with `trust-forwarder`.

## 6. Approve and use

Each sender needs the user's approval for the sites its codes go into, through the agent's
`request_authorization` dialog (`email_from: "atlassian.com"`) or ahead of time:

```bash
agent-autofill allow --email atlassian.com https://id.atlassian.com
```

The agent then triggers the email (for example by signing in) and calls `fill_email_code` with
`from: "atlassian.com"`. It waits for a trusted email, takes the newest unused code and types it in,
including into a row of one-character boxes. See the
[tool reference](https://github.com/nyo-solutions/agent-signin/blob/main/agent-autofill/docs/tools.md).

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Your mailbox gets a bounce: `550 5.7.520 Access denied, Your organization does not allow external forwarding` | Microsoft 365 blocks outside forwarding: step 5, remote domains + outbound policy (allow up to an hour). |
| `agent-autofill mail list` shows nothing | The rule didn't match (check its conditions against a real email), or the email went to junk. Nothing reaches AWS for unknown addresses; check the address in your rule. |
| `mail list` shows **UNSIGNED** and `fill_email_code` says emails were ignored | The forwarding mailbox isn't registered: `agent-autofill mail trust-forwarder <domain or address>`. |
| "no new code … arrived" but the email is listed with a code | Codes are used once; trigger a new email. Or the From domain doesn't match `from`. |
| The code isn't found in the email | The extractor handles digits after or before "code" (any common language), letter codes alone on the line after "enter the following code:", and "123 456" spacing. Open an issue with the email's wording (not the code). |
| The service didn't send a code at all | Many services only send one for an unrecognized browser or device; try a fresh browser profile. |

Logs: the function logs one line per email (message id, how many codes/links, how many verified
signatures; never addresses, subjects or codes) to CloudWatch log group `AgentMail-ReceiveLogs…`.
agent-autofill logs every lookup and fill to `~/.config/agent-autofill/audit.log`, without codes.
