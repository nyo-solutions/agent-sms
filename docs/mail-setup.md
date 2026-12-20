# Email codes: setup

`AgentMail` receives verification emails for agents on a subdomain you own. Deploy it once, then
each user creates an address and forwards verification emails to it.

## 1. Deploy (once)

Prerequisites: the ops repo and deploy role from [`ops-template/README.md`](../ops-template/README.md),
and a public Route 53 hosted zone for the parent domain.

1. Re-run `aws/setup-github.sh` once so the deploy role may read the new stack's outputs.
2. Set the ops repo settings (no hand-typed values):
   ```bash
   GITHUB_REPO=your-org/agent-sms-ops MAIL_DOMAIN=in.example.com ALERT_EMAIL=you@example.com aws/setup-mail-github.sh
   ```
   `MAIL_DOMAIN` should be a subdomain nothing else uses: its MX record points at SES, and your main
   domain's mail is untouched. `ALERT_EMAIL` (optional) gets the monthly SES cost alarm.
3. Copy [`ops-template/.github/workflows/deploy-mail.yml`](../ops-template/.github/workflows/deploy-mail.yml)
   into the ops repo and run **Deploy agent-mail**.

A region has one active SES receipt rule set. The stack makes its own `agent-mail` set active; if you
already receive mail with SES in us-east-1, merge the rules first.

## 2. An address per user

In agent-autofill's `~/.config/agent-autofill/policy.yaml`:

```yaml
mail:
  domain: in.example.com
  # region: us-east-1      # default
  # profile: default       # AWS profile allowed to read/write the agent-mail table
```

```bash
agent-autofill mail create --label noy     # prints the address and forwarding steps
agent-autofill mail setup                  # the steps again
agent-autofill mail list                   # recent mail: sender, signed or not, codes masked
```

## 3. Forward verification emails

**Gmail**
1. Settings → See all settings → Forwarding and POP/IMAP → Add a forwarding address → your address.
2. Gmail sends a confirmation code to it. Run `agent-autofill mail confirm-gmail` and enter the code it shows.
3. A Gmail filter's "Forward it to" keeps the original sender (like Outlook's Redirect) and leaves the email in
   Gmail. Leave "Forward a copy of incoming mail" off (that forwards everything). Create a filter instead:
   From `atlassian.com OR id.atlassian.com` (the services you want), or Has the words
   `"verification code"`, then **Forward it to** your address.

**Outlook / Microsoft 365**
1. Settings → Mail → Rules → Add new rule: condition **Subject includes** (for example `code`, `verif`, `OTP`,
   `one-time`, `passcode`, `sign in`), action **Redirect to** your address. Use *Redirect*, not *Forward*:
   Forward sends a new email from your mailbox, so the original sender's DKIM signature is lost and the code is
   ignored; Redirect passes the original on unchanged. The email stays in your inbox either way. Untick
   "Stop processing more rules" if you have other rules.
2. Microsoft 365 blocks forwarding outside the organization by default. To allow it only to the agent-mail
   domain (an admin, once per organization; changes can take up to an hour):
   - Exchange admin center → Mail flow → Remote domains → **Add a remote domain**: your receiving domain
     (e.g. `in.example.com`), with *Allow automatic forwarding* ticked.
   - Same page → **Default** (`*`) → Edit reply types → untick *Allow automatic forwarding*. Do this before the
     next step, so there is never a moment when mail can be forwarded anywhere.
   - Microsoft Defender → Threat policies → Anti-spam → **Anti-spam outbound policy (Default)** → Edit protection
     settings → Automatic forwarding rules: **On - Forwarding is enabled**.
   Until then the redirect bounces with "550 5.7.520 Access denied, your organization does not allow external
   forwarding". To allow only some mailboxes instead, create a custom outbound policy for them and leave the
   default on "Automatic - System-controlled"

**Anything else:** any provider with a forwarding rule works. You can also enter the address directly in
sign-up forms.

## 4. Approve and use

The agent asks with `request_authorization` (`email_from: "atlassian.com"`, `origins: ["https://id.atlassian.com"]`),
or you approve ahead of time:

```bash
agent-autofill allow --email atlassian.com https://id.atlassian.com
```

Then, after the site sends the code, the agent calls `fill_email_code` with `from: "atlassian.com"`. It waits
for the email, checks atlassian.com signed it, and types the code into the page.
