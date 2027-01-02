'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { execFileSync, spawn } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const BRIDGE_PATH = path.join(REPO_ROOT, 'hud', 'main_bridge.js');
const SETUP_PATH = path.join(REPO_ROOT, 'setup.cjs');
const PATCHER_PATH = path.join(REPO_ROOT, 'src', 'asar_patcher.js');

const { readAsarLayout, patchAsarArchive } = require(PATCHER_PATH);
const { trySwapStagedAsar, parseInstallDirArg, parseCliArgs } = require(SETUP_PATH);

function makeBridgeHarness(fakeHome, { fsOverride = null, dialogImpl = null, platform = process.platform, killImpl = null } = {}) {
  const bridgeCode = fs.readFileSync(BRIDGE_PATH, 'utf8');
  const handlers = new Map();
  const fakeFrame = { url: 'vscode-file://vscode-app/c:/app/index.html', parent: null };
  const fakeSender = { mainFrame: fakeFrame };
  const fakeWin = { isDestroyed: () => false, webContents: fakeSender };
  const trustedEvent = { sender: fakeSender, senderFrame: fakeFrame };

  const fakeElectron = {
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    dialog: { showOpenDialog: dialogImpl || (async () => ({ canceled: true, filePaths: [] })) },
    BrowserWindow: { fromWebContents: (wc) => (wc === fakeSender ? fakeWin : null) },
    shell: {}
  };

  const fakeOs = Object.create(os);
  fakeOs.homedir = () => fakeHome;

  const fakeProcess = {
    platform,
    pid: process.pid,
    env: { ...process.env, TEMP: path.join(fakeHome, 'tmp'), TMP: path.join(fakeHome, 'tmp') },
    version: process.version,
    kill: killImpl || ((pid, sig) => process.kill(pid, sig))
  };

  const sandbox = {
    globalThis: {},
    console: { error: () => {}, warn: () => {}, log: () => {} },
    process: fakeProcess,
    Buffer,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Promise,
    setTimeout,
    clearTimeout,
    require: (id) => {
      if (id === 'electron') return fakeElectron;
      if (id === 'os') return fakeOs;
      if (id === 'fs' && fsOverride) return fsOverride;
      return require(id);
    }
  };

  vm.runInNewContext(bridgeCode, sandbox, { filename: 'main_bridge.js' });
  const pluginDir = path.join(fakeHome, '.gemini', 'config', 'plugins', 'gemini-neko-cockpit');
  const prefsPath = path.join(pluginDir, 'hud_prefs.json');
  const customAssetsDir = path.join(pluginDir, 'assets', 'custom');
  const runtimePtrPath = path.join(pluginDir, 'runtime_server.json');

  return {
    handlers,
    trustedEvent,
    fakeSender,
    fakeFrame,
    pluginDir,
    prefsPath,
    customAssetsDir,
    runtimePtrPath
  };
}

function buildMinimalAsar(destPath, filesMap) {
  const root = { files: {} };
  const chunks = [];
  let offset = 0;
  for (const [relPath, content] of Object.entries(filesMap)) {
    const parts = relPath.split('/');
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      if (!cur.files[seg]) cur.files[seg] = { files: {} };
      cur = cur.files[seg];
    }
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    cur.files[parts[parts.length - 1]] = { size: buf.length, offset: String(offset) };
    chunks.push(buf);
    offset += buf.length;
  }
  const jsonBuf = Buffer.from(JSON.stringify(root), 'utf8');
  const alignedJsonSize = Math.ceil(jsonBuf.length / 4) * 4;
  const headerSize2 = 4 + alignedJsonSize;
  const headerSize = 4 + headerSize2;
  const pre = Buffer.alloc(16 + alignedJsonSize);
  pre.writeUInt32LE(4, 0);
  pre.writeUInt32LE(headerSize, 4);
  pre.writeUInt32LE(headerSize2, 8);
  pre.writeUInt32LE(jsonBuf.length, 12);
  jsonBuf.copy(pre, 16);
  fs.writeFileSync(destPath, Buffer.concat([pre, ...chunks]));
}

describe('security hardening negtests', () => {
  it('P0-1: blocks path traversal, sibling prefix, and symlink escapes in save-prefs, get-boot, and reset-frames', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-sec-assets-'));
    try {
      const fakeHome = path.join(tmpRoot, 'home');
      const h = makeBridgeHarness(fakeHome);
      fs.mkdirSync(h.customAssetsDir, { recursive: true });
      fs.mkdirSync(path.join(h.pluginDir, 'assets', 'frames'), { recursive: true });

      // Outside canary files (parent traversal and sibling prefix)
      const parentCanaryImg = path.join(h.pluginDir, 'canary.png');
      const siblingDir = `${h.customAssetsDir}-evil`;
      fs.mkdirSync(siblingDir, { recursive: true });
      const siblingCanaryImg = path.join(siblingDir, 'idle.png');
      const siblingCanaryAudio = path.join(siblingDir, 'sound.wav');
      const traversalImg = path.join(h.customAssetsDir, '..', '..', 'canary.png');
      const badExtFile = path.join(h.customAssetsDir, 'not-image.txt');

      fs.writeFileSync(parentCanaryImg, Buffer.from('PNG_CANARY_PARENT'));
      fs.writeFileSync(siblingCanaryImg, Buffer.from('PNG_CANARY_SIBLING'));
      fs.writeFileSync(siblingCanaryAudio, Buffer.from('WAV_CANARY_SIBLING'));
      fs.writeFileSync(badExtFile, Buffer.from('TXT_CANARY'));

      // Optional symlink escape test (may fail without privilege on some Windows configs)
      let symlinkImg = '';
      try {
        const candidateLink = path.join(h.customAssetsDir, 'link_idle.png');
        fs.symlinkSync(parentCanaryImg, candidateLink, 'file');
        symlinkImg = candidateLink;
      } catch {}

      // Legitimate file inside CUSTOM_ASSETS_DIR should still be allowed
      const validImg = path.join(h.customAssetsDir, 'eat.png');
      fs.writeFileSync(validImg, Buffer.from('VALID_EAT_PNG'));

      // Write tampered prefs directly to disk to test get-boot and reset-frames
      fs.writeFileSync(
        h.prefsPath,
        JSON.stringify({
          prefsVersion: 2,
          customAudioPath: siblingCanaryAudio,
          customFrames: {
            idle: siblingCanaryImg,
            eat: validImg,
            grin: traversalImg,
            xd: symlinkImg || badExtFile
          }
        }, null, 2),
        'utf8'
      );

      // 1) save-prefs rejects unsafe paths
      for (const badPath of [siblingCanaryImg, traversalImg, badExtFile, ...(symlinkImg ? [symlinkImg] : [])]) {
        const saveRes = await h.handlers.get('neko-hud:save-prefs')(h.trustedEvent, {
          customFrames: { idle: badPath }
        });
        assert.equal(saveRes.ok, false, `save-prefs should reject frame path: ${badPath}`);
      }
      const badAudioRes = await h.handlers.get('neko-hud:save-prefs')(h.trustedEvent, {
        customAudioPath: siblingCanaryAudio
      });
      assert.equal(badAudioRes.ok, false);

      // 2) get-boot refuses to read external / sibling / traversal / symlink / bad-ext assets
      const boot = await h.handlers.get('neko-hud:get-boot')(h.trustedEvent);
      assert.equal(boot.ok, true);
      assert.equal(boot.customAudio, null);
      assert.equal(boot.frames.idle, undefined);
      assert.equal(boot.frames.grin, undefined);
      assert.equal(boot.frames.xd, undefined);
      assert.equal(boot.frames.eat, `data:image/png;base64,${Buffer.from('VALID_EAT_PNG').toString('base64')}`);

      // Re-write tampered prefs before reset-frames to prove raw prefs traversal cannot delete external files
      fs.writeFileSync(
        h.prefsPath,
        JSON.stringify({
          prefsVersion: 2,
          customAudioPath: siblingCanaryAudio,
          customFrames: {
            idle: siblingCanaryImg,
            eat: validImg,
            grin: traversalImg,
            xd: symlinkImg || badExtFile
          }
        }, null, 2),
        'utf8'
      );

      // 3) reset-frames deletes ONLY valid file inside CUSTOM_ASSETS_DIR; external canaries survive
      const resetRes = await h.handlers.get('neko-hud:reset-frames')(h.trustedEvent, '');
      assert.equal(resetRes.ok, true);
      assert.equal(fs.existsSync(parentCanaryImg), true);
      assert.equal(fs.existsSync(siblingCanaryImg), true);
      assert.equal(fs.existsSync(siblingCanaryAudio), true);
      assert.equal(fs.existsSync(badExtFile), true);
      if (symlinkImg) assert.equal(fs.existsSync(symlinkImg), true);
      assert.equal(fs.existsSync(validImg), false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('P0-1: rejects untrusted senderFrame across all registered ipcMain.handle channels', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-sec-ipc-'));
    try {
      const h = makeBridgeHarness(path.join(tmpRoot, 'home'));
      const evilEvents = [
        {},
        { sender: h.fakeSender, senderFrame: null },
        { sender: h.fakeSender, senderFrame: { url: 'https://evil.example.com/', parent: null } },
        { sender: h.fakeSender, senderFrame: { url: 'http://127.0.0.1.evil.com:8080/', parent: null } },
        { sender: h.fakeSender, senderFrame: { url: 'file:///app/index.html', parent: {} } },
        { sender: {}, senderFrame: h.fakeFrame },
        { sender: h.fakeSender, senderFrame: { url: 'data:text/html,hi', parent: null } }
      ];
      assert.ok(h.handlers.size >= 9);
      for (const [channel, fn] of h.handlers.entries()) {
        for (const ev of evilEvents) {
          const res = await fn(ev);
          assert.equal(res && res.ok, false, `${channel} should reject untrusted event`);
          assert.match(String(res && res.error), /Untrusted/i);
        }
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('P1-3: rejects non-loopback host and invalid port in findSidecarServerInfo and omits ?token= query param', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-sec-sidecar-'));
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push({ url: req.url, tokenHeader: req.headers['x-sidecar-token'] });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, conversations: [], conv: null }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const livePort = server.address().port;
    try {
      const fakeHome = path.join(tmpRoot, 'home');
      const h = makeBridgeHarness(fakeHome);
      fs.mkdirSync(h.pluginDir, { recursive: true });

      const badInfos = [
        { host: '0.0.0.0', port: livePort, token: 'secret', pid: process.pid },
        { host: '192.168.1.10', port: livePort, token: 'secret', pid: process.pid },
        { host: 'evil.example.com', port: livePort, token: 'secret', pid: process.pid },
        { host: 'localhost', port: livePort, token: 'secret', pid: process.pid },
        { host: '127.0.0.1', port: 0, token: 'secret', pid: process.pid },
        { host: '127.0.0.1', port: 65536, token: 'secret', pid: process.pid },
        { host: '127.0.0.1', port: 1234.5, token: 'secret', pid: process.pid },
        { host: '127.0.0.1', port: String(livePort), token: 'secret', pid: process.pid }
      ];
      for (const bad of badInfos) {
        fs.writeFileSync(h.runtimePtrPath, JSON.stringify(bad), 'utf8');
        const boot = await h.handlers.get('neko-hud:get-boot')(h.trustedEvent);
        assert.equal(boot.sidecarInfo, null, `Should reject sidecar info: ${JSON.stringify(bad)}`);
      }

      // Valid loopback info works and sends X-Sidecar-Token header only (never ?token= in URL)
      const secretTok = 'top-secret-header-only';
      fs.writeFileSync(
        h.runtimePtrPath,
        JSON.stringify({ host: '127.0.0.1', port: livePort, token: secretTok, pid: process.pid }),
        'utf8'
      );
      const bootOk = await h.handlers.get('neko-hud:get-boot')(h.trustedEvent);
      assert.equal(bootOk.sidecarInfo.host, '127.0.0.1');
      assert.equal(bootOk.sidecarInfo.port, livePort);

      await h.handlers.get('neko-hud:get-state')(h.trustedEvent, '11111111-1111-4111-8111-111111111111', 'turn-end');
      await h.handlers.get('neko-hud:get-breakdown')(h.trustedEvent, '11111111-1111-4111-8111-111111111111');
      await h.handlers.get('neko-hud:list-conversations')(h.trustedEvent);

      assert.ok(seen.length >= 4);
      for (const entry of seen) {
        assert.equal(entry.url.includes('token='), false, `URL leaked token: ${entry.url}`);
        assert.equal(entry.tokenHeader, secretTok);
      }

      // Valid IPv6 loopback host ::1 accepted
      fs.writeFileSync(
        h.runtimePtrPath,
        JSON.stringify({ host: '::1', port: livePort, token: secretTok, pid: process.pid }),
        'utf8'
      );
      const bootV6 = await h.handlers.get('neko-hud:get-boot')(h.trustedEvent);
      assert.equal(bootV6.sidecarInfo.host, '::1');
      assert.equal(bootV6.sidecarInfo.port, livePort);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('P1-9 / P2-11: enforces 4MB HTTP cap, cleans savePrefs tmp on failure, and keeps old frame if pick-frame copy fails', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-sec-limits-'));
    let serverSentChunks = 0;
    let serverEndedNormally = false;
    let serverClosed = false;
    let resolveServerClosed;
    const serverClosedPromise = new Promise((r) => { resolveServerClosed = r; });
    const bigServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' });
      const chunk = Buffer.alloc(256 * 1024, 'a');
      let stopped = false;
      res.on('close', () => {
        serverClosed = true;
        stopped = true;
        resolveServerClosed();
      });
      const pump = () => {
        if (stopped) return;
        if (serverSentChunks >= 32) {
          serverEndedNormally = true;
          res.end();
          return;
        }
        serverSentChunks += 1;
        res.write(chunk, () => setTimeout(pump, 2));
      };
      pump();
    });
    await new Promise((resolve) => bigServer.listen(0, '127.0.0.1', resolve));
    const bigPort = bigServer.address().port;
    try {
      const fakeHome = path.join(tmpRoot, 'home');

      // 1) Over-4MB chunked sidecar response is destroyed mid-stream and falls back without crashing
      const hBig = makeBridgeHarness(fakeHome);
      fs.mkdirSync(hBig.pluginDir, { recursive: true });
      fs.writeFileSync(
        hBig.runtimePtrPath,
        JSON.stringify({ host: '127.0.0.1', port: bigPort, pid: process.pid }),
        'utf8'
      );
      const listRes = await hBig.handlers.get('neko-hud:list-conversations')(hBig.trustedEvent);
      await Promise.race([serverClosedPromise, new Promise((r) => setTimeout(r, 500))]);
      assert.equal(listRes.length, 0);
      assert.equal(serverClosed, true);
      assert.equal(serverEndedNormally, false, `Expected stream to abort before finishing 8MB, sent ${serverSentChunks} chunks`);

      // 2) savePrefs cleans up tmp file and returns explicit failure on rename/copy error
      let createdTmpPath = '';
      const failingFs = Object.assign(Object.create(fs), {
        writeFileSync(filePath, data, enc) {
          if (String(filePath).includes('.tmp.')) createdTmpPath = String(filePath);
          return fs.writeFileSync(filePath, data, enc);
        },
        renameSync() {
          throw new Error('simulated rename failure');
        },
        copyFileSync() {
          throw new Error('simulated copy failure');
        }
      });
      const hFail = makeBridgeHarness(fakeHome, { fsOverride: failingFs });
      const failSave = await hFail.handlers.get('neko-hud:save-prefs')(hFail.trustedEvent, { patCount: 7 });
      assert.equal(failSave.ok, false);
      assert.match(String(failSave.error), /simulated/);
      assert.ok(createdTmpPath);
      assert.equal(fs.existsSync(createdTmpPath), false);

      // 3) pick-frame keeps existing old image when copying new frame fails
      const srcBad = path.join(tmpRoot, 'new_bad.webp');
      fs.writeFileSync(srcBad, Buffer.from('NEW_BAD_WEBP'));
      const failCopyFs = Object.assign(Object.create(fs), {
        copyFileSync() {
          throw new Error('simulated frame copy failure');
        }
      });
      const hFrame = makeBridgeHarness(fakeHome, {
        fsOverride: failCopyFs,
        dialogImpl: async () => ({ canceled: false, filePaths: [srcBad] })
      });
      fs.mkdirSync(hFrame.customAssetsDir, { recursive: true });
      const oldFramePath = path.join(hFrame.customAssetsDir, 'idle.png');
      fs.writeFileSync(oldFramePath, Buffer.from('OLD_GOOD_PNG'));
      const pickRes = await hFrame.handlers.get('neko-hud:pick-frame')(hFrame.trustedEvent, 'idle');
      assert.equal(pickRes.ok, false);
      assert.equal(fs.existsSync(oldFramePath), true);
      assert.deepEqual(fs.readFileSync(oldFramePath), Buffer.from('OLD_GOOD_PNG'));
    } finally {
      await new Promise((resolve) => bigServer.close(resolve));
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('P2-13: setup.cjs fails non-zero on missing or invalid --install-dir without falling back', () => {
    const missingDir = 'C:\\__no_such_dir__';
    let failed = false;
    try {
      execFileSync(process.execPath, [SETUP_PATH, '--check', '--install-dir', missingDir], {
        stdio: 'pipe',
        encoding: 'utf8'
      });
    } catch (err) {
      failed = true;
      assert.notEqual(err.status, 0);
      assert.match(String(err.stderr), /Invalid --install-dir/);
    }
    assert.equal(failed, true);

    assert.equal(parseInstallDirArg(['--check', '--install-dir']).error.length > 0, true);
    assert.equal(parseInstallDirArg(['--check', '--install-dir', '--doctor']).error.length > 0, true);
    assert.equal(parseInstallDirArg(['--check', '--install-dir=']).error.length > 0, true);
    assert.equal(parseInstallDirArg(['--check', '--install-dir=   ']).error.length > 0, true);
    assert.equal(parseInstallDirArg(['--check', '--install-dir=-h']).error.length > 0, true);
    assert.equal(parseInstallDirArg(['--check', '--install-dir=--doctor']).error.length > 0, true);
    assert.equal(parseInstallDirArg(['--check', '--install-dir', 'D:\\valid']).value, 'D:\\valid');
    assert.equal(parseInstallDirArg(['--install-dir=D:\\valid']).value, 'D:\\valid');
    assert.equal(parseInstallDirArg(['--install-dir', 'D:\\a', '--install-dir=D:\\b']).error, 'Duplicate --install-dir option');

    let missingArgFailed = false;
    try {
      execFileSync(process.execPath, [SETUP_PATH, '--check', '--install-dir'], {
        stdio: 'pipe',
        encoding: 'utf8'
      });
    } catch (err) {
      missingArgFailed = true;
      assert.notEqual(err.status, 0);
      assert.match(String(err.stderr), /Missing path argument/);
    }
    assert.equal(missingArgFailed, true);
  });

  it('CLI hardening: supports --help/-h and rejects unknown flags, positional args, and bad combos without modifying files', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-sec-cli-'));
    try {
      const fakeConfigDir = path.join(tmpRoot, 'cfg');
      const fakeResourcesDir = path.join(tmpRoot, 'resources');
      fs.mkdirSync(fakeConfigDir, { recursive: true });
      fs.mkdirSync(fakeResourcesDir, { recursive: true });
      const fakeAsarPath = path.join(fakeResourcesDir, 'app.asar');
      buildMinimalAsar(fakeAsarPath, {
        'dist/main.js': 'console.log("main");\n',
        'dist/preload.js': 'console.log("preload");\n'
      });
      const beforeAsar = fs.readFileSync(fakeAsarPath);
      const env = { ...process.env, ANTIGRAVITY_CONFIG_DIR: fakeConfigDir };

      // Positive cases: --help and -h print usage and exit 0 without touching fake dirs
      for (const flag of ['--help', '-h']) {
        const out = execFileSync(process.execPath, [SETUP_PATH, flag], {
          env,
          stdio: 'pipe',
          encoding: 'utf8'
        });
        assert.match(out, /Usage: node setup\.cjs/);
        assert.match(out, /--check/);
        assert.match(out, /--install-dir/);
        assert.match(out, /--uninstall/);
        assert.match(out, /--apply-staged/);
        assert.match(out, /--sidecar-only/);
      }

      // --help with explicit temp --install-dir also exits 0 without touching fake app.asar
      const helpWithDir = execFileSync(process.execPath, [SETUP_PATH, '--install-dir', fakeResourcesDir, '--help'], {
        env,
        stdio: 'pipe',
        encoding: 'utf8'
      });
      assert.match(helpWithDir, /Usage: node setup\.cjs/);

      // Negative cases (negtests): unknown flags, short flags, positional args, conflicts, invalid combos
      const badCases = [
        { args: ['--bogus-flag-xyz', '--install-dir', fakeResourcesDir], pattern: /Unknown option: --bogus-flag-xyz/ },
        { args: ['-z', '--install-dir', fakeResourcesDir], pattern: /Unknown option: -z/ },
        { args: ['--install-dir', fakeResourcesDir, 'unexpected-positional'], pattern: /Unexpected argument: unexpected-positional/ },
        { args: ['--install-dir', '-h'], pattern: /Missing path argument for --install-dir/ },
        { args: ['--install-dir=-h'], pattern: /Missing path argument for --install-dir/ },
        { args: ['--install-dir=--check'], pattern: /Missing path argument for --install-dir/ },
        { args: ['--install-dir='], pattern: /Missing path argument for --install-dir/ },
        { args: ['--install-dir=   '], pattern: /Missing path argument for --install-dir/ },
        { args: ['--install-dir= -h'], pattern: /Missing path argument for --install-dir/ },
        { args: ['--check', '--uninstall', '--install-dir', fakeResourcesDir], pattern: /Conflicting mode options/ },
        { args: ['--json', '--install-dir', fakeResourcesDir], pattern: /Option --json is only supported with --doctor/ },
        { args: ['--sidecar-only', '--check', '--install-dir', fakeResourcesDir], pattern: /Option --sidecar-only cannot be combined/ },
        { args: ['--sidecar-only', '--kill', '--install-dir', fakeResourcesDir], pattern: /Options --kill\/--relaunch cannot be combined with --sidecar-only/ },
        { args: ['--sidecar-only', '--relaunch', '--install-dir', fakeResourcesDir], pattern: /Options --kill\/--relaunch cannot be combined with --sidecar-only/ },
        { args: ['--sidecar-only', '--kill', '--relaunch', '--install-dir', fakeResourcesDir], pattern: /Options --kill\/--relaunch cannot be combined with --sidecar-only/ },
        { args: ['--check', '--kill', '--install-dir', fakeResourcesDir], pattern: /Options --kill\/--relaunch cannot be combined/ },
        { args: ['--install-dir', fakeResourcesDir, '--install-dir', fakeResourcesDir], pattern: /Duplicate --install-dir option/ }
      ];

      for (const tc of badCases) {
        let failed = false;
        try {
          execFileSync(process.execPath, [SETUP_PATH, ...tc.args], {
            env,
            stdio: 'pipe',
            encoding: 'utf8'
          });
        } catch (err) {
          failed = true;
          assert.notEqual(err.status, 0, `Expected non-zero exit for ${tc.args.join(' ')}`);
          assert.match(String(err.stderr), tc.pattern, `Unexpected stderr for ${tc.args.join(' ')}`);
        }
        assert.equal(failed, true, `Expected failure for ${tc.args.join(' ')}`);
      }

      // Prove zero side effects: fake config dir stays empty and fake app.asar is byte-identical
      assert.deepEqual(fs.readdirSync(fakeConfigDir), []);
      assert.deepEqual(fs.readdirSync(fakeResourcesDir), ['app.asar']);
      assert.deepEqual(fs.readFileSync(fakeAsarPath), beforeAsar);

      // Pure parser unit checks for valid combinations
      assert.equal(parseCliArgs([]).error, '');
      assert.equal(parseCliArgs(['--sidecar-only']).sidecarOnly, true);
      assert.equal(parseCliArgs(['--kill', '--relaunch']).relaunch, true);
      assert.equal(parseCliArgs(['--doctor', '--json']).json, true);
      assert.equal(parseCliArgs(['--uninstall', '--kill', '--relaunch']).uninstall, true);
      assert.equal(parseCliArgs(['--apply-staged', '--kill', '--relaunch']).applyStaged, true);
      assert.equal(parseCliArgs(['--install-dir=D:\\custom\\res', '--check']).installDir.value, 'D:\\custom\\res');
      assert.equal(parseCliArgs(['--help']).help, true);
      assert.equal(parseCliArgs(['-h']).help, true);
      assert.match(parseCliArgs(['--install-dir', '--help']).error, /Missing path argument/);
      assert.match(parseCliArgs(['--install-dir=-h']).error, /Missing path argument/);
      assert.match(parseCliArgs(['--install-dir=--check']).error, /Missing path argument/);
      assert.match(parseCliArgs(['--install-dir=']).error, /Missing path argument/);
      assert.match(parseCliArgs(['--install-dir=   ']).error, /Missing path argument/);
      assert.match(parseCliArgs(['--sidecar-only', '--kill']).error, /--kill\/--relaunch.*--sidecar-only/);
      assert.match(parseCliArgs(['--sidecar-only', '--relaunch']).error, /--kill\/--relaunch.*--sidecar-only/);
      assert.equal(parseCliArgs(['--install-dir', 'a', '--install-dir=b']).error, 'Duplicate --install-dir option');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('P2-14: asar_patcher rejects tampered headerSize2 and writes atomically without leftover tmp files', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-sec-asar-'));
    try {
      const srcAsar = path.join(tmpRoot, 'src.asar');
      const tamperedAsar = path.join(tmpRoot, 'tampered.asar');
      const outAsar = path.join(tmpRoot, 'out.asar');
      buildMinimalAsar(srcAsar, {
        'dist/main.js': 'console.log("main");\n',
        'dist/preload.js': 'console.log("preload");\n'
      });

      const buf = fs.readFileSync(srcAsar);
      buf.writeUInt32LE(buf.readUInt32LE(8) + 4, 8);
      fs.writeFileSync(tamperedAsar, buf);

      assert.throws(() => readAsarLayout(tamperedAsar), /headerSize2/i);
      assert.throws(
        () => patchAsarArchive(tamperedAsar, outAsar, new Map()),
        /headerSize2/i
      );
      assert.equal(fs.existsSync(outAsar), false);

      patchAsarArchive(
        srcAsar,
        outAsar,
        new Map([['dist/main.js', (orig) => orig + '// patched\n']])
      );
      const layout = readAsarLayout(outAsar);
      assert.ok(layout.files.get('dist/main.js').body.includes(Buffer.from('// patched')));
      const leftovers = fs.readdirSync(tmpRoot).filter((f) => f.includes('.tmp.'));
      assert.deepEqual(leftovers, []);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('P0-2: trySwapStagedAsar never rolls back a truncated backup and only sets locked:true for lock codes', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-sec-swap-'));
    try {
      const asarPath = path.join(tmpRoot, 'app.asar');
      const stagedPath = path.join(tmpRoot, 'app.asar.neko-staged');
      const originalContent = Buffer.from('GOOD_ORIGINAL_ASAR_PAYLOAD_1234567890');
      const stagedContent = Buffer.from('NEW_STAGED_ASAR_PAYLOAD_ABCDEFGHIJ');
      fs.writeFileSync(asarPath, originalContent);
      fs.writeFileSync(stagedPath, stagedContent);

      // Simulate truncated backup written before ENOSPC throws on first copyFileSync
      const origCopy = fs.copyFileSync;
      let copyCalls = 0;
      fs.copyFileSync = (src, dest) => {
        copyCalls += 1;
        if (copyCalls === 1 && String(dest).includes('.prev.')) {
          fs.writeFileSync(dest, Buffer.from('TRUNC'));
          const err = new Error('simulated disk full');
          err.code = 'ENOSPC';
          throw err;
        }
        return origCopy.call(fs, src, dest);
      };
      try {
        const res = trySwapStagedAsar(asarPath, stagedPath, false);
        assert.equal(res.applied, false);
        assert.equal(res.reason, 'ENOSPC');
        assert.equal(res.locked, false);
        // Original app.asar MUST remain completely intact
        assert.deepEqual(fs.readFileSync(asarPath), originalContent);
        const prevLeftovers = fs.readdirSync(tmpRoot).filter((f) => f.includes('.prev.'));
        assert.deepEqual(prevLeftovers, []);
      } finally {
        fs.copyFileSync = origCopy;
      }

      // Simulate lock error code EBUSY -> locked: true
      const origOpen = fs.openSync;
      fs.openSync = () => {
        const err = new Error('busy');
        err.code = 'EBUSY';
        throw err;
      };
      try {
        const lockRes = trySwapStagedAsar(asarPath, stagedPath, false);
        assert.equal(lockRes.applied, false);
        assert.equal(lockRes.reason, 'EBUSY');
        assert.equal(lockRes.locked, true);
      } finally {
        fs.openSync = origOpen;
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('P1-7: restartRunningSidecarServer refuses to kill PID whose command line lacks server.cjs', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-sec-pid-'));
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' });
    try {
      const fakeConfigDir = path.join(tmpRoot, 'cfg');
      const pluginDir = path.join(fakeConfigDir, 'plugins', 'gemini-neko-cockpit');
      fs.mkdirSync(pluginDir, { recursive: true });
      fs.writeFileSync(
        path.join(pluginDir, 'runtime_server.json'),
        JSON.stringify({ pid: child.pid, host: '127.0.0.1', port: 12345 }),
        'utf8'
      );

      execFileSync(
        process.execPath,
        [
          '-e',
          `const s = require(${JSON.stringify(SETUP_PATH)}); s.restartRunningSidecarServer();`
        ],
        {
          env: { ...process.env, ANTIGRAVITY_CONFIG_DIR: fakeConfigDir },
          stdio: 'pipe'
        }
      );

      // Process without server.cjs in command line MUST still be alive
      assert.equal(child.exitCode, null);
      process.kill(child.pid, 0);
    } finally {
      try { child.kill('SIGKILL'); } catch {}
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('v1.6.0: registers pick-audio, reset-audio, forget-account, get-daily-tokens and rejects untrusted senderFrame', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-sec-v16-ipc-'));
    try {
      const h = makeBridgeHarness(path.join(tmpRoot, 'home'));
      const newChannels = [
        'neko-hud:pick-audio',
        'neko-hud:reset-audio',
        'neko-hud:forget-account',
        'neko-hud:get-daily-tokens'
      ];
      const evilEvents = [
        {},
        { sender: h.fakeSender, senderFrame: null },
        { sender: h.fakeSender, senderFrame: { url: 'https://evil.example.com/', parent: null } },
        { sender: h.fakeSender, senderFrame: { url: 'http://127.0.0.1.evil.com:8080/', parent: null } },
        { sender: h.fakeSender, senderFrame: { url: 'file:///app/index.html', parent: {} } },
        { sender: {}, senderFrame: h.fakeFrame }
      ];
      for (const ch of newChannels) {
        const fn = h.handlers.get(ch);
        assert.equal(typeof fn, 'function', `Expected handler registered for ${ch}`);
        for (const ev of evilEvents) {
          const res = await fn(ev, 'release');
          assert.equal(res && res.ok, false, `${ch} should reject untrusted senderFrame`);
          assert.match(String(res && res.error), /Untrusted/i);
        }
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('v1.6.0 pick-audio & reset-audio: blocks path traversal, sibling prefix, symlinks, bad ext/size, and preserves old audio on copy error', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-sec-audio-'));
    try {
      const fakeHome = path.join(tmpRoot, 'home');
      const srcDir = path.join(tmpRoot, 'src');
      fs.mkdirSync(srcDir, { recursive: true });

      const baseHarness = makeBridgeHarness(fakeHome);
      const customSoundsDir = path.join(baseHarness.pluginDir, 'assets', 'custom_sounds');
      fs.mkdirSync(customSoundsDir, { recursive: true });
      fs.mkdirSync(baseHarness.customAssetsDir, { recursive: true });

      const parentCanaryWav = path.join(baseHarness.pluginDir, 'canary_parent.wav');
      const siblingSoundsDir = `${customSoundsDir}-evil`;
      fs.mkdirSync(siblingSoundsDir, { recursive: true });
      const siblingCanaryWav = path.join(siblingSoundsDir, 'press.wav');
      const traversalWav = path.join(customSoundsDir, '..', '..', 'canary_parent.wav');
      const badExtAudio = path.join(customSoundsDir, 'bad.txt');
      const validReviewWav = path.join(customSoundsDir, 'review.wav');
      const validReleaseWav = path.join(customSoundsDir, 'release.wav');

      fs.writeFileSync(parentCanaryWav, Buffer.from('PARENT_WAV_CANARY'));
      fs.writeFileSync(siblingCanaryWav, Buffer.from('SIBLING_WAV_CANARY'));
      fs.writeFileSync(badExtAudio, Buffer.from('TXT_CANARY'));
      fs.writeFileSync(validReviewWav, Buffer.from('VALID_REVIEW_WAV'));
      fs.writeFileSync(validReleaseWav, Buffer.from('OLD_RELEASE_WAV'));

      let symlinkWav = '';
      try {
        const candidateLink = path.join(customSoundsDir, 'complete.wav');
        fs.symlinkSync(parentCanaryWav, candidateLink, 'file');
        symlinkWav = candidateLink;
      } catch {}

      // 1) save-prefs rejects non-object customSounds and traversal/sibling/bad-ext/symlink paths
      const badObjRes = await baseHarness.handlers.get('neko-hud:save-prefs')(baseHarness.trustedEvent, {
        customSounds: 'not-an-object'
      });
      assert.equal(badObjRes.ok, false);
      for (const badPath of [siblingCanaryWav, traversalWav, badExtAudio, ...(symlinkWav ? [symlinkWav] : [])]) {
        const res = await baseHarness.handlers.get('neko-hud:save-prefs')(baseHarness.trustedEvent, {
          customSounds: { press: badPath }
        });
        assert.equal(res.ok, false, `save-prefs should reject customSounds path: ${badPath}`);
      }

      // 2) get-boot refuses to load tampered customSounds paths
      const tamperedPrefs = {
        prefsVersion: 2,
        customAudioPath: siblingCanaryWav,
        customSounds: {
          press: siblingCanaryWav,
          release: traversalWav,
          complete: symlinkWav || badExtAudio,
          review: validReviewWav
        }
      };
      fs.writeFileSync(baseHarness.prefsPath, JSON.stringify(tamperedPrefs, null, 2), 'utf8');
      const boot = await baseHarness.handlers.get('neko-hud:get-boot')(baseHarness.trustedEvent);
      assert.equal(boot.ok, true);
      assert.equal(boot.customSounds.press, null);
      assert.equal(boot.customSounds.release, null);
      assert.equal(boot.customSounds.complete, null);
      assert.equal(boot.customSounds.review.b64, Buffer.from('VALID_REVIEW_WAV').toString('base64'));

      // 3) reset-audio (including traversal slot) deletes ONLY safe file inside custom_sounds
      fs.writeFileSync(baseHarness.prefsPath, JSON.stringify(tamperedPrefs, null, 2), 'utf8');
      const resetRes = await baseHarness.handlers.get('neko-hud:reset-audio')(baseHarness.trustedEvent, '../../evil');
      assert.equal(resetRes.ok, true);
      assert.equal(fs.existsSync(parentCanaryWav), true);
      assert.equal(fs.existsSync(siblingCanaryWav), true);
      assert.equal(fs.existsSync(badExtAudio), true);
      if (symlinkWav) assert.equal(fs.existsSync(symlinkWav), true);
      assert.equal(fs.existsSync(validReviewWav), false);

      // 4) pick-audio rejects unsupported extension, empty file, and >8MB file
      const srcTxt = path.join(srcDir, 'evil.txt');
      const srcEmpty = path.join(srcDir, 'empty.wav');
      const srcTooBig = path.join(srcDir, 'huge.wav');
      const srcGood = path.join(srcDir, 'good.wav');
      fs.writeFileSync(srcTxt, Buffer.from('NOT_AUDIO'));
      fs.writeFileSync(srcEmpty, Buffer.alloc(0));
      fs.writeFileSync(srcTooBig, Buffer.alloc(8 * 1024 * 1024 + 1, 0));
      fs.writeFileSync(srcGood, Buffer.from('NEW_GOOD_WAV'));

      let nextPicked = srcTxt;
      const hPick = makeBridgeHarness(fakeHome, {
        dialogImpl: async () => ({ canceled: false, filePaths: [nextPicked] })
      });
      assert.equal((await hPick.handlers.get('neko-hud:pick-audio')(hPick.trustedEvent, 'release')).ok, false);
      nextPicked = srcEmpty;
      assert.equal((await hPick.handlers.get('neko-hud:pick-audio')(hPick.trustedEvent, 'release')).ok, false);
      nextPicked = srcTooBig;
      assert.equal((await hPick.handlers.get('neko-hud:pick-audio')(hPick.trustedEvent, 'release')).ok, false);
      assert.deepEqual(fs.readFileSync(validReleaseWav), Buffer.from('OLD_RELEASE_WAV'));

      // 5) pick-audio sanitizes traversal slot to 'release' inside custom_sounds
      nextPicked = srcGood;
      const safeSlotRes = await hPick.handlers.get('neko-hud:pick-audio')(hPick.trustedEvent, '../../escape');
      assert.equal(safeSlotRes.ok, true);
      assert.equal(safeSlotRes.slot, 'release');
      assert.equal(path.dirname(safeSlotRes.customSound.path), fs.realpathSync(customSoundsDir));
      assert.equal(fs.existsSync(parentCanaryWav), true);

      // 6) pick-audio keeps existing file and cleans tmp when copyFileSync fails
      fs.writeFileSync(validReleaseWav, Buffer.from('KEEP_ME_WAV'));
      let failedTmp = '';
      const failCopyFs = Object.assign(Object.create(fs), {
        copyFileSync(_s, dest) {
          if (String(dest).includes('.tmp')) {
            failedTmp = String(dest);
            fs.writeFileSync(dest, Buffer.from('PARTIAL'));
          }
          throw new Error('simulated audio copy failure');
        }
      });
      const hFailCopy = makeBridgeHarness(fakeHome, {
        fsOverride: failCopyFs,
        dialogImpl: async () => ({ canceled: false, filePaths: [srcGood] })
      });
      const copyErrRes = await hFailCopy.handlers.get('neko-hud:pick-audio')(hFailCopy.trustedEvent, 'release');
      assert.equal(copyErrRes.ok, false);
      assert.deepEqual(fs.readFileSync(validReleaseWav), Buffer.from('KEEP_ME_WAV'));
      if (failedTmp) assert.equal(fs.existsSync(failedTmp), false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('v1.6.0 forget-account: enforces loopback host, X-Sidecar-Token header, response validation, 4MB cap, and safe keys', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-sec-forget-'));
    const expectedToken = 'tok-forget-secret';
    let mode = 'auth-check';
    const seen = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        seen.push({
          url: req.url,
          method: req.method,
          tokenHeader: req.headers['x-sidecar-token'],
          body: Buffer.concat(chunks).toString('utf8')
        });
        if (mode === 'auth-check') {
          if (req.headers['x-sidecar-token'] !== expectedToken) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, accountQuotas: [{ email: 'from-sidecar@example.com', updatedAtMs: 1 }] }));
          return;
        }
        if (mode === 'invalid-json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{not-valid-json');
          return;
        }
        if (mode === 'bad-shape') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, accountQuotas: 'corrupted' }));
          return;
        }
        if (mode === 'too-big') {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' });
          const bigChunk = Buffer.alloc(256 * 1024, 'x');
          let sent = 0;
          const pump = () => {
            if (res.destroyed || sent >= 24) {
              try { res.end(); } catch {}
              return;
            }
            sent += 1;
            res.write(bigChunk, () => setTimeout(pump, 2));
          };
          pump();
        }
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      const fakeHome = path.join(tmpRoot, 'home');
      const h = makeBridgeHarness(fakeHome);
      fs.mkdirSync(h.pluginDir, { recursive: true });
      const quotasPath = path.join(h.pluginDir, 'account_quotas.json');
      const seedQuotas = () => {
        fs.writeFileSync(
          quotasPath,
          JSON.stringify({
            version: 1,
            accounts: {
              'alice@example.com': { email: 'alice@example.com', updatedAtMs: 200 },
              'bob@example.com': { email: 'bob@example.com', updatedAtMs: 100 }
            }
          }),
          'utf8'
        );
      };

      const emailsOf = (list) => Array.from(list, (a) => a.email);

      // 1) Non-loopback host / invalid port never contact sidecar
      for (const bad of [
        { host: '0.0.0.0', port, token: expectedToken, pid: process.pid },
        { host: '192.168.1.25', port, token: expectedToken, pid: process.pid },
        { host: 'evil.example.com', port, token: expectedToken, pid: process.pid },
        { host: 'localhost', port, token: expectedToken, pid: process.pid },
        { host: '127.0.0.1', port: 0, token: expectedToken, pid: process.pid },
        { host: '127.0.0.1', port: 70000, token: expectedToken, pid: process.pid }
      ]) {
        seedQuotas();
        fs.writeFileSync(h.runtimePtrPath, JSON.stringify(bad), 'utf8');
        const res = await h.handlers.get('neko-hud:forget-account')(h.trustedEvent, 'alice@example.com');
        assert.equal(res.ok, true);
        assert.deepEqual(emailsOf(res.accountQuotas), ['bob@example.com']);
      }
      assert.equal(seen.length, 0, 'Non-loopback / invalid port must never call sidecar');

      // 2) Missing or wrong X-Sidecar-Token gets 401 and falls back safely to local list
      for (const tok of [undefined, 'wrong-token']) {
        seedQuotas();
        const ptr = { host: '127.0.0.1', port, pid: process.pid };
        if (tok !== undefined) ptr.token = tok;
        fs.writeFileSync(h.runtimePtrPath, JSON.stringify(ptr), 'utf8');
        const res = await h.handlers.get('neko-hud:forget-account')(h.trustedEvent, 'alice@example.com');
        assert.equal(res.ok, true);
        assert.deepEqual(emailsOf(res.accountQuotas), ['bob@example.com']);
      }
      assert.equal(seen.length, 2);
      for (const req of seen) {
        assert.equal(req.url.includes('token='), false, `URL leaked token: ${req.url}`);
      }
      assert.equal(seen[0].tokenHeader, undefined);
      assert.equal(seen[1].tokenHeader, 'wrong-token');

      // 3) Invalid JSON, malformed accountQuotas shape, and >4MB response fall back safely to local list
      fs.writeFileSync(h.runtimePtrPath, JSON.stringify({ host: '127.0.0.1', port, token: expectedToken, pid: process.pid }), 'utf8');
      for (const m of ['invalid-json', 'bad-shape', 'too-big']) {
        mode = m;
        seedQuotas();
        const res = await h.handlers.get('neko-hud:forget-account')(h.trustedEvent, 'alice@example.com');
        assert.equal(res.ok, true, `mode=${m} should not crash`);
        assert.deepEqual(emailsOf(res.accountQuotas), ['bob@example.com']);
      }

      // 4) Valid token accepts sidecar response and sends X-Sidecar-Token header only
      mode = 'auth-check';
      seedQuotas();
      const okRes = await h.handlers.get('neko-hud:forget-account')(h.trustedEvent, 'alice@example.com');
      assert.equal(okRes.ok, true);
      assert.deepEqual(emailsOf(okRes.accountQuotas), ['from-sidecar@example.com']);
      assert.equal(seen[seen.length - 1].tokenHeader, expectedToken);
      assert.equal(seen[seen.length - 1].url.includes('token='), false);

      // 5) Prototype keys and corrupted local JSON are handled safely
      seedQuotas();
      for (const k of ['', '__proto__', 'constructor', 'toString']) {
        const res = await h.handlers.get('neko-hud:forget-account')(h.trustedEvent, k);
        assert.equal(res.ok, true);
        assert.equal(({}).polluted, undefined);
      }
      fs.writeFileSync(quotasPath, '{broken-json', 'utf8');
      const corruptRes = await h.handlers.get('neko-hud:forget-account')(h.trustedEvent, 'alice@example.com');
      assert.equal(corruptRes.ok, true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('v1.6.0 get-daily-tokens: enforces loopback host, X-Sidecar-Token header, 4MB/JSON guards, days clamping, and traversal-safe fallback', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-sec-daily-'));
    const expectedToken = 'tok-daily-secret';
    let mode = 'auth-check';
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push({ url: req.url, tokenHeader: req.headers['x-sidecar-token'] });
      if (mode === 'auth-check') {
        if (req.headers['x-sidecar-token'] !== expectedToken) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, fromSidecar: true, daysCount: 7, days: [] }));
        return;
      }
      if (mode === 'invalid-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{broken-daily-json');
        return;
      }
      if (mode === 'ok-false') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'bad response' }));
        return;
      }
      if (mode === 'too-big') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' });
        const bigChunk = Buffer.alloc(256 * 1024, 'z');
        let sent = 0;
        const pump = () => {
          if (res.destroyed || sent >= 24) {
            try { res.end(); } catch {}
            return;
          }
          sent += 1;
          res.write(bigChunk, () => setTimeout(pump, 2));
        };
        pump();
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      const fakeHome = path.join(tmpRoot, 'home');
      const h = makeBridgeHarness(fakeHome);
      fs.mkdirSync(h.pluginDir, { recursive: true });

      // Seed brain dir with a non-UUID dir (must be skipped) and a valid UUID transcript crossing 64 KiB
      const brainDir = path.join(fakeHome, '.gemini', 'antigravity', 'brain');
      const nonUuidLogs = path.join(brainDir, 'not-a-uuid', '.system_generated', 'logs');
      const validConvId = '22222222-2222-4222-8222-222222222222';
      const validLogs = path.join(brainDir, validConvId, '.system_generated', 'logs');
      fs.mkdirSync(nonUuidLogs, { recursive: true });
      fs.mkdirSync(validLogs, { recursive: true });
      fs.writeFileSync(
        path.join(nonUuidLogs, 'transcript.jsonl'),
        JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 999999, output_tokens: 1 }) + '\n',
        'utf8'
      );
      const todayIso = new Date().toISOString();
      const padLine = JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: todayIso, content: '中'.repeat(22000) });
      const badLine = '{not-json-line';
      const plannerLine = JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: todayIso, input_tokens: 120, cache_read_tokens: 30, output_tokens: 50, model: 'test-model' });
      fs.writeFileSync(path.join(validLogs, 'transcript.jsonl'), `${padLine}\n${badLine}\n${plannerLine}\n`, 'utf8');

      // 1) Non-loopback host / invalid port never contact sidecar and fall back cleanly
      for (const bad of [
        { host: '0.0.0.0', port, token: expectedToken, pid: process.pid },
        { host: '192.168.1.99', port, token: expectedToken, pid: process.pid },
        { host: 'evil.example.com', port, token: expectedToken, pid: process.pid },
        { host: 'localhost', port, token: expectedToken, pid: process.pid },
        { host: '127.0.0.1', port: 0, token: expectedToken, pid: process.pid }
      ]) {
        fs.writeFileSync(h.runtimePtrPath, JSON.stringify(bad), 'utf8');
        const res = await h.handlers.get('neko-hud:get-daily-tokens')(h.trustedEvent, 7, false);
        assert.equal(res.ok, true);
        assert.equal(res.fallback, true);
        assert.equal(res.daysCount, 7);
        assert.equal(res.allTimeSummary.inputTokens, 120);
        assert.equal(res.allTimeSummary.cacheReadTokens, 30);
        assert.equal(res.allTimeSummary.outputTokens, 50);
      }
      assert.equal(seen.length, 0);

      // 2) Missing/wrong X-Sidecar-Token gets 401 and falls back cleanly without ?token=
      for (const tok of [undefined, 'wrong-token']) {
        const ptr = { host: '127.0.0.1', port, pid: process.pid };
        if (tok !== undefined) ptr.token = tok;
        fs.writeFileSync(h.runtimePtrPath, JSON.stringify(ptr), 'utf8');
        const res = await h.handlers.get('neko-hud:get-daily-tokens')(h.trustedEvent, 5, true);
        assert.equal(res.ok, true);
        assert.equal(res.fallback, true);
        assert.equal(res.daysCount, 5);
      }
      assert.equal(seen.length, 2);
      for (const req of seen) {
        assert.equal(req.url.includes('token='), false, `URL leaked token: ${req.url}`);
      }

      // 3) Invalid JSON, ok:false, and >4MB chunked response fall back safely and clamp days
      fs.writeFileSync(h.runtimePtrPath, JSON.stringify({ host: '127.0.0.1', port, token: expectedToken, pid: process.pid }), 'utf8');
      mode = 'invalid-json';
      const r1 = await h.handlers.get('neko-hud:get-daily-tokens')(h.trustedEvent, 9999, true);
      assert.equal(r1.ok, true);
      assert.equal(r1.fallback, true);
      assert.equal(r1.daysCount, 366);

      mode = 'ok-false';
      const r2 = await h.handlers.get('neko-hud:get-daily-tokens')(h.trustedEvent, -5, true);
      assert.equal(r2.ok, true);
      assert.equal(r2.fallback, true);
      assert.equal(r2.daysCount, 1);

      mode = 'too-big';
      const r3 = await h.handlers.get('neko-hud:get-daily-tokens')(h.trustedEvent, 'abc', true);
      assert.equal(r3.ok, true);
      assert.equal(r3.fallback, true);
      assert.equal(r3.daysCount, 14);

      // 4) Valid token returns sidecar payload and sends X-Sidecar-Token header only
      mode = 'auth-check';
      const rOk = await h.handlers.get('neko-hud:get-daily-tokens')(h.trustedEvent, 7, false);
      assert.equal(rOk.ok, true);
      assert.equal(rOk.fromSidecar, true);
      assert.equal(seen[seen.length - 1].tokenHeader, expectedToken);
      assert.equal(seen[seen.length - 1].url.includes('token='), false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
