// OpenClaw 2026.12.16 refuses legacy agent schemas until its official doctor runs.
// Run after the launcher instance lock, before Config Center or Gateway can write.
import { DatabaseSync, backup } from 'node:sqlite';
import { readdir, mkdir, copyFile, rename, open, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

const SCHEMA_VERSION = 48; // Contract of the pinned OpenClaw 2026.12.16 runtime (agent schema).
const COMPLETE_MARKER = `.uclaw-schema-v${SCHEMA_VERSION}`;

async function hasLegacySessions(state) {
  const base = join(state, 'agents');
  if (!existsSync(base)) return false;
  for (const entry of await readdir(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sessions = join(base, entry.name, 'sessions');
    if (!existsSync(sessions)) continue;
    for (const file of await readdir(sessions, { withFileTypes: true })) {
      if (file.isFile() && (file.name.endsWith('.jsonl') || file.name === 'sessions.json')) return true;
    }
  }
  return false;
}

export async function inspectAgentSchemas(state) {
  const base = join(state, 'agents');
  if (!existsSync(base)) return [];
  const schemas = [];
  for (const entry of await readdir(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(base, entry.name, 'agent', 'openclaw-agent.sqlite');
    if (!existsSync(file)) continue;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (version > SCHEMA_VERSION) throw new Error(`Saved sessions need a newer OpenClaw runtime (schema ${version}). Keep the newer release; do not downgrade.`);
      schemas.push({ file, version });
    } finally { db.close(); }
  }
  return schemas;
}

async function runDoctor(engineRoot, logFile, stateDir) {
  const dataDir = dirname(stateDir);
  const output = await open(logFile, 'a');
  try {
    await new Promise((ok, fail) => {
      const child = spawn(process.execPath, [join(engineRoot, 'app/core/node_modules/openclaw/openclaw.mjs'), 'doctor', '--fix', '--non-interactive'], {
        cwd: engineRoot, windowsHide: true, stdio: ['ignore', output.fd, output.fd],
        env: { ...process.env, OPENCLAW_HOME: dataDir, OPENCLAW_STATE_DIR: stateDir, OPENCLAW_CONFIG_PATH: join(stateDir, 'openclaw.json') },
      });
      const timer = setTimeout(() => { child.kill(); }, 10 * 60 * 1000);
      child.once('error', error => { clearTimeout(timer); fail(error); });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        if (code === 0) ok(); else fail(new Error(`Session upgrade failed (${signal || code}). See ${logFile}. Keep the backup and retry after closing other OpenClaw instances.`));
      });
    });
  } finally { await output.close(); }
}

export async function upgradeSessionSchema(engineRoot, stateDirOrDoctor = join(engineRoot, 'data/.openclaw'), doctor = runDoctor) {
  // Two roots are required in v2.5: the engine lives in the host cache, while the
  // portable state still lives on the stick. Older callers passed only the root
  // that contained both, so keep that signature working for tests/legacy callers.
  const doctorImpl = typeof stateDirOrDoctor === 'function' ? stateDirOrDoctor : doctor;
  const state = typeof stateDirOrDoctor === 'function' ? join(engineRoot, 'data/.openclaw') : stateDirOrDoctor;
  const dataDir = dirname(state);
  const marker = join(state, COMPLETE_MARKER);
  const legacy = await hasLegacySessions(state);
  const schemas = await inspectAgentSchemas(state);
  if (existsSync(marker) && !legacy && !schemas.some(item => item.version < SCHEMA_VERSION)) return { upgraded: false };
  if (!legacy && !schemas.some(item => item.version < SCHEMA_VERSION)) return { upgraded: false };
  const backupDir = join(dataDir, 'backups', 'before-core-2026.12.16-' + randomUUID());
  await mkdir(backupDir, { recursive: true });
  await copyFile(join(state, 'openclaw.json'), join(backupDir, 'openclaw.json'));
  // SQLite backup includes committed WAL pages; a plain file copy would not.
  const shared = join(state, 'state/openclaw.sqlite');
  const files = [...schemas.map(item => item.file), ...(existsSync(shared) ? [shared] : [])];
  for (const [index, file] of files.entries()) {
    const db = new DatabaseSync(file, { readOnly: true });
    const target = join(backupDir, `database-${index}.sqlite`);
    try { await backup(db, target + '.tmp'); await rename(target + '.tmp', target); }
    finally { db.close(); }
  }
  await writeFile(join(backupDir, 'manifest.json'), JSON.stringify({config:'openclaw.json',databases:files.map((file,index)=>({original:file,backup:`database-${index}.sqlite`}))}, null, 2));
  const logs = join(dataDir, 'logs');
  await mkdir(logs, { recursive: true });
  console.log(`Upgrading saved sessions for OpenClaw 2026.12.16. This can take several minutes. Backup: ${backupDir}`);
  await doctorImpl(engineRoot, join(logs, 'session-upgrade.log'), state);
  const remaining = (await inspectAgentSchemas(state)).some(item => item.version < SCHEMA_VERSION);
  if (remaining || await hasLegacySessions(state)) throw new Error('Session upgrade incomplete. See data/logs/session-upgrade.log; your pre-upgrade backup has been retained.');
  await writeFile(marker, new Date().toISOString() + '\n', 'utf8');
  return { upgraded: true, backupDir };
}

function isEntryPoint() {
  // Realpath, not the raw argv: macOS /tmp -> /private/tmp and any symlinked path
  // otherwise make the CLI print nothing, which callers read as "needs a schema
  // upgrade" and start a pointless repair.
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  try { await upgradeSessionSchema(resolve(process.argv[2]), process.argv[3] ? resolve(process.argv[3]) : undefined); }
  catch (error) { console.error('[ERROR] ' + error.message); process.exitCode = 1; }
}
