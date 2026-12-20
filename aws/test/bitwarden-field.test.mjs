import test from "node:test";
import assert from "node:assert/strict";
import { withField, fieldValue, makeVault } from "../lambda-bitwarden-field/vault.mjs";
import { handle, atExpression, sha256 } from "../lambda-bitwarden-field/index.mjs";

test("withField sets or adds a text field without touching the rest", () => {
  const item = { id: "i1", name: "Atlassian", login: { username: "u", password: "p" }, fields: [{ name: "Recovery", value: "r", type: 1 }] };
  const a = withField(item, "Latest email code", "123456");
  assert.equal(fieldValue(a, "Latest email code"), "123456");
  assert.equal(a.fields.find((f) => f.name === "Latest email code").type, 0);
  assert.equal(fieldValue(a, "Recovery"), "r");
  assert.deepEqual(a.login, item.login);
  assert.equal(fieldValue(item, "Latest email code"), "", "the original is not changed");
  assert.equal(fieldValue(withField(a, "Latest email code", ""), "Latest email code"), "");
});

test("makeVault: credentials only via environment and stdin, one unlock reused", async () => {
  const calls = [];
  const db = { i1: { id: "i1", name: "Atlassian", fields: [] } };
  const run = async (bin, args, { env, input }) => {
    calls.push({ args, env, input });
    const cmd = args.find((a) => !a.includes("/"));
    const at = (n) => args[args.indexOf(cmd) + n];
    if (cmd === "status") return JSON.stringify({ status: "unauthenticated", serverUrl: null });
    if (cmd === "unlock") return "SESSION";
    if (cmd === "get") return JSON.stringify(db[at(2)]);
    if (cmd === "encode") return Buffer.from(input).toString("base64");
    if (cmd === "edit") { db[at(2)] = JSON.parse(Buffer.from(input, "base64").toString()); return "{}"; }
    return "";
  };
  const v = makeVault({ bin: ["node", "/x/bw.js"], server: "https://vault.example", appdata: "/tmp/aa-bf-test", creds: async () => ({ client_id: "cid", client_secret: "csec-zz", password: "mp-yy" }), run });
  await v.setField("i1", "Latest email code", "777777");
  await v.setField("i1", "Latest email code", "888888");
  assert.equal(fieldValue(db.i1, "Latest email code"), "888888");
  assert.equal(calls.filter((c) => c.args.includes("unlock")).length, 1, "unlocked once");
  assert.ok(calls.every((c) => c.args[0] === "/x/bw.js"), "runs the bundled bw.js with node");
  for (const c of calls) assert.ok(!c.args.join(" ").includes("csec-zz") && !c.args.join(" ").includes("mp-yy") && !c.args.join(" ").includes("888888"), `secret in argv: ${c.args}`);
  assert.equal(calls.find((c) => c.args.includes("login")).env.BW_CLIENTSECRET, "csec-zz");
});

test("handle copy: writes the code and books a clear that holds only a hash", async () => {
  const sets = []; const schedules = [];
  const v = { setField: async (id, f, val) => { sets.push([id, f, val]); return { name: "Atlassian" }; } };
  const scheduler = { send: async (cmd) => { schedules.push(cmd.input); return {}; } };
  process.env.SCHEDULER_ROLE_ARN = "arn:aws:iam::111111111111:role/s";
  const out = await handle({ action: "copy", code: "5T8MXP", received_at: "2026-12-20T10:13:49Z", rules: [{ item_id: "item-1234abcd", item_name: "Atlassian", field: "Latest email code", clear_after_minutes: 10 }] },
    { v, scheduler, selfArn: "arn:aws:lambda:us-east-1:111111111111:function:x", now: Date.parse("2026-12-20T10:14:00Z") });
  assert.deepEqual(sets, [["item-1234abcd", "Latest email code", "5T8MXP"]]);
  assert.deepEqual(out, [{ item: "Atlassian", field: "Latest email code", copied: true }]);
  assert.equal(schedules[0].ScheduleExpression, "at(2026-12-20T10:24:00)");
  assert.ok(!JSON.stringify(schedules[0]).includes("5T8MXP"), "the schedule never holds the code");
  assert.equal(JSON.parse(schedules[0].Target.Input).code_sha256, sha256("5T8MXP"));
  assert.equal(schedules[0].ActionAfterCompletion, "DELETE");
});

test("handle clear: only blanks the field if it still holds that code", async () => {
  let value = "5T8MXP"; const sets = [];
  const v = { getItem: async () => ({ name: "Atlassian", fields: [{ name: "Latest email code", value }] }), setField: async (id, f, val) => { sets.push(val); value = val; return { name: "Atlassian" }; } };
  assert.deepEqual(await handle({ action: "clear", item_id: "i", field: "Latest email code", code_sha256: sha256("OTHER1") }, { v }), { item: "Atlassian", cleared: false, reason: "a newer code is there" });
  assert.deepEqual(await handle({ action: "clear", item_id: "i", field: "Latest email code", code_sha256: sha256("5T8MXP") }, { v }), { item: "Atlassian", cleared: true });
  assert.deepEqual(sets, [""]);
  assert.equal(atExpression(Date.parse("2026-12-20T10:23:00.000Z")), "at(2026-12-20T10:23:00)");
});
