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
    assert.equal(parseInstallDirArg(['--check', '--install-dir', 'D:\\valid']).value, 'D:\\valid');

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
        { args: ['--check', '--uninstall', '--install-dir', fakeResourcesDir], pattern: /Conflicting mode options/ },
        { args: ['--json', '--install-dir', fakeResourcesDir], pattern: /Option --json is only supported with --doctor/ },
        { args: ['--sidecar-only', '--check', '--install-dir', fakeResourcesDir], pattern: /Option --sidecar-only cannot be combined/ },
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
});
