// bitwarden-field: writes the latest trusted email code into a Bitwarden login's text field, and blanks it
// once the code has probably expired. Started by the receiving function (action "copy") and by a
// one-time EventBridge schedule (action "clear"). Vault credentials come from SSM Parameter Store
// (SecureString): <PARAM_PREFIX>/client_id, client_secret, password.
//
// event "copy":  { action: "copy", rules: [{ item_id, item_name, field, clear_after_minutes }], code, received_at }
// event "clear": { action: "clear", item_id, field, code_sha256 }   (the schedule never holds the code itself)
import crypto from 'node:crypto';
import { SSMClient, GetParametersCommand } from '@aws-sdk/client-ssm';
import { SchedulerClient, CreateScheduleCommand } from '@aws-sdk/client-scheduler';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fieldValue, makeVault } from './vault.mjs';

// The Bitwarden CLI ships in this zip as an npm dependency; run it with the Lambda's own Node.
const BW = [process.execPath, path.join(path.dirname(fileURLToPath(import.meta.url)), 'node_modules', '@bitwarden', 'cli', 'build', 'bw.js')];

const env = (k, d) => process.env[k] || d; // read at call time
export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

let vault;
function getVault() {
  if (vault) return vault;
  const ssm = new SSMClient({});
  vault = makeVault({
    bin: BW,
    server: env('VAULT_URL'),
    creds: async () => {
      const PARAM_PREFIX = env('PARAM_PREFIX', '/agent-mail/vault');
      const names = ['client_id', 'client_secret', 'password'].map((n) => `${PARAM_PREFIX}/${n}`);
      const r = await ssm.send(new GetParametersCommand({ Names: names, WithDecryption: true }));
      const get = (n) => r.Parameters.find((p) => p.Name === `${PARAM_PREFIX}/${n}`)?.Value;
      const c = { client_id: get('client_id'), client_secret: get('client_secret'), password: get('password') };
      if (!c.client_id || !c.client_secret || !c.password) throw new Error(`vault credentials missing in ${PARAM_PREFIX} (run aws/setup-bitwarden-field.sh)`);
      return c;
    },
  });
  return vault;
}

/** "at(2026-12-20T10:23:49)" in UTC, rounded up to the next minute. */
export function atExpression(ms) {
  const d = new Date(Math.ceil(ms / 60_000) * 60_000);
  return `at(${d.toISOString().slice(0, 19)})`;
}

export async function handle(event, { v = getVault(), scheduler = new SchedulerClient({}), selfArn, now = Date.now() } = {}) {
  if (event.action === 'copy') {
    const out = [];
    for (const r of event.rules || []) {
      const saved = await v.setField(r.item_id, r.field, event.code);
      const minutes = Number(r.clear_after_minutes ?? 10);
      const SCHEDULER_ROLE_ARN = env('SCHEDULER_ROLE_ARN');
      if (minutes > 0 && SCHEDULER_ROLE_ARN && selfArn) {
        const when = Math.max(Date.parse(event.received_at) || now, now) + minutes * 60_000;
        const hash = sha256(event.code);
        await scheduler.send(new CreateScheduleCommand({
          Name: `agent-mail-clear-${hash.slice(0, 16)}-${r.item_id.slice(0, 8)}`,
          ScheduleExpression: atExpression(when), ScheduleExpressionTimezone: 'UTC',
          FlexibleTimeWindow: { Mode: 'OFF' }, ActionAfterCompletion: 'DELETE',
          Target: { Arn: selfArn, RoleArn: SCHEDULER_ROLE_ARN, Input: JSON.stringify({ action: 'clear', item_id: r.item_id, field: r.field, code_sha256: hash }) },
        })).catch((e) => { if (e.name !== 'ConflictException') throw e; });
      }
      out.push({ item: saved.name, field: r.field, copied: true });
    }
    return out;
  }
  if (event.action === 'clear') {
    const item = await v.getItem(event.item_id);
    const current = fieldValue(item, event.field);
    if (!current || sha256(current) !== event.code_sha256) return { item: item.name, cleared: false, reason: current ? 'a newer code is there' : 'already empty' };
    await v.setField(event.item_id, event.field, '');
    return { item: item.name, cleared: true };
  }
  throw new Error(`unknown action ${event.action}`);
}

export async function handler(event, context) {
  const out = await handle(event, { selfArn: context?.invokedFunctionArn });
  console.log(JSON.stringify({ action: event.action, result: out })); // item names and outcomes only, no codes
  return out;
}
