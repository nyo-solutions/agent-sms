#!/usr/bin/env node
import { App, Tags } from "aws-cdk-lib";
import { SmsStack } from "../lib/sms-stack";
import { GithubStack } from "../lib/github-stack";
import { MailStack } from "../lib/mail-stack";

const app = new App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: "us-east-1" };
Tags.of(app).add("project", "agent-sms");

// The webhook secret comes from the environment (the deploy workflow passes the ops repo's secret).
const webhookSecret = process.env.SMS_WEBHOOK_SECRET;
if (webhookSecret) {
  new SmsStack(app, "AgentSms", {
    env,
    description: "agent-sms: function URL that stores forwarded SMS, and the table agents read",
    webhookSecret,
    retentionDays: Number(app.node.tryGetContext("retentionDays")) || undefined,
  });
}

// Email codes: only synthesised when a receiving domain is given (the mail deploy workflow does that).
const mailDomain: string | undefined = app.node.tryGetContext("mailDomain") || process.env.MAIL_DOMAIN;
if (mailDomain) {
  const zoneName = app.node.tryGetContext("zoneName") || process.env.ZONE_NAME;
  const zoneId = app.node.tryGetContext("zoneId") || process.env.ZONE_ID;
  if (!zoneName || !zoneId) throw new Error("mail: set ZONE_NAME and ZONE_ID (the Route 53 zone holding MAIL_DOMAIN)");
  new MailStack(app, "AgentMail", {
    env,
    description: "agent-mail: receive-only email for agents' verification codes",
    domain: mailDomain, zoneName, zoneId,
    retentionHours: Number(app.node.tryGetContext("retentionHours")) || undefined,
    alertEmail: app.node.tryGetContext("alertEmail") || process.env.ALERT_EMAIL || undefined,
    vaultUrl: app.node.tryGetContext("vaultUrl") || process.env.MAIL_VAULT_URL || undefined,
  });
}

// Only synthesised when a repo is given (setup-github.sh does that).
const githubRepo: string | undefined = app.node.tryGetContext("githubRepo") || process.env.GITHUB_REPO;
if (githubRepo) {
  new GithubStack(app, "AgentSmsGithub", {
    env,
    description: "agent-sms: GitHub Actions OIDC deploy role",
    repo: githubRepo,
    subPrefix: app.node.tryGetContext("githubSubPrefix") || undefined,
    existingProviderArn: app.node.tryGetContext("oidcProviderArn") || undefined,
  });
}

if (!webhookSecret && !githubRepo && !mailDomain) {
  throw new Error("Nothing to synthesise: set SMS_WEBHOOK_SECRET (SMS deploy), MAIL_DOMAIN (mail deploy) or GITHUB_REPO (setup-github.sh)");
}
