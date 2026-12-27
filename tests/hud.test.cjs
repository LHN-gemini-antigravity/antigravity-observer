'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const os = require('node:os');

const REPO_ROOT = path.resolve(__dirname, '..');
const PRELOAD_PATH = path.join(REPO_ROOT, 'hud', 'preload_hud.js');
const UI_HTML_PATH = path.join(REPO_ROOT, 'sidecars', 'neko-cockpit', 'ui.html');

const preloadSrc = fs.readFileSync(PRELOAD_PATH, 'utf8');
const uiHtmlSrc = fs.readFileSync(UI_HTML_PATH, 'utf8');

function extractSlice(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  assert.notEqual(s, -1, `Missing start marker: ${startMarker}`);
  const e = src.indexOf(endMarker, s);
  assert.notEqual(e, -1, `Missing end marker: ${endMarker}`);
  return src.slice(s, e);
}

function loadHudHelpers() {
  const pathsSrc = extractSlice(preloadSrc, 'const GN_LUCIDE_PATHS =', 'function gnIcon(');
  const gnIconSrc = extractSlice(preloadSrc, 'function gnIcon(', 'const CSS =');
  const escSrc = extractSlice(preloadSrc, 'function esc(', 'function isVisibleEl(');
  const restartSrc = extractSlice(preloadSrc, 'function getRestartButtonMeta(', 'function syncRestartButtonsUI(');

  const hud = { restartState: 'idle' };
  const ctx = vm.createContext({ hud });
  vm.runInContext(
    `${pathsSrc}\n${gnIconSrc}\n${escSrc}\n${restartSrc}\n` +
    `this.exports = { GN_LUCIDE_PATHS, gnIcon, esc, pctColor, getRestartButtonMeta, renderRestartButtonInner };`,
    ctx
  );
  return { hud, ...ctx.exports };
}

function relLuminance(hex) {
  const h = hex.replace('#', '');
  assert.match(h, /^[0-9a-f]{6}$/i, `Expected 6-digit hex, got ${hex}`);
  const [r, g, b] = [0, 2, 4]
    .map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fg, bg) {
  const l1 = Math.max(relLuminance(fg), relLuminance(bg));
  const l2 = Math.min(relLuminance(fg), relLuminance(bg));
  return (l1 + 0.05) / (l2 + 0.05);
}

const helpers = loadHudHelpers();

describe('preload_hud.js pure helpers', () => {
  it('pctColor maintains WCAG AA (>= 4.5:1) contrast on both dark and light surfaces', () => {
    const samples = [0, 10, 15, 25, 35, 50, 62, 70, 78, 85, 90, 100];
    for (const invert of [false, true]) {
      for (const pct of samples) {
        const darkCol = helpers.pctColor(pct, invert, 'dark');
        const lightCol = helpers.pctColor(pct, invert, 'light');
        const darkRatio = contrastRatio(darkCol, '#141722');
        const lightRatio = contrastRatio(lightCol, '#ffffff');
        assert.ok(darkRatio >= 4.5, `dark pct=${pct} invert=${invert} ${darkCol} on #141722 = ${darkRatio.toFixed(2)}:1`);
        assert.ok(lightRatio >= 4.5, `light pct=${pct} invert=${invert} ${lightCol} on #ffffff = ${lightRatio.toFixed(2)}:1`);
      }
    }
    assert.equal(helpers.pctColor(10, true, 'light'), '#b91c1c');
    assert.equal(helpers.pctColor(95, false, 'light'), '#b91c1c');
    assert.equal(helpers.pctColor(20, false, 'light'), '#047857');
  });

  it('esc escapes all 5 HTML special characters and handles nullish/numeric input', () => {
    assert.equal(
      helpers.esc(`<div data-x="a" data-y='b'>&</div>`),
      '&lt;div data-x=&quot;a&quot; data-y=&#39;b&#39;&gt;&amp;&lt;/div&gt;'
    );
    assert.equal(helpers.esc(null), '');
    assert.equal(helpers.esc(undefined), '');
    assert.equal(helpers.esc(42), '42');
  });

  it('gnIcon emits pure inline Lucide SVG and has zero dangling icon call sites', () => {
    const svg = helpers.gnIcon('sparkles', 16);
    assert.match(svg, /^<svg\b[^>]*viewBox="0 0 24 24"[^>]*aria-hidden="true"[^>]*>.*<\/svg>$/);
    assert.ok(svg.includes('width="16" height="16"'));
    assert.doesNotMatch(svg, /https?:|data:|xlink:|href=/i);
    assert.equal(helpers.gnIcon('nonexistent-icon-name'), '');

    const callRe = /gnIcon\(\s*'([^']+)'/g;
    let m;
    const usedNames = new Set();
    while ((m = callRe.exec(preloadSrc)) !== null) {
      usedNames.add(m[1]);
      assert.ok(
        Object.prototype.hasOwnProperty.call(helpers.GN_LUCIDE_PATHS, m[1]),
        `Dangling gnIcon name: ${m[1]}`
      );
    }
    assert.ok(usedNames.size >= 15, `Expected >= 15 distinct icons, found ${usedNames.size}`);
  });

  it('getRestartButtonMeta and renderRestartButtonInner handle states and escape labels safely', () => {
    helpers.hud.restartState = 'idle';
    const idleMeta = helpers.getRestartButtonMeta();
    assert.equal(idleMeta.disabled, false);
    assert.equal(idleMeta.cls, 'gn-btn-danger');
    assert.ok(helpers.renderRestartButtonInner(idleMeta).includes('<svg'));

    helpers.hud.restartState = 'confirm';
    const confirmMeta = helpers.getRestartButtonMeta();
    assert.equal(confirmMeta.cls, 'gn-btn-confirm');
    assert.equal(confirmMeta.disabled, false);

    helpers.hud.restartState = 'restarting';
    const busyMeta = helpers.getRestartButtonMeta();
    assert.equal(busyMeta.disabled, true);

    const xss = helpers.renderRestartButtonInner({ icon: 'zap', label: `<img src=x onerror='alert(1)'>` });
    assert.ok(xss.includes('&lt;img src=x onerror=&#39;alert(1)&#39;&gt;'));
    assert.doesNotMatch(xss, /<img\b/i);
    helpers.hud.restartState = 'idle';
  });
});

describe('HUD & Sidecar UI static contracts', () => {
  it('preload_hud.js keeps reduced-motion clean, removes backdrop-filter/old boxes/UI emoji', () => {
    assert.doesNotMatch(preloadSrc, /backdrop-filter\s*:/);
    assert.doesNotMatch(preloadSrc, /renderCardPanel/);
    assert.doesNotMatch(preloadSrc, /rgba\(\s*148\s*,\s*163\s*,\s*184\s*,\s*\.?08\s*\)/);

    // Ensure no duplicate selectors in prefers-reduced-motion block
    const rmMatch = /@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/.exec(preloadSrc);
    assert.ok(rmMatch, 'Missing prefers-reduced-motion block');
    assert.equal((rmMatch[1].match(/\.gn-avatar-anim/g) || []).length, 1);
    assert.doesNotMatch(rmMatch[1], /#\$\{IDS\.petRoot\}\s+\.gn-particle/);

    // Ensure zero UI emoji outside dialogue strings and particle character arrays
    const uiEmojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;
    const offenders = [];
    preloadSrc.split(/\r?\n/).forEach((line, i) => {
      if (!uiEmojiRe.test(line)) return;
      if (/好猫猫|好模型|spawnParticles|particles\s*=|\[\s*'✦'|\[\s*'></.test(line)) return;
      offenders.push(`L${i + 1}: ${line.trim()}`);
    });
    assert.deepEqual(offenders, [], `Unexpected emoji residue:\n${offenders.join('\n')}`);
  });

  it('ui.html has zero rgba(255,255,255), zero #101010, zero chAmberGlow, and valid inline script', () => {
    assert.equal((uiHtmlSrc.match(/rgba\(\s*255\s*,\s*255\s*,\s*255\s*,/g) || []).length, 0);
    assert.equal((uiHtmlSrc.match(/#101010/gi) || []).length, 0);
    assert.equal((uiHtmlSrc.match(/chAmberGlow/g) || []).length, 0);
    assert.ok((uiHtmlSrc.match(/prefers-reduced-motion/g) || []).length >= 1);
    assert.match(uiHtmlSrc, /<html lang="zh-CN">/);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-ui-chk-'));
    try {
      const scriptRe = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi;
      let m, idx = 0;
      while ((m = scriptRe.exec(uiHtmlSrc)) !== null) {
        if (!m[1].trim()) continue;
        idx += 1;
        const fp = path.join(tmpDir, `inline_${idx}.js`);
        fs.writeFileSync(fp, m[1], 'utf8');
        execFileSync(process.execPath, ['--check', fp], { stdio: 'pipe' });
      }
      assert.ok(idx >= 1, 'Expected at least 1 inline <script> block');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
