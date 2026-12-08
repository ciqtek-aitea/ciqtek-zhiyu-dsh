#!/usr/bin/env node
import { HostStore } from './store.mjs';

const args = process.argv.slice(2);
const cmd = args[0];

function flag(name, fallback = '') {
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const idx = args.indexOf(`--${name}`);
  if (idx !== -1 && args[idx + 1]) return args[idx + 1];
  return fallback;
}

const dbPath = flag('db', process.env.GATEWAY_DB_PATH || './data/hosts.sqlite');
const store = new HostStore(dbPath);

try {
  if (cmd === 'issue') {
    const hostId = flag('host-id');
    const label = flag('label', hostId);
    const issued = store.issue({ hostId, label });
    console.log(JSON.stringify({
      ok: true,
      hostId: issued.hostId,
      label: issued.label,
      hostSecret: issued.secret,
      note: 'Save hostSecret securely; it is stored only as a scrypt hash and will not be shown again.',
    }, null, 2));
  } else if (cmd === 'revoke') {
    const hostId = flag('host-id');
    const changed = store.revoke(hostId);
    console.log(JSON.stringify({ ok: changed, hostId, status: changed ? 'revoked' : 'not_found' }));
    if (!changed) process.exitCode = 1;
  } else if (cmd === 'enable') {
    const hostId = flag('host-id');
    const changed = store.enable(hostId);
    console.log(JSON.stringify({ ok: changed, hostId, status: changed ? 'enabled' : 'not_found' }));
    if (!changed) process.exitCode = 1;
  } else if (cmd === 'list') {
    console.log(JSON.stringify({ ok: true, hosts: store.list() }, null, 2));
  } else {
    console.error('Usage: node src/cli.mjs <issue|revoke|enable|list> [--host-id <id>] [--label <name>] [--db <path>]');
    process.exitCode = 1;
  }
} finally {
  store.close();
}
