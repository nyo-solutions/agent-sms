import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as budgets from "aws-cdk-lib/aws-budgets";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as nodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as ses from "aws-cdk-lib/aws-ses";
import * as actions from "aws-cdk-lib/aws-ses-actions";
import * as cr from "aws-cdk-lib/custom-resources";
import * as fs from "node:fs";
import * as path from "node:path";

export interface MailStackProps extends StackProps {
  /** Receiving domain, e.g. "in.example.com" (a subdomain, so the parent domain's own mail is untouched). */
  domain: string;
  /** Route 53 public hosted zone holding the domain, e.g. "example.com", and its id. */
  zoneName: string;
  zoneId: string;
  /** Hours a received email (raw copy and parsed record) is kept. */
  retentionHours?: number;
  /** Email for the monthly SES cost alarm (optional). */
  alertEmail?: string;
  /** Monthly SES cost that triggers the alarm, in USD. */
  budgetUsd?: number;
  /**
   * Vault URL (e.g. https://vault.example.com). When set, a function puts trusted codes into a Bitwarden
   * login's text field (agent-autofill mail bitwarden-field) and blanks it later. Its vault credentials are
   * SSM SecureString parameters under vaultParamPrefix: client_id, client_secret, password
   * (aws/setup-bitwarden-field.sh), never in this template.
   */
  vaultUrl?: string;
  vaultParamPrefix?: string;
}

/**
 * Receive-only email for agents' verification codes. SES accepts mail for the domain,
 * keeps the raw email in S3, and a function stores the codes and DKIM signers in
 * DynamoDB for addresses that exist. Nothing runs while no mail arrives.
 */
export class MailStack extends Stack {
  constructor(scope: Construct, id: string, props: MailStackProps) {
    super(scope, id, props);
    const domain = props.domain.toLowerCase();
    const retentionHours = props.retentionHours ?? 24;
    const zone = route53.HostedZone.fromHostedZoneAttributes(this, "Zone", { hostedZoneId: props.zoneId, zoneName: props.zoneName });

    // Verify the receiving domain with SES (DKIM records in the zone) and point its mail at SES.
    const identity = new ses.EmailIdentity(this, "Identity", { identity: ses.Identity.domain(domain) });
    // The names are only known at deploy time, so CDK can't see that they already end with the
    // zone: the trailing dot marks them as complete names (otherwise the zone is appended twice).
    identity.dkimRecords.forEach((r, i) => new route53.CnameRecord(this, `Dkim${i}`, { zone, recordName: `${r.name}.`, domainName: r.value }));
    new route53.MxRecord(this, "Mx", { zone, recordName: domain, values: [{ priority: 10, hostName: `inbound-smtp.${this.region}.amazonaws.com` }] });

    const bucket = new s3.Bucket(this, "Raw", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      lifecycleRules: [{ expiration: Duration.days(Math.max(1, Math.ceil(retentionHours / 24))) }],
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    // pk account = address local part; sk "account" (the address) or "m#<ms>#<id>" (an email).
    const table = new dynamodb.Table(this, "Mail", {
      tableName: "agent-mail",
      partitionKey: { name: "account", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: "expiresAt",
      removalPolicy: RemovalPolicy.RETAIN, // keeps the addresses if the stack is removed
    });

    const fn = new nodejs.NodejsFunction(this, "Receive", {
      functionName: "agent-mail-receive",
      entry: path.join(__dirname, "..", "lambda-mail", "receive.mjs"),
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: Duration.seconds(30),
      reservedConcurrentExecutions: 5, // caps cost if the domain is ever flooded
      bundling: { format: nodejs.OutputFormat.ESM, target: "node22", minify: true, banner: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
      environment: { TABLE_NAME: table.tableName, BUCKET: bucket.bucketName, PREFIX: "raw/", DOMAIN: domain, RETENTION_HOURS: String(retentionHours) },
      logGroup: new logs.LogGroup(this, "ReceiveLogs", { retention: logs.RetentionDays.TWO_WEEKS, removalPolicy: RemovalPolicy.DESTROY }),
    });
    bucket.grantRead(fn, "raw/*");
    bucket.grantDelete(fn, "raw/*");
    table.grant(fn, "dynamodb:GetItem", "dynamodb:PutItem");

    if (props.vaultUrl) {
      const prefix = props.vaultParamPrefix ?? "/agent-mail/vault";
      const schedulerRole = new iam.Role(this, "ClearSchedulerRole", { assumedBy: new iam.ServicePrincipal("scheduler.amazonaws.com") });
      // A zip like the receiver, with the Bitwarden CLI as an npm dependency (run `npm ci` in
      // lambda-bitwarden-field before deploying; the deploy workflow does).
      const bwDir = path.join(__dirname, "..", "lambda-bitwarden-field");
      if (!fs.existsSync(path.join(bwDir, "node_modules", "@bitwarden", "cli"))) {
        throw new Error("lambda-bitwarden-field/node_modules is missing: run `npm ci --omit=dev --prefix lambda-bitwarden-field` first");
      }
      const bwFn = new lambda.Function(this, "BitwardenField", {
        functionName: "agent-mail-bitwarden", // (the container version was agent-mail-bitwarden-field)
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        handler: "index.handler",
        code: lambda.Code.fromAsset(bwDir, { exclude: ["*.md", "package-lock.json"] }),
        memorySize: 1024, // bw unlock derives the vault key; more memory = more CPU
        timeout: Duration.seconds(90),
        reservedConcurrentExecutions: 1, // one vault edit at a time
        environment: { VAULT_URL: props.vaultUrl, PARAM_PREFIX: prefix, SCHEDULER_ROLE_ARN: schedulerRole.roleArn },
        logGroup: new logs.LogGroup(this, "BitwardenFieldLogs", { retention: logs.RetentionDays.TWO_WEEKS, removalPolicy: RemovalPolicy.DESTROY }),
      });
      bwFn.grantInvoke(schedulerRole);
      bwFn.grantInvoke(fn);
      fn.addEnvironment("BITWARDEN_FIELD_FN", bwFn.functionName);
      bwFn.addToRolePolicy(new iam.PolicyStatement({
        actions: ["ssm:GetParameters"],
        resources: [this.formatArn({ service: "ssm", resource: "parameter", resourceName: `${prefix.replace(/^\//, "")}/*` })],
      }));
      bwFn.addToRolePolicy(new iam.PolicyStatement({
        actions: ["scheduler:CreateSchedule"],
        resources: [this.formatArn({ service: "scheduler", resource: "schedule", resourceName: "default/agent-mail-clear-*" })],
      }));
      bwFn.addToRolePolicy(new iam.PolicyStatement({ actions: ["iam:PassRole"], resources: [schedulerRole.roleArn] }));
    }

    const ruleSet = new ses.ReceiptRuleSet(this, "Rules", { receiptRuleSetName: "agent-mail" });
    ruleSet.addRule("Receive", {
      recipients: [domain],
      scanEnabled: true, // spam and virus verdicts
      tlsPolicy: ses.TlsPolicy.OPTIONAL,
      actions: [
        new actions.S3({ bucket, objectKeyPrefix: "raw/" }),
        new actions.Lambda({ function: fn, invocationType: actions.LambdaInvocationType.EVENT }),
      ],
    });
    // A region has one active receipt rule set; make this one active (and inactive on delete).
    const activate = new cr.AwsCustomResource(this, "ActivateRules", {
      onCreate: { service: "SES", action: "setActiveReceiptRuleSet", parameters: { RuleSetName: ruleSet.receiptRuleSetName }, physicalResourceId: cr.PhysicalResourceId.of("agent-mail-active") },
      onUpdate: { service: "SES", action: "setActiveReceiptRuleSet", parameters: { RuleSetName: ruleSet.receiptRuleSetName }, physicalResourceId: cr.PhysicalResourceId.of("agent-mail-active") },
      onDelete: { service: "SES", action: "setActiveReceiptRuleSet", parameters: {} },
      policy: cr.AwsCustomResourcePolicy.fromStatements([new iam.PolicyStatement({ actions: ["ses:SetActiveReceiptRuleSet"], resources: ["*"] })]),
      installLatestAwsSdk: false,
    });
    activate.node.addDependency(ruleSet);

    if (props.alertEmail) {
      new budgets.CfnBudget(this, "SesBudget", {
        budget: {
          budgetName: "agent-mail-ses",
          budgetType: "COST",
          timeUnit: "MONTHLY",
          budgetLimit: { amount: props.budgetUsd ?? 5, unit: "USD" },
          costFilters: { Service: ["Amazon Simple Email Service"] },
        },
        notificationsWithSubscribers: [{
          notification: { notificationType: "ACTUAL", comparisonOperator: "GREATER_THAN", threshold: 100 },
          subscribers: [{ subscriptionType: "EMAIL", address: props.alertEmail }],
        }],
      });
    }

    new CfnOutput(this, "Domain", { value: domain });
    new CfnOutput(this, "TableName", { value: table.tableName });
  }
}
