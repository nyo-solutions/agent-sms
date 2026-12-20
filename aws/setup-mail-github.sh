#!/bin/bash
# One-time: set the ops repo settings the "Deploy agent-mail" workflow reads, so they are
# repeatable instead of typed into GitHub by hand. Run setup-github.sh first (deploy role).
# Needs: AWS credentials that can read Route 53, and `gh auth login` with access to the ops repo.
# Usage: GITHUB_REPO=your-org/agent-sms-ops MAIL_DOMAIN=in.example.com [ALERT_EMAIL=you@example.com] ./setup-mail-github.sh
#   The hosted zone is the closest parent of MAIL_DOMAIN in your Route 53 account.
set -euo pipefail
REPO=${GITHUB_REPO:?set GITHUB_REPO=owner/repo (the private ops repo)}
DOMAIN=$(echo "${MAIL_DOMAIN:?set MAIL_DOMAIN, a subdomain such as in.example.com}" | tr 'A-Z' 'a-z')
ZONE_NAME="" ZONE_ID=""
d=${DOMAIN#*.}
while :; do
  id=$(aws route53 list-hosted-zones-by-name --dns-name "$d." --max-items 1 --query "HostedZones[?Name=='$d.'].[Id, Config.PrivateZone]" --output text | awk '$2 == "False" {print $1; exit}')
  if [ -n "$id" ]; then ZONE_NAME=$d ZONE_ID=${id##*/}; break; fi
  case $d in *.*) d=${d#*.} ;; *) break ;; esac
done
[ -n "$ZONE_ID" ] || { echo "No public Route 53 hosted zone found for a parent of $DOMAIN" >&2; exit 1; }
echo "Zone: $ZONE_NAME"
gh variable set MAIL_DOMAIN --repo "$REPO" --body "$DOMAIN"
gh variable set ZONE_NAME --repo "$REPO" --body "$ZONE_NAME"
gh secret set ZONE_ID --repo "$REPO" --body "$ZONE_ID"
[ -n "${ALERT_EMAIL:-}" ] && gh secret set ALERT_EMAIL --repo "$REPO" --body "$ALERT_EMAIL"
echo "Done. Copy ops-template/.github/workflows/deploy-mail.yml into $REPO and run \"Deploy agent-mail\"."
