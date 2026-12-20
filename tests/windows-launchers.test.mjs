import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative, sep } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function readRepoFile(...parts) {
  return readFileSync(join(repoRoot, ...parts), 'utf8');
}

function lineOf(content, needle) {
  const lines = content.split(/\r?\n/);
  const index = lines.findIndex((line) => line.includes(needle));
  assert.notEqual(index, -1, `missing line containing: ${needle}`);
  return lines[index];
}

test('Windows-Start dependency fallback text escapes parentheses inside IF block', () => {
  const script = readRepoFile('portable', 'Windows-Start.bat');

  assert.match(
    lineOf(script, 'Falling back to npm install'),
    /\^\(USB drives may take 20\+ minutes\^\)\./,
  );
  assert.match(
    lineOf(script, 'pre-installed deps'),
    /\^\(~200 MB\^\)\./,
  );
});

test('portable Windows launchers disable OpenClaw bonjour discovery', () => {
  for (const scriptName of [
    'Windows-Start.bat',
    'Windows-Menu.bat',
    'Windows-Install.bat',
  ]) {
    const script = readRepoFile('portable', scriptName);
    assert.match(
      script,
      /OPENCLAW_DISABLE_BONJOUR=1/,
      `${scriptName} should disable bonjour discovery`,
    );
  }
});

test('portable launchers keep OpenClaw state portable and redirect only managed browser data', () => {
  const winStart = readRepoFile('portable', 'Windows-Start.bat');
  assert.match(
    winStart,
    /UCLAW_MANAGED_BROWSER_DIR" set "OPENCLAW_MANAGED_BROWSER_DIR=%%b/,
    'Windows launcher must consume the local managed browser directory',
  );
  assert.match(winStart, /set "OPENCLAW_MANAGED_BROWSER_DIR="/);
  assert.doesNotMatch(winStart, /UCLAW_RUNTIME_STATE_DIR/);

  const macStart = readRepoFile('portable', 'Mac-Start.command');
  assert.match(macStart, /UCLAW_MANAGED_BROWSER_DIR\) export OPENCLAW_MANAGED_BROWSER_DIR="\$_v"/);
  assert.match(macStart, /unset OPENCLAW_MANAGED_BROWSER_DIR/);
  assert.match(macStart, /OPENCLAW_STATE_DIR="\$STATE_DIR"/);
});

test('Mac launcher gates duplicate clicks behind the portable single-instance lock', () => {
  const macStart = readRepoFile('portable', 'Mac-Start.command');
  assert.match(macStart, /portable-instance-lock\.mjs" acquire/, 'Mac launcher must acquire the launcher lock before choosing a port');
  assert.match(macStart, /UCLAW_INSTANCE_STATUS\) INSTANCE_STATUS=/, 'Mac launcher must consume the lock status');
  assert.match(macStart, /U-Claw is already running; reusing the existing instance\./, 'second click should reuse instead of starting another gateway');
  assert.match(macStart, /portable-instance-lock\.mjs" publish/, 'selected port must be published for a second click');
  assert.match(macStart, /portable-instance-lock\.mjs" release/, 'launcher must release its lock on exit');
  assert.doesNotMatch(macStart, /gateway run --allow-unconfigured --force --port/, 'launcher must not force-kill a process on a selected port');
});

test('Windows launcher gates duplicate clicks behind the portable single-instance lock', () => {
  const winStart = readRepoFile('portable', 'Windows-Start.bat');
  assert.match(winStart, /portable-instance-lock\.mjs" acquire/, 'Windows launcher must acquire the launcher lock before choosing a port');
  assert.match(winStart, /\$q\.ParentProcessId/, 'Windows launcher must keep the batch-host cmd PID, not FOR /F\'s temporary cmd PID');
  assert.match(winStart, /"%NODE_BIN%" "%UCLAW_DIR%lib\\portable-instance-lock\.mjs" acquire [^\r\n]+> "%TEMP%\\uclaw-lock\.env" 2>nul/, 'capture goes through a temp file, not a backquoted for/f');
  assert.match(winStart, /for \/f "usebackq tokens=1,\* delims==" %%a in \("%TEMP%\\uclaw-lock\.env"\) do \(/, 'the lock result is read from that file');
  assert.match(winStart, /U-Claw is already running; reusing the existing instance\./, 'second click should reuse instead of starting another gateway');
  assert.match(winStart, /portable-instance-lock\.mjs" publish/, 'selected port must be published for a second click');
  assert.match(winStart, /portable-instance-lock\.mjs" release/, 'launcher must release its lock after the gateway exits');
  assert.doesNotMatch(winStart, /gateway run --allow-unconfigured --force --port/, 'launcher must not force-kill a process on a selected port');
  assert.match(winStart, /set "OPENCLAW_PORTABLE_RENAME_IDENTITY="/);
  assert.match(winStart, /portable-filesystem\.mjs/);
});

test('Windows startup goes directly to the WebUI with the internal wallet', () => {
  const script = readRepoFile('portable', 'Windows-Start.bat');
  assert.match(script, /lib\\prepare-wallet\.mjs/);
  assert.doesNotMatch(script, /start "" "http:\/\/127\.0\.0\.1:%CONFIG_PORT%/);
  assert.match(script, /LOADING_URL/);
  assert.match(script, /Xiapan Cloud wallet and recharge are available inside the WebUI/);
});
test('Windows launcher publishes the actually-selected gateway port to runtime.json (v2.2.1)', () => {
  // v2.2.0 bug: config-server guessed the gateway port as configServerPort + 1.
  // That guess broke whenever 18789 was already taken and the gateway fell back
  // to 18790+ -- the guess then pointed at whatever else was listening on 18789
  // on the customer's machine, so saved API keys silently never reached the
  // real gateway. The launcher must now publish its actual chosen port.
  const script = readRepoFile('portable', 'Windows-Start.bat');
  assert.match(
    script,
    /lib\\runtime-ports\.mjs" publish "%STATE_DIR%" gateway %PORT%/,
    'Windows launcher must publish the selected gateway port via runtime-ports.mjs',
  );
});

test('Windows gateway port scan does not read %PORT% inside a parenthesized block (v2.2.0 off-by-one)', () => {
  // v2.2.0's ":check_port" wrote "if %PORT% gtr 18799" inside an "if %errorlevel%==0 ( ... )"
  // block. cmd.exe substitutes %PORT% for the WHOLE block at parse time, before any
  // statement in the block runs -- so the gtr check always saw the pre-increment value
  // and the loop could probe one port past 18799. The fix moves the bound check to a
  // bare (non-parenthesized) line reached via goto, so %PORT% is read fresh each time.
  const script = readRepoFile('portable', 'Windows-Start.bat');
  const checkPortStart = script.indexOf(':check_port');
  const portSelectedLabel = script.indexOf('\n:port_selected', checkPortStart + 1);
  assert.notEqual(checkPortStart, -1);
  assert.notEqual(portSelectedLabel, -1);
  const checkPortSection = script.slice(checkPortStart, portSelectedLabel);
  assert.doesNotMatch(
    checkPortSection,
    /if %errorlevel%==0 \(/,
    'gateway port bound check must not live inside a parenthesized IF block',
  );
  assert.match(checkPortSection, /if %PORT% gtr 18799 goto :no_gateway_port/);
});

test('Windows gateway fallback does not force-open Dashboard', () => {
  const script = readRepoFile('portable', 'lib', 'wait-gateway.bat');

  assert.match(
    script,
    /:timeout[\s\S]*start "" http:\/\/127\.0\.0\.1:%CONFIG_PORT%\//,
    'wait-gateway.bat should return users to Config Center on timeout',
  );
  assert.doesNotMatch(
    script,
    /#token=uclaw/,
    'fallback should not push configured users straight into Dashboard',
  );
  assert.doesNotMatch(
    lineOf(script, ':ready') + '\n' + lineOf(script, 'exit /b 0'),
    /start ""/,
    'ready fallback should not open duplicate browser tabs',
  );
});

test('portable launchers route configured model hosts around the system proxy', () => {
  const winStart = readRepoFile('portable', 'Windows-Start.bat');
  assert.match(
    winStart,
    /resolve-no-proxy\.mjs[\s\S]*UCLAW_NO_PROXY[\s\S]*set "NO_PROXY=/,
    'Windows-Start.bat should set NO_PROXY from resolve-no-proxy.mjs',
  );

  const macStart = readRepoFile('portable', 'Mac-Start.command');
  assert.match(
    macStart,
    /resolve-no-proxy\.mjs[\s\S]*export NO_PROXY=/,
    'Mac-Start.command should export NO_PROXY from resolve-no-proxy.mjs',
  );
});

// Walk the repo instead of listing launchers by hand: Windows-Diagnose.bat shipped
// with a UTF-8 BOM for months because the old guard only knew three file names.
// Generated/installed trees are not repo content and are skipped.
function batchFiles(dir = repoRoot, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'dist') continue;
      // portable/app is the downloaded runtime (Node + OpenClaw), not repository content.
      if (dir === join(repoRoot, 'portable') && entry.name === 'app') continue;
      batchFiles(join(dir, entry.name), found);
    } else if (entry.isFile() && /\.(bat|cmd)$/i.test(entry.name)) {
      found.push(join(dir, entry.name));
    }
  }
  return found;
}

// Deprecated Electron desktop app (u-claw-app/DEPRECATED.md): not built, not
// published and not part of the portable bundle, so its legacy Chinese setup text
// is deliberately left untouched. Every *shipped* .bat must be pure ASCII.
const DEPRECATED_BATCH_FILES = new Set(['u-claw-app/setup.bat']);

test('every .bat/.cmd in the repo is BOM-free, pure ASCII and CRLF (cmd.exe mis-parses UTF-8 on GBK Windows)', () => {
  // Non-ASCII bytes in a .bat get read as GBK by Chinese Windows cmd.exe, which
  // garbles parsing ("usebackq is not a command"). Chinese UX must live in the
  // node tools' stdout (rendered fine under chcp 65001), never in the .bat itself.
  // A leading UTF-8 BOM is worse: cmd.exe then skips the whole first line, so
  // "@echo off" never runs and every command is echoed back.
  const files = batchFiles();
  const names = files.map((file) => relative(repoRoot, file).split(sep).join('/'));
  assert.ok(files.length >= 10, `expected at least 10 .bat files, walked only ${files.length}: ${names.join(', ')}`);
  for (const required of ['portable/Windows-Diagnose.bat', 'portable/OpenClaw-CLI.bat', 'portable/lib/wait-gateway.bat', 'portable/lib/bin/openclaw.cmd']) {
    assert.ok(names.includes(required), `repo-wide .bat walk missed ${required}`);
  }
  for (const allowlisted of DEPRECATED_BATCH_FILES) {
    assert.ok(names.includes(allowlisted), `stale .bat allowlist entry: ${allowlisted}`);
  }
  // Regression pin: these exact nine bytes are the fix for the BOM bug.
  const diagnose = readFileSync(join(repoRoot, 'portable', 'Windows-Diagnose.bat'));
  assert.equal(
    diagnose.subarray(0, 9).toString('latin1'),
    '@echo off',
    'Windows-Diagnose.bat must start with @echo off (a BOM here silently disables the first command)',
  );

  const problems = [];
  for (const file of files) {
    const rel = relative(repoRoot, file).split(sep).join('/');
    const bytes = readFileSync(file);
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      problems.push(`${rel}: UTF-8 BOM at offset 0`);
    }
    if (/(?<!\r)\n/.test(bytes.toString('latin1'))) {
      problems.push(`${rel}: LF-only line ending (must be CRLF)`);
    }
    if (DEPRECATED_BATCH_FILES.has(rel)) continue;
    const offending = bytes.findIndex((b) => b > 0x7f);
    if (offending !== -1) {
      const line = bytes.subarray(0, offending).toString('latin1').split('\n').length;
      problems.push(
        `${rel}: non-ASCII byte 0x${bytes[offending].toString(16)} at offset ${offending} (line ${line})`,
      );
    }
  }
  assert.deepEqual(problems, [], `batch files must be BOM-free, pure ASCII and CRLF:\n${problems.join('\n')}`);
});

test('macOS .command launchers are LF-only (CRLF breaks #!/bin/bash on macOS)', () => {
  for (const name of [
    'Mac-Start.command',
    'Mac-IntranetFix.command',
    'Mac-OpenClaw-Doctor.command',
  ]) {
    const bytes = readFileSync(join(repoRoot, 'portable', name));
    const cr = bytes.indexOf(0x0d);
    assert.equal(cr, -1, `${name} has a CR byte at offset ${cr} (must be LF-only)`);
    assert.ok(bytes.toString('utf8').startsWith('#!/bin/bash'), `${name} must start with a clean shebang`);
  }
});

test('macOS diagnostic launchers call the shared cross-platform scripts', () => {
  assert.match(readRepoFile('portable', 'Mac-IntranetFix.command'), /lib\/intranet-check\.mjs/);
  assert.match(readRepoFile('portable', 'Mac-OpenClaw-Doctor.command'), /doctor --non-interactive/);
});

test('portable menus expose a CLI terminal entry point (issue #53)', () => {
  // Windows-Menu.bat and Mac-Menu.command are the only menus most users ever
  // see (Windows-Start.bat / Mac-Start.command only open the web UI); before
  // this the standalone OpenClaw-CLI.bat / Mac-OpenClaw-CLI.command existed
  // but had no entry in either menu, so users assumed U-Claw was "web only"
  // (issue #53). Both menus must offer a way to launch them.
  const winMenu = readRepoFile('portable', 'Windows-Menu.bat');
  assert.match(winMenu, /goto :clitool/, 'Windows-Menu.bat menu choice should route to a CLI entry');
  assert.match(winMenu, /:clitool[\s\S]*OpenClaw-CLI\.bat/, 'Windows-Menu.bat should launch OpenClaw-CLI.bat');

  const macMenu = readRepoFile('portable', 'Mac-Menu.command');
  assert.match(macMenu, /do_cli/, 'Mac-Menu.command should have a CLI menu action');
  assert.match(macMenu, /Mac-OpenClaw-CLI\.command/, 'Mac-Menu.command should launch Mac-OpenClaw-CLI.command');
});

test('OpenClaw doctor launcher is read-only (no destructive repair flags)', () => {
  const bat = readRepoFile('portable', 'OpenClaw-Doctor.bat');
  assert.match(bat, /OPENCLAW_MJS%" doctor --non-interactive/);
  // Must not auto-apply repairs that could overwrite user config/state.
  assert.doesNotMatch(bat, /doctor[^\n]*--fix/);
  assert.doesNotMatch(bat, /doctor[^\n]*--repair/);
  assert.doesNotMatch(bat, /doctor[^\n]*--force/);
});

test('Windows helper launchers resolve the v2.5 host engine instead of hardcoding app/', () => {
  // v2.5 packs app/ into engine-<version>.tar.gz and extracts it to
  // %LOCALAPPDATA%\U-Claw\<slot>\engine\<version> on first start. The helper
  // launchers used to look only at <stick>\app\..., so a healthy package showed
  // "Node runtime not found" in Diagnose/Doctor/IntranetFix/CLI/Menu.
  assert.ok(existsSync(join(repoRoot, 'portable', 'lib', 'engine-env.bat')));
  const resolver = readRepoFile('portable', 'lib', 'engine-env.bat');
  assert.match(resolver, /engine-host\.ps1/);
  assert.match(resolver, /UCLAW_NODE_BIN/);
  assert.match(resolver, /UCLAW_CORE_DIR/);

  for (const name of [
    'OpenClaw-CLI.bat',
    'OpenClaw-Doctor.bat',
    'Windows-Diagnose.bat',
    'Windows-IntranetFix.bat',
    'Windows-Menu.bat',
  ]) {
    const bat = readRepoFile('portable', name);
    assert.match(
      bat,
      /call "%UCLAW_DIR%lib\\engine-env\.bat"/,
      `${name} must resolve the engine through lib/engine-env.bat`,
    );
    assert.match(bat, /%UCLAW_NODE_BIN%/, `${name} must use the resolved node`);
  }

  assert.match(readRepoFile('portable', 'OpenClaw-Doctor.bat'), /%UCLAW_OPENCLAW_MJS%/);
  const cli = readRepoFile('portable', 'OpenClaw-CLI.bat');
  assert.match(cli, /lib\\bin;/, 'CLI must put the openclaw.cmd wrapper on PATH');
  assert.match(cli, /UCLAW_OPENCLAW_MJS/, 'CLI must verify the resolved OpenClaw entry point');
  const wrapper = readRepoFile('portable', 'lib', 'bin', 'openclaw.cmd');
  assert.match(wrapper, /engine-env\.bat/);
  assert.match(wrapper, /"%UCLAW_NODE_BIN%" "%UCLAW_OPENCLAW_MJS%" %\*/);
  assert.match(
    readRepoFile('portable', 'Windows-Diagnose.bat'),
    /%UCLAW_CORE_DIR%/,
    'Diagnose must test the resolved engine core, not the removed app/ tree',
  );
  assert.match(
    readRepoFile('portable', 'Windows-Menu.bat'),
    /UCLAW_ENGINE_SOURCE/,
    'Menu must know whether the engine is pinned before offering npm updates',
  );
});

test('Open-app launcher resolves the host engine and the package-root shell', () => {
  const ps1 = readRepoFile('portable', 'lib', 'open-app.ps1');
  assert.match(ps1, /function Get-EngineNodeBin/);
  assert.match(ps1, /UCLAW_NODE_BIN/);
  assert.match(ps1, /Join-Path \$UclawRoot 'U-Claw-Shell\.exe'/);
});

// cmd.exe treats ')' as the end of an IF/FOR ( ... ) block, so an unescaped paren in
// an `echo` *inside* a block aborts parsing ("was unexpected at this time") and the
// window flash-closes. This shipped once in v2.1.10 (echo Direct-connect (NO_PROXY)).
// Track block depth structurally and flag any unescaped ( or ) in echoes inside a block.
function unescapedParenEchoesInsideBlocks(bat) {
  const offenders = [];
  let depth = 0;
  for (const raw of bat.split(/\r?\n/)) {
    const line = raw.trim();
    if (depth > 0 && /^echo\b/i.test(line)) {
      // cmd eats an unescaped ')' that sits at the END of an echo (cosmetic: the ')'
      // just disappears). The flash-exit only happens when a ')' is followed by more
      // text on the line (e.g. "(NO_PROXY): value" → ')' closes the block, ": value"
      // then errors). So: drop escaped ^), drop trailing ')'/whitespace, and flag any
      // ')' that survives (meaning it had text after it).
      let s = line.replace(/\^\)/g, '').replace(/[)\s]+$/, '');
      if (s.includes(')')) offenders.push(raw.trim());
    }
    // structural depth: ') else (' keeps depth; leading ')' closes; if/for line ending in '(' opens
    if (/^\)\s*else\b.*\($/i.test(line)) { /* same depth */ }
    else if (/^\)/.test(line)) depth = Math.max(0, depth - 1);
    if (/^\($/.test(line) || /\b(if|for)\b.*[^^]\(\s*$/i.test(line)) depth += 1;
  }
  return offenders;
}

test('Windows launchers have no unescaped parens in echoes inside IF/FOR blocks (v2.1.10 flash-exit regression)', () => {
  for (const name of [
    'Windows-Start.bat',
    'Windows-IntranetFix.bat',
    'OpenClaw-Doctor.bat',
    'Windows-Diagnose.bat',
    'Windows-Menu.bat',
    'Windows-Install.bat',
  ]) {
    const bat = readRepoFile('portable', name);
    const offenders = unescapedParenEchoesInsideBlocks(bat);
    assert.deepEqual(offenders, [], `${name} has unescaped parens in block echo(es): ${offenders.join(' | ')}`);
  }
});

test('PowerShell online installer delegates to the shared portable installer and launcher', () => {
  const script = readRepoFile('install', 'install.ps1');
  const installer = readRepoFile('portable', 'lib', 'install-portable.ps1');
  assert.match(script, /lib\/install-portable\.ps1/);
  assert.match(installer, /Windows-Start\.bat/);
  assert.doesNotMatch(script, /\$startBat = @'/);
  assert.match(
    readRepoFile('portable', 'Windows-Start.bat'),
    /set "OPENCLAW_DISABLE_BONJOUR=1"/,
    'the shared launcher should disable bonjour discovery',
  );
});

test('Electron desktop launcher disables OpenClaw bonjour discovery on Windows only', () => {
  const source = readRepoFile('u-claw-app', 'src', 'main.js');

  assert.match(
    source,
    /if\s*\(\s*process\.platform\s*===\s*['"]win32['"]\s*\)\s*{[\s\S]*?env\.OPENCLAW_DISABLE_BONJOUR\s*=\s*['"]1['"]/,
  );
  assert.doesNotMatch(
    source,
    /OPENCLAW_DISABLE_BONJOUR:\s*['"]1['"]/,
    'bonjour disable flag should not be in the unconditional env object',
  );
});

test('Windows launcher clears the package-lifecycle marker only on unstable-identity filesystems', () => {
  // v2.3.3 bug found on a real exFAT USB stick: OpenClaw's first-run
  // "package lifecycle" completion publishes files through an atomic rename whose
  // identity it verifies via inode numbers. exFAT/FAT32 report a changing or
  // missing inode, the completion fails with EIO, and OpenClaw then refuses to
  // start ("package lifecycle is incomplete ... filesystem write failed (EIO)").
  // The launcher must detect that filesystem class and clear the pending marker
  // (the release installs with --ignore-scripts and verified patches, so the
  // completion is optional), while leaving NTFS behaviour untouched.
  const script = readRepoFile('portable', 'Windows-Start.bat');
  assert.match(script, /lib\\skip-package-lifecycle\.mjs" "%CORE_DIR%"/,
    'Windows launcher must run the package-lifecycle guard before starting the gateway');
  assert.match(script, /if "%%a"=="UCLAW_LIFECYCLE" set "UCLAW_LIFECYCLE=%%b"/);
  assert.match(script, /File system: exFAT\/FAT32 - skipped dependency lifecycle completion\./,
    'the skip must be surfaced to the user instead of failing silently');
  const guard = script.indexOf('skip-package-lifecycle.mjs');
  const gateway = script.indexOf('gateway run --allow-unconfigured');
  assert.ok(guard > 0 && gateway > guard, 'guard must run before the gateway starts');
});

test('Linux/macOS launcher clears the package-lifecycle marker on exFAT too', () => {
  const macStart = readRepoFile('portable', 'Mac-Start.command');
  assert.match(macStart, /lib\/skip-package-lifecycle\.mjs" "\$CORE_DIR"/);
  assert.match(macStart, /skipped-unstable-rename-identity/);
  const guard = macStart.indexOf('skip-package-lifecycle.mjs');
  const gateway = macStart.indexOf('"$OPENCLAW_MJS" gateway run');
  assert.ok(guard > 0 && gateway > guard, 'guard must run before the gateway starts');
});
