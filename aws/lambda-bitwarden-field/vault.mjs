// A small Bitwarden / Vaultwarden client on top of the official `bw` CLI, for the bitwarden-field function.
// Secrets reach `bw` through environment variables or stdin, never its argument list.
import { execFile } from 'node:child_process';
import fs from 'node:fs';

/** Sets the custom field `name` (Text) on a Bitwarden item JSON; returns the changed copy. Pure. */
export function withField(item, name, value) {
  const out = structuredClone(item);
  out.fields = out.fields || [];
  const f = out.fields.find((x) => x.name === name);
  if (f) { f.value = value; f.type = 0; } else out.fields.push({ name, value, type: 0, linkedId: null });
  return out;
}
export const fieldValue = (item, name) => (item.fields || []).find((x) => x.name === name)?.value ?? '';

// bin: the `bw` command as [program, ...args], e.g. [process.execPath, '<dir>/node_modules/@bitwarden/cli/build/bw.js'].
export function makeVault({ bin = ['bw'], appdata = '/tmp/bw', server, creds, run = defaultRun }) {
  fs.mkdirSync(appdata, { recursive: true, mode: 0o700 });
  const base = { ...process.env, BITWARDENCLI_APPDATA_DIR: appdata, BW_NOINTERACTION: 'true', HOME: appdata };
  let session;
  const [prog, ...pre] = Array.isArray(bin) ? bin : [bin];
  const bw = (args, { env = {}, input } = {}) => run(prog, [...pre, ...args, '--nointeraction'], { env: { ...base, ...env }, input });

  async function unlock() {
    if (session) return session;
    const { client_id, client_secret, password } = await creds();
    const status = JSON.parse(await bw(['status']));
    if (status.serverUrl !== server) {
      if (status.status !== 'unauthenticated') await bw(['logout']).catch(() => {});
      await bw(['config', 'server', server]);
    }
    if (status.status === 'unauthenticated' || status.serverUrl !== server) {
      await bw(['login', '--apikey'], { env: { BW_CLIENTID: client_id, BW_CLIENTSECRET: client_secret } });
    }
    session = (await bw(['unlock', '--passwordenv', 'AGENT_MAIL_BW_PASSWORD', '--raw'], { env: { AGENT_MAIL_BW_PASSWORD: password } })).trim();
    if (!session) throw new Error('bw unlock returned no session');
    await bw(['sync'], { env: { BW_SESSION: session } });
    return session;
  }

  async function withSession(fn) {
    try {
      return await fn(await unlock());
    } catch (e) {
      session = undefined; // expired or locked: unlock once more
      return fn(await unlock());
    }
  }

  return {
    async getItem(id) {
      return withSession(async (s) => JSON.parse(await bw(['get', 'item', id], { env: { BW_SESSION: s } })));
    },
    async setField(id, name, value) {
      return withSession(async (s) => {
        await bw(['sync'], { env: { BW_SESSION: s } });
        const item = JSON.parse(await bw(['get', 'item', id], { env: { BW_SESSION: s } }));
        const encoded = (await bw(['encode'], { input: JSON.stringify(withField(item, name, value)) })).trim();
        await bw(['edit', 'item', id], { env: { BW_SESSION: s }, input: encoded });
        return { name: item.name };
      });
    },
  };
}

function defaultRun(bin, args, { env, input }) {
  return new Promise((resolve, reject) => {
    const p = execFile(bin, args, { env, maxBuffer: 16 * 1024 * 1024, timeout: 60_000 }, (err, stdout, stderr) => {
      // Never include stdout (it can hold vault data) in errors; stderr's first line is enough.
      const cmd = args.find((a) => !a.includes('/')) || args[0];
      if (err) reject(new Error(`bw ${cmd} failed: ${String(stderr || err.message).split('\n')[0]}`));
      else resolve(stdout);
    });
    if (input != null) { p.stdin.write(input); }
    p.stdin.end();
  });
}
