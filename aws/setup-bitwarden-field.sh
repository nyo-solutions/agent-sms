#!/bin/bash
# One-time: store the vault credentials the Bitwarden-field function uses (agent-autofill mail
# bitwarden-field), as SSM SecureString parameters, and point the mail deploy at the vault.
# Use a dedicated agent account (e.g. one that only sees collections shared with agents), with edit
# rights on the collection holding the logins it writes to.
# Needs: AWS credentials that can write SSM parameters; `gh auth login` if GITHUB_REPO is set.
# Usage: VAULT_URL=https://vault.example.com [GITHUB_REPO=your-org/agent-sms-ops] [PARAM_PREFIX=/agent-mail/vault] ./setup-bitwarden-field.sh
# Values are typed here (hidden) and passed to AWS through a private temporary file, never on a command line.
set -euo pipefail
export AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1
VAULT_URL=${VAULT_URL:?set VAULT_URL, e.g. https://vault.example.com}
PREFIX=${PARAM_PREFIX:-/agent-mail/vault}
command -v jq >/dev/null || { echo "jq is required" >&2; exit 1; }

echo "Vault: $VAULT_URL. The account's API key is in the web vault > Settings > Security > Keys."
read -rp "client_id: " CID; CID=$(printf '%s' "$CID" | tr -d '[:space:]')
read -rsp "client_secret (hidden): " CSEC; echo; CSEC=$(printf '%s' "$CSEC" | tr -d '[:space:]')
read -rsp "master password (hidden): " MPW; echo
[ -n "$CID" ] && [ -n "$CSEC" ] && [ -n "$MPW" ] || { echo "All three values are required." >&2; exit 1; }

TMP=$(mktemp); chmod 600 "$TMP"; trap 'rm -f "$TMP"' EXIT
put() { # name value
  jq -n --arg n "$PREFIX/$1" --arg v "$2" '{Name: $n, Value: $v, Type: "SecureString", Overwrite: true, Description: "agent-mail bitwarden-field"}' > "$TMP"
  aws ssm put-parameter --cli-input-json "file://$TMP" >/dev/null
  : > "$TMP"
  echo "stored $PREFIX/$1"
}
put client_id "$CID"; put client_secret "$CSEC"; put password "$MPW"
unset CID CSEC MPW

if [ -n "${GITHUB_REPO:-}" ]; then
  gh variable set MAIL_VAULT_URL --repo "$GITHUB_REPO" --body "$VAULT_URL"
  echo "Set MAIL_VAULT_URL in $GITHUB_REPO. Run \"Deploy agent-mail\" to add the function."
fi
