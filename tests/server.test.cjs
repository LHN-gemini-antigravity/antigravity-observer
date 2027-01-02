'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');

const REPO_ROOT = path.resolve(__dirname, '..');
const {
  AgyCockpitServer,
  classifyPollution,
  parseDurationMs,
  calcExactCacheHitPct,
  classifyToolCategory,
  extractSkillFromPath,
  formatToolStepTarget,
  cleanUserPrompt,
  isSmartHandoffRequestText,
  rewriteUiHtmlLinks,
  computeMedian,
  normalizeWorkspacePath,
  parseUserQuotaSummary,
  buildQuotaFromModelConfigs,
  classifyQuotaWindow,
  estimateRawUtf8Bytes,
  cleanTranscriptArgString,
  buildContextBreakdownForTranscript,
  buildCenteredSearchSnippet,
  readAsarHudPatchStatus
} = require(path.join(REPO_ROOT, 'sidecars', 'neko-cockpit', 'server.cjs'));

const TEST_CONV_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CONV_ID = '22222222-2222-4222-8222-222222222222';
const MISSING_CONV_ID = '99999999-9999-4999-8999-999999999999';
const TEST_TOKEN = 'unit-test-token-secret';

function writeTranscriptJsonl(filePath, steps) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    steps.map((s) => JSON.stringify(s)).join('\n') + '\n',
    'utf8'
  );
}

function httpRequest(baseUrl, method, reqPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const payload = body === null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const reqHeaders = { ...headers };
    if (payload !== null && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    if (payload !== null) {
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: reqHeaders
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

describe('pure telemetry & parsing helpers', () => {
  it('calcExactCacheHitPct computes exact percentages and handles edge cases', () => {
    assert.equal(calcExactCacheHitPct(0, 0), null);
    assert.equal(calcExactCacheHitPct(null, undefined), null);
    assert.equal(calcExactCacheHitPct(200, 800), 80);
    assert.equal(calcExactCacheHitPct(100, 200), 66.7);
    assert.equal(calcExactCacheHitPct(0, 500), 100);
    assert.equal(calcExactCacheHitPct(500, 0), 0);
  });

  it('classifyPollution returns localized tiers at exact thresholds', () => {
    assert.deepEqual(classifyPollution(0, 0).label, '新鲜');
    assert.equal(classifyPollution(2, 0).id, 'fresh');
    assert.equal(classifyPollution(2, 1).id, 'warm');
    assert.equal(classifyPollution(5, 0).label, '微热');
    assert.equal(classifyPollution(6, 0).id, 'heavy');
    assert.equal(classifyPollution(9, 0).label, '较重');
    assert.equal(classifyPollution(10, 0).id, 'polluted');
    assert.equal(classifyPollution(12, 0).label, '已污染');
  });

  it('parseDurationMs, computeMedian, and estimateRawUtf8Bytes handle boundaries', () => {
    assert.equal(parseDurationMs(250), 250);
    assert.equal(parseDurationMs('1.25s'), 1250);
    assert.equal(parseDurationMs('bad'), 0);
    assert.equal(computeMedian([]), 0);
    assert.equal(computeMedian([30, 10, 20]), 20);
    assert.equal(computeMedian([10, 20, 30, 40, -5, 0]), 25);
    assert.equal(estimateRawUtf8Bytes('hi <truncated 100 bytes>'), Buffer.byteLength('hi <truncated 100 bytes>', 'utf8') + 100);
  });

  it('classifyToolCategory, extractSkillFromPath, and formatToolStepTarget classify accurately', () => {
    assert.equal(classifyToolCategory('read_file'), 'file_reads_search');
    assert.equal(classifyToolCategory('run_command'), 'terminal_tasks');
    assert.equal(classifyToolCategory('edit_file'), 'code_edits_writes');
    assert.equal(classifyToolCategory('invoke_subagent'), 'subagents_mcp');
    assert.deepEqual(
      extractSkillFromPath('C:/Users/demo/.agents/skills/de-slop/SKILL.md'),
      { skillName: 'de-slop', relFile: 'SKILL.md' }
    );
    assert.equal(extractSkillFromPath('D:/work/app.js'), null);
    assert.equal(
      formatToolStepTarget('read_file', { Path: '"D:/repo/server.cjs"', StartLine: 10, EndLine: 25 }),
      'server.cjs (L10-25)'
    );
    assert.equal(cleanTranscriptArgString('"hello\\nworld"'), 'hello\nworld');
  });

  it('normalizeWorkspacePath, cleanUserPrompt, handoff detection, and search snippet work safely', () => {
    assert.equal(normalizeWorkspacePath('file:///D:/RJ/demo/'), 'd:/RJ/demo');
    assert.equal(
      cleanUserPrompt('<USER_REQUEST>\n  hello world  \n</USER_REQUEST>'),
      'hello world'
    );
    assert.equal(isSmartHandoffRequestText('[AGY Cockpit Smart Handoff]\nfoo'), true);
    assert.equal(isSmartHandoffRequestText('regular prompt'), false);
    const snippet = buildCenteredSearchSnippet('aaa '.repeat(30) + 'TARGET_KEY ' + 'bbb '.repeat(30), 'target_key', 60);
    assert.ok(snippet.includes('TARGET_KEY'));
    assert.ok(snippet.length <= 66);
  });

  it('rewriteUiHtmlLinks injects boot config and preserves external URLs and hashes', () => {
    const html = '<html><head></head><body><script src="/preload.js"></script><a href="//example.com/x">ext</a><a href="/ui.html?foo=1#sec">in</a></body></html>';
    const out = rewriteUiHtmlLinks(html, 'tok=1', 'conv-1');
    assert.ok(out.includes('window.__SIDECAR_BOOT__='));
    assert.ok(out.includes('src="/preload.js?token=tok%3D1&conversationId=conv-1"'));
    assert.ok(out.includes('href="//example.com/x"'));
    assert.ok(out.includes('href="/ui.html?foo=1&token=tok%3D1&conversationId=conv-1#sec"'));
  });
});

describe('quota parsing & fallback', () => {
  it('classifyQuotaWindow normalizes 5h, daily, weekly, and custom durations', () => {
    assert.deepEqual(classifyQuotaWindow('5h'), { kind: '5h', label: '5 小时' });
    assert.deepEqual(classifyQuotaWindow('24h'), { kind: 'daily', label: '每日' });
    assert.deepEqual(classifyQuotaWindow('7d'), { kind: 'weekly', label: '每周' });
    assert.deepEqual(classifyQuotaWindow('12h'), { kind: 'other', label: '12 小时' });
    assert.deepEqual(classifyQuotaWindow('48h'), { kind: 'other', label: '2 天' });
    assert.deepEqual(classifyQuotaWindow('', 'five_hour_limit'), { kind: '5h', label: '5 小时' });
  });

  it('parseUserQuotaSummary orders 5h before weekly, clamps fractions, and handles error payloads', () => {
    assert.equal(parseUserQuotaSummary(null), null);
    assert.equal(parseUserQuotaSummary({ error: 'boom' }), null);

    const parsed = parseUserQuotaSummary({
      response: {
        groups: [
          {
            displayName: 'Google Gemini',
            buckets: [
              { bucketId: 'gem-week', window: '7d', remainingFraction: 0.453, resetTime: '2026-12-30T00:00:00Z' },
              { bucketId: 'gem-5h', window: '5h', remainingFraction: 1.4, resetTime: '2026-12-27T12:00:00Z' },
              { bucketId: 'gem-bad' },
              { bucketId: 'gem-disabled', disabled: true, window: '24h' }
            ]
          },
          {
            displayName: 'Anthropic Claude',
            buckets: [
              { bucketId: 'claude-5h', window: '5h', remainingFraction: -0.2 }
            ]
          }
        ]
      }
    });

    assert.equal(parsed.source, 'quota_summary');
    assert.equal(parsed.groups.length, 2);
    const gemini = parsed.groups[0];
    assert.equal(gemini.key, 'gemini');
    assert.equal(gemini.buckets[0].windowLabel, '5 小时');
    assert.equal(gemini.buckets[0].remainingPct, 100);
    assert.equal(gemini.buckets[0].usedPct, 0);
    assert.equal(gemini.buckets[1].windowLabel, '每日');
    assert.equal(gemini.buckets[1].disabled, true);
    assert.equal(gemini.buckets[2].windowLabel, '每周');
    assert.equal(gemini.buckets[2].remainingPct, 45.3);
    assert.equal(gemini.maxUsedPct, 54.7);
    assert.equal(parsed.groups[1].buckets[0].remainingPct, 0);
    assert.equal(parsed.groups[1].buckets[0].usedPct, 100);
  });

  it('buildQuotaFromModelConfigs falls back cleanly and picks lowest remaining per family', () => {
    const quota = buildQuotaFromModelConfigs([
      { label: 'Gemini 2.5 Pro', modelId: 'gemini-2.5-pro', remainingFraction: 0.8, resetTime: '2026-12-28T00:00:00Z' },
      { label: 'Gemini 2.5 Flash', modelId: 'gemini-2.5-flash', remainingFraction: 0.35, resetTime: '2026-12-28T00:00:00Z' }
    ]);
    assert.equal(quota.source, 'model_config');
    assert.equal(quota.groups.length, 1);
    assert.equal(quota.groups[0].buckets[0].label, 'Gemini 2.5 Flash');
    assert.equal(quota.groups[0].buckets[0].remainingPct, 35);
    assert.equal(quota.groups[0].buckets[0].usedPct, 65);
  });
});

describe('context breakdown calculation', () => {
  let tmpDir;
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-ctx-test-'));
  });
  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('separates compacted vs active skills, aggregates tool buckets, and caps top lists at 5', () => {
    const tp = path.join(tmpDir, 'transcript.jsonl');
    const steps = [
      { step_index: 0, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: 'C:/u/.agents/skills/old-skill/SKILL.md' } }] },
      { step_index: 1, type: 'GENERIC', content: 'old skill body' },
      { step_index: 2, type: 'CHECKPOINT', content: '<summary>## 1. Task Overview\nCompacted summary body.</summary>' },
      { step_index: 3, type: 'USER_INPUT', content: '<USER_REQUEST>继续优化</USER_REQUEST>' },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        input_tokens: 1000,
        cache_read_tokens: 4000,
        output_tokens: 200,
        content: 'reading files',
        tool_calls: [
          { name: 'read_file', args: { Path: 'C:/u/.agents/skills/de-slop/SKILL.md' } },
          { name: 'read_file', args: { Path: 'D:/proj/a.js' } },
          { name: 'run_command', args: { CommandLine: 'node test' } },
          { name: 'edit_file', args: { Path: 'D:/proj/b.js', Replacement: 'x'.repeat(300) } },
          { name: 'invoke_subagent', args: { Prompt: 'check' } }
        ]
      },
      { step_index: 5, type: 'GENERIC', content: 'active skill body' },
      { step_index: 6, type: 'GENERIC', content: 'a'.repeat(400) },
      { step_index: 7, type: 'GENERIC', content: 'ok' },
      { step_index: 8, type: 'GENERIC', content: 'edited' },
      { step_index: 9, type: 'GENERIC', content: 'subagent done' },
      { step_index: 10, type: 'PLANNER_RESPONSE', input_tokens: 1500, cache_read_tokens: 5500, output_tokens: 100, content: 'done' }
    ];
    writeTranscriptJsonl(tp, steps);
    const res = buildContextBreakdownForTranscript(TEST_CONV_ID, tp, { compactCount: 1 }, 20000);

    assert.equal(res.compactCount, 1);
    assert.equal(res.activePromptsCount, 1);
    assert.equal(res.activeToolCallsCount, 5);
    // Planner context includes output; input-only telemetry excludes it.
    assert.equal(res.baseTokens, 1000 + 4000 + 200);
    assert.equal(res.cachedSystemPrefixTokens, 4000);
    assert.equal(res.currentInputTokens, 1500 + 5500);
    assert.equal(res.currentTokens, 1500 + 5500 + 100);
    assert.equal(res.activeGrowthTokens, 7100 - 5200);
    assert.equal(res.contextRatio, 7100 / 20000);
    assert.deepEqual(res.compactedSkills.map((s) => s.name), ['old-skill']);
    assert.deepEqual(res.activeSkills.map((s) => s.name), ['de-slop']);

    const catById = Object.fromEntries(res.categories.map((c) => [c.id, c]));
    assert.equal(catById.file_reads_search.count, 1); // skill read excluded from generic file bucket
    assert.equal(catById.terminal_tasks.count, 1);
    assert.equal(catById.code_edits_writes.count, 1);
    assert.equal(catById.subagents_mcp.count, 1);
    assert.ok(res.heaviestSteps.length <= 5);
    assert.equal(res.heaviestSteps[0].tool, 'read_file');
    assert.equal(res.topFiles.length, 2);
  });
});

describe('isolated HTTP API & security boundaries', () => {
  let tmpDir;
  let srv;
  let httpServer;
  let baseUrl;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-http-test-'));
    const appDataDir = path.join(tmpDir, 'antigravity');
    const brainDir = path.join(appDataDir, 'brain');
    const dataDir = path.join(tmpDir, 'sidecar-data');
    const projectsDir = path.join(tmpDir, 'config', 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const convLog = path.join(brainDir, TEST_CONV_ID, '.system_generated', 'logs', 'transcript.jsonl');
    writeTranscriptJsonl(convLog, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-27T00:00:00Z', content: '<USER_REQUEST>测试会话标题</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-27T00:00:05Z', input_tokens: 200, cache_read_tokens: 800, output_tokens: 50, content: '已收到请求' }
    ]);

    srv = new AgyCockpitServer({
      appDataDir,
      brainDir,
      dataDir,
      projectsDir,
      uiHtmlPath: path.join(REPO_ROOT, 'sidecars', 'neko-cockpit', 'ui.html'),
      port: 0,
      token: TEST_TOKEN
    });
    srv.trajectoriesInitialSyncDone = true;
    srv.syncTrajectoriesFromLanguageServer = async () => {};
    srv.resolveConversationModelAsync = async () => '';
    srv.refreshQuotaSummary = async () => srv.cachedQuota;
    srv.refreshUserPlanAsync = async () => srv.cachedPlanInfo;
    srv.getModelsCatalog = async () => srv.cachedModelsCatalog;
    srv.cachedQuota = parseUserQuotaSummary({
      response: { groups: [{ displayName: 'Google Gemini', buckets: [{ bucketId: 'g5h', window: '5h', remainingFraction: 0.75 }] }] }
    });
    srv.quotaFetchedAtMs = Date.now();
    srv.cachedModelsCatalog = {
      models: [{ modelEnum: 'MODEL_TEST', modelId: 'gemini-test', label: 'Gemini Test', family: 'Gemini Test', tier: '' }],
      defaultModelEnum: 'MODEL_TEST',
      fetchedAtMs: Date.now()
    };
    srv.refreshSingleEntry(TEST_CONV_ID);

    httpServer = http.createServer((req, res) => {
      srv.handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
    });
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    srv.port = addr.port;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise((resolve) => httpServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves ui.html, preload.js, and OPTIONS preflight', async () => {
    const uiRes = await httpRequest(baseUrl, 'GET', `/ui.html?conversationId=${TEST_CONV_ID}`);
    assert.equal(uiRes.status, 200);
    assert.ok(uiRes.text.includes('window.__SIDECAR_BOOT__='));
    assert.ok(uiRes.text.includes(`/preload.js?token=${encodeURIComponent(TEST_TOKEN)}`));

    const preloadRes = await httpRequest(baseUrl, 'GET', '/preload.js');
    assert.equal(preloadRes.status, 200);
    assert.match(preloadRes.headers['content-type'], /javascript/);

    const optRes = await httpRequest(baseUrl, 'OPTIONS', '/api/status');
    assert.equal(optRes.status, 204);
  });

  it('serves status, context-breakdown, details, handoff, strict hud-summary, and quota/models', async () => {
    const statusRes = await httpRequest(baseUrl, 'GET', `/api/status?activeConvId=${TEST_CONV_ID}`);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json.conversations.length, 1);
    assert.equal(statusRes.json.conversations[0].cacheHitPct, 80);
    assert.equal(statusRes.json.conversations[0].pollution.label, '新鲜');

    const unchangedRes = await httpRequest(baseUrl, 'GET', `/api/status?sinceVersion=${statusRes.json.version}`);
    assert.equal(unchangedRes.status, 200);
    assert.equal(unchangedRes.json.unchanged, true);

    const ctxRes = await httpRequest(baseUrl, 'GET', `/api/context-breakdown?id=${TEST_CONV_ID}`);
    assert.equal(ctxRes.status, 200);
    assert.equal(ctxRes.json.cacheHitPct, 80);
    assert.equal(ctxRes.json.totalInputTokens, 200);
    assert.equal(ctxRes.json.totalCacheReadTokens, 800);

    const detailsRes = await httpRequest(baseUrl, 'GET', `/api/conversation-details?id=${TEST_CONV_ID}`);
    assert.equal(detailsRes.status, 200);
    assert.equal(detailsRes.json.prompts.length, 1);

    const handoffRes = await httpRequest(baseUrl, 'GET', `/api/handoff-summary?id=${TEST_CONV_ID}&focus=next`);
    assert.equal(handoffRes.status, 200);
    assert.ok(handoffRes.json.promptForAgentHandoff.includes('<HANDOFF_PROMPT>'));

    const strictMiss = await httpRequest(baseUrl, 'GET', `/api/hud-summary?convId=${OTHER_CONV_ID}&strict=1`);
    assert.equal(strictMiss.status, 200);
    assert.equal(strictMiss.json.conv.id, OTHER_CONV_ID);
    assert.equal(strictMiss.json.conv.totalTokens, 0);
    assert.equal(strictMiss.json.conv.rounds, 0);
    assert.notEqual(strictMiss.json.conv.id, TEST_CONV_ID);

    const quotaRes = await httpRequest(baseUrl, 'GET', '/api/quota');
    assert.equal(quotaRes.status, 200);
    assert.equal(quotaRes.json.quota.groups[0].buckets[0].remainingPct, 75);

    const modelsRes = await httpRequest(baseUrl, 'GET', '/api/models');
    assert.equal(modelsRes.status, 200);
    assert.equal(modelsRes.json.defaultModelEnum, 'MODEL_TEST');
  });

  it('rejects unauthorized POSTs, path traversal IDs, missing conversations, and unknown routes', async () => {
    const noTok = await httpRequest(baseUrl, 'POST', '/api/conversation-seen', { body: { conversationId: TEST_CONV_ID } });
    assert.equal(noTok.status, 401);
    assert.equal(noTok.json.error, 'unauthorized');

    const badTok = await httpRequest(baseUrl, 'POST', '/api/conversation-seen', {
      headers: { 'X-Sidecar-Token': 'wrong-token' },
      body: { conversationId: TEST_CONV_ID }
    });
    assert.equal(badTok.status, 401);

    const okTok = await httpRequest(baseUrl, 'POST', '/api/conversation-seen', {
      headers: { 'X-Sidecar-Token': TEST_TOKEN },
      body: { conversationId: TEST_CONV_ID }
    });
    assert.equal(okTok.status, 200);
    assert.equal(okTok.json.ok, true);

    const badPin = await httpRequest(baseUrl, 'POST', '/api/pin-conversation', {
      headers: { 'X-Sidecar-Token': TEST_TOKEN },
      body: { id: '../../etc/passwd', pinned: true }
    });
    assert.equal(badPin.status, 400);

    const traversalCtx = await httpRequest(baseUrl, 'GET', '/api/context-breakdown?id=../../etc/passwd');
    assert.equal(traversalCtx.status, 400);

    const traversalDetails = await httpRequest(baseUrl, 'GET', '/api/conversation-details?id=..%2F..%2Fsecret');
    assert.equal(traversalDetails.status, 400);

    const invalidHandoff = await httpRequest(baseUrl, 'GET', '/api/handoff-summary?id=not-a-uuid');
    assert.equal(invalidHandoff.status, 400);

    const emptyNewChat = await httpRequest(baseUrl, 'POST', '/_sidecar/new-conversation', {
      headers: { 'X-Sidecar-Token': TEST_TOKEN },
      body: { message: '' }
    });
    assert.equal(emptyNewChat.status, 400);

    const badSend = await httpRequest(baseUrl, 'POST', '/_sidecar/send-message', {
      headers: { 'X-Sidecar-Token': TEST_TOKEN },
      body: { conversationId: '../evil', message: 'hi' }
    });
    assert.equal(badSend.status, 400);

    const notFoundConv = await httpRequest(baseUrl, 'GET', `/api/context-breakdown?id=${MISSING_CONV_ID}`);
    assert.equal(notFoundConv.status, 404);

    const notFoundRoute = await httpRequest(baseUrl, 'GET', '/api/does-not-exist');
    assert.equal(notFoundRoute.status, 404);

    const unauthRepatch = await httpRequest(baseUrl, 'POST', '/api/repatch-hud', { body: {} });
    assert.equal(unauthRepatch.status, 401);

    const qHist = await httpRequest(baseUrl, 'GET', '/api/quota-history?range=7d');
    assert.equal(qHist.status, 200);
    assert.equal(qHist.json.ok, true);
    assert.ok(Array.isArray(qHist.json.points));
    assert.ok(Array.isArray(qHist.json.dailyTimeline));
    assert.ok(Array.isArray(qHist.json.weeklyTimeline));
  });
});

describe('ASAR HUD patch status detection (direct & ag-plugin-hub)', () => {
  function writeMiniAsar(dir, mainText, preloadText) {
    const mainBuf = Buffer.from(mainText, 'utf8');
    const preloadBuf = Buffer.from(preloadText, 'utf8');
    const header = {
      files: {
        dist: {
          files: {
            'main.js': { size: mainBuf.length, offset: '0' },
            'preload.js': { size: preloadBuf.length, offset: String(mainBuf.length) }
          }
        }
      }
    };
    const jsonBuf = Buffer.from(JSON.stringify(header), 'utf8');
    const aligned = Math.ceil(jsonBuf.length / 4) * 4;
    const pre = Buffer.alloc(16 + aligned);
    pre.writeUInt32LE(4, 0);
    pre.writeUInt32LE(8 + aligned, 4);
    pre.writeUInt32LE(4 + aligned, 8);
    pre.writeUInt32LE(jsonBuf.length, 12);
    jsonBuf.copy(pre, 16);
    fs.writeFileSync(path.join(dir, 'app.asar'), Buffer.concat([pre, mainBuf, preloadBuf]));
  }

  it('detects unpatched, direct-patched, and active ag-plugin-hub ASAR states accurately', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-asar-st-'));
    try {
      writeMiniAsar(tmp, 'console.log("orig main");', 'console.log("orig preload");');
      const unpatched = readAsarHudPatchStatus(tmp, { isPluginHubActive: () => false });
      assert.equal(unpatched.asarExists, true);
      assert.equal(unpatched.patched, false);
      assert.equal(unpatched.viaPluginHub, false);

      writeMiniAsar(
        tmp,
        'orig\n// ===== GEMINI_NEKO_HUD_BEGIN =====\n',
        'orig\n// ===== GEMINI_NEKO_HUD_BEGIN =====\n'
      );
      const direct = readAsarHudPatchStatus(tmp, { isPluginHubActive: () => false });
      assert.equal(direct.patched, true);
      assert.equal(direct.viaPluginHub, false);

      writeMiniAsar(
        tmp,
        'orig\n// AG_PLUGIN_HUB_MAIN_BEGIN\n',
        'orig\n// AG_PLUGIN_HUB_PRELOAD_BEGIN\n'
      );
      const viaHubActive = readAsarHudPatchStatus(tmp, { isPluginHubActive: () => true });
      assert.equal(viaHubActive.patched, true);
      assert.equal(viaHubActive.viaPluginHub, true);

      const viaHubInactive = readAsarHudPatchStatus(tmp, { isPluginHubActive: () => false });
      assert.equal(viaHubInactive.patched, false);
      assert.equal(viaHubInactive.viaPluginHub, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('hud/main_bridge.js IPC contract (mocked Electron)', () => {
  function makeTrustedMock(handlers, extraElectron = {}) {
    const fakeFrame = { url: 'vscode-file://vscode-app/c:/app/index.html', parent: null };
    const fakeSender = { mainFrame: fakeFrame };
    const fakeWin = { isDestroyed: () => false, webContents: fakeSender };
    return {
      event: { sender: fakeSender, senderFrame: fakeFrame },
      electron: {
        ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
        dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
        BrowserWindow: { fromWebContents: (wc) => (wc === fakeSender ? fakeWin : null) },
        shell: {},
        ...extraElectron
      }
    };
  }

  function loadMainBridge(fakeElectron, fakeProcess) {
    const bridgeCode = fs.readFileSync(path.join(REPO_ROOT, 'hud', 'main_bridge.js'), 'utf8');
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
        return require(id);
      }
    };
    vm.runInNewContext(bridgeCode, sandbox, { filename: 'main_bridge.js' });
  }

  it('registers neko:restart-app and rejects safely when app.relaunch is unavailable', async () => {
    const handlers = new Map();
    const mock = makeTrustedMock(handlers);
    loadMainBridge(mock.electron, { platform: 'linux', env: {}, version: process.version });
    assert.ok(handlers.has('neko:restart-app'));
    const res = await handlers.get('neko:restart-app')(mock.event);
    assert.equal(res.ok, false);
    assert.match(res.error, /不支持应用内一键重启/);
  });

  it('restarts via electron.app.relaunch + exit and enforces cooldown', async () => {
    const handlers = new Map();
    let relaunched = 0;
    let exitedWith = null;
    const mock = makeTrustedMock(handlers, {
      app: {
        relaunch: () => { relaunched += 1; },
        exit: (code) => { exitedWith = code; }
      }
    });
    loadMainBridge(mock.electron, { platform: 'win32', env: {}, version: process.version });
    const first = await handlers.get('neko:restart-app')(mock.event);
    assert.equal(first.ok, true);
    assert.equal(relaunched, 1);

    const second = await handlers.get('neko:restart-app')(mock.event);
    assert.equal(second.ok, false);
    assert.match(second.error, /操作过于频繁/);

    await new Promise((r) => setTimeout(r, 180));
    assert.equal(exitedWith, 0);
  });
});
