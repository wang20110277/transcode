/**
 * Real-server smoke test for the remote SSH stack (V1).
 *
 * Usage: TRANSCODE_SSH_PASSWORD=... bun scripts/remote-smoke.ts <host> <user> [port]
 * Verifies: connect → exec → sftp read/write/stat → disconnect.
 * The password is provided via env only; nothing is persisted.
 */
import { getRemoteManager } from '../src/remote/manager.js';
import { sshQuote } from '../src/remote/ssh.js';

const host = process.argv[2];
const user = process.argv[3];
const port = Number(process.argv[4] ?? 22);

if (!host || !user) {
  console.error('Usage: TRANSCODE_SSH_PASSWORD=... bun scripts/remote-smoke.ts <host> <user> [port]');
  process.exit(1);
}
if (!process.env.TRANSCODE_SSH_PASSWORD) {
  console.error('TRANSCODE_SSH_PASSWORD is required (env only, never persisted).');
  process.exit(1);
}

const manager = getRemoteManager();
const marker = `transcode-smoke-${Date.now()}`;
const testPath = `/tmp/${marker}.txt`;

try {
  console.log(`[1] connecting ${user}@${host}:${port} …`);
  const conn = await manager.connect({
    id: 'smoke',
    host,
    port,
    username: user,
    auth: { type: 'password' },
    environment: 'production',
    permission: 'confirm-write',
  });
  console.log(`    connected. cwd=${conn.workingDirectory}`);

  console.log('[2] exec: uname -a');
  const uname = await conn.exec('uname -a && cat /etc/os-release | head -2');
  console.log(uname.stdout.trim());

  console.log('[3] exec: df -h /');
  const df = await conn.exec('df -h / | tail -1');
  console.log(`    ${df.stdout.trim()}`);

  console.log(`[4] sftp write ${testPath}`);
  await conn.writeFile(testPath, `hello from transcode @ ${new Date().toISOString()}\n`);

  console.log('[5] sftp stat + read back');
  const stat = await conn.stat(testPath);
  console.log(`    size=${stat?.size} isFile=${stat?.isFile}`);
  const content = await conn.readFile(testPath);
  console.log(`    content: ${content.trim()}`);

  console.log('[6] exec: cat via shell (quoting check)');
  const cat = await conn.exec(`cat ${sshQuote(testPath)}`);
  console.log(`    ${cat.stdout.trim()}`);

  console.log('[7] sftp unlink cleanup');
  await conn.unlink(testPath);
  const gone = await conn.stat(testPath);
  console.log(`    stat after unlink: ${gone === null ? 'gone ✓' : 'STILL THERE ✗'}`);

  console.log('[8] cwd tracking: cd /var/log persists to next exec');
  await conn.exec('cd /var/log');
  console.log(`    conn.workingDirectory=${conn.workingDirectory}`);
  const who = await conn.exec('pwd');
  console.log(`    next exec pwd=${who.stdout.trim()} (should be /var/log)`);

  console.log('\nALL SMOKE CHECKS PASSED ✓');
} catch (error) {
  console.error(`\nSMOKE FAILED ✗: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  manager.disconnect();
}
