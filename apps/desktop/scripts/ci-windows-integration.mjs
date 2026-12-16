import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const require = createRequire(import.meta.url);
const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(desktopRoot, '../..');
const webRoot = path.join(repoRoot, 'web');
const driverScript = path.join(desktopRoot, 'scripts/ci-windows-electron-driver.mjs');

const evidenceDir = process.env.WINDOWS_EVIDENCE_DIR
  || path.join(os.tmpdir(), 'windows-acceptance-evidence');

const BACKEND_PORT = 18801;
const FRONTEND_PORT = 18802;
const BACKEND_URL = `http://127.0.0.1:${BACKEND_PORT}`;
const FRONTEND_URL = `http://127.0.0.1:${FRONTEND_PORT}`;

const EMPTY_CATALOG_SERVICES = Object.fromEntries(
  ['llm', 'task', 'embedding', 'search', 'tts', 'stt', 'imagegen', 'videogen'].map(service => [
    service,
    { active_profile_id: null, active_model_id: null, profiles: [] },
  ]),
);

async function loadModuleInventory() {
  const manifestsDir = path.join(repoRoot, 'deeptutor/modules/manifests');
  const names = (await readdir(manifestsDir)).filter(name => name.endsWith('.json'));
  const modules = [];
  for (const name of names) {
    const manifest = JSON.parse(await readFile(path.join(manifestsDir, name), 'utf8'));
    modules.push({
      id: manifest.id,
      installed: true,
      enabled: true,
      ready: true,
      navigation: manifest.navigation,
      issues: [],
    });
  }
  return { modules };
}

async function startMockBackendServer() {
  const moduleInventory = await loadModuleInventory();
  let currentTheme = 'snow';
  const apiHits = new Map();

  const sampleSessions = [
    {
      id: 'win-accept-session-1',
      session_id: 'win-accept-session-1',
      title: 'Linear Algebra Eigenvalues Review',
      created_at: 1734200000,
      updated_at: 1734203600,
      status: 'completed',
      content_workspace_id: '',
      preferences: { capability: 'chat', language: 'en' },
      active_turns: [],
      message_count: 2,
      last_message: 'Walk through spectral decomposition on symmetric matrices.',
    },
    {
      id: 'win-accept-session-2',
      session_id: 'win-accept-session-2',
      title: 'Windows Native Shell Acceptance Notes',
      created_at: 1734210000,
      updated_at: 1734213600,
      status: 'completed',
      content_workspace_id: '',
      preferences: { capability: 'chat', language: 'en' },
      active_turns: [],
      message_count: 1,
      last_message: 'Verify Win32 SendInput shortcuts and HiDPI scaling.',
    },
  ];

  const server = createServer(async (req, res) => {
    const parsed = new URL(req.url || '/', BACKEND_URL);
    const pathname = parsed.pathname;
    apiHits.set(pathname, (apiHits.get(pathname) ?? 0) + 1);

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    let rawBody = '';
    for await (const chunk of req) rawBody += chunk;

    const sendJson = (payload, status = 200) => {
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(payload));
    };

    if (pathname === '/health/live' || pathname === '/health/ready') {
      return sendJson({ status: 'ok', ready: true });
    }
    if (pathname === '/__ci/theme' && req.method === 'POST') {
      try { currentTheme = JSON.parse(rawBody).theme || 'snow'; } catch {}
      return sendJson({ ok: true, theme: currentTheme });
    }
    if (pathname === '/api/modules') return sendJson(moduleInventory);
    if (pathname === '/api/auth/status') {
      return sendJson({ enabled: false, authenticated: true, is_admin: true, preset: null });
    }
    if (pathname === '/api/settings' || pathname === '/api/settings/ui') {
      if (req.method === 'PUT' || req.method === 'PATCH') {
        try {
          const patch = JSON.parse(rawBody || '{}');
          if (patch.theme) currentTheme = patch.theme;
        } catch {}
      }
      return sendJson({
        ui: {
          theme: currentTheme,
          language: 'en',
          response_language: 'en',
          code_block_theme: 'github',
          code_block_show_line_numbers: true,
          code_block_wrap_long_lines: true,
        },
        catalog: { version: 1, connections: [], services: EMPTY_CATALOG_SERVICES },
        providers: { llm: [] },
        connection_targets: [],
      });
    }
    if (pathname === '/api/settings/readiness') {
      return sendJson({
        schema_version: 'deeptutor.settings-readiness/v2',
        ok: true,
        summary: {},
        rows: [],
        notices: [],
      });
    }
    if (pathname === '/api/settings/draft') return sendJson({ draft: null });
    if (pathname === '/api/settings/chat-response-timeout') return sendJson({ chat_response_timeout: 300 });
    if (pathname === '/api/settings/chat-starters') {
      return sendJson({
        settings: { trace_count: 5, ask_hint_enabled: true },
        bounds: { trace_count: { min: 1, max: 50 } },
      });
    }
    if (pathname === '/api/settings/voice-autoplay') return sendJson({ voice_autoplay: false });
    if (pathname === '/api/settings/voice-math-speak') return sendJson({ voice_math_speak: true });
    if (pathname === '/api/settings/display') return sendJson({});
    if (pathname === '/api/system/status') return sendJson({ backend: { status: 'online' } });
    if (pathname === '/api/settings/llm-options' || pathname.includes('llm/options')) {
      return sendJson({
        options: [
          {
            id: 'local-preview',
            profile_id: 'local-preview',
            model_id: 'deeptutor-preview',
            label: 'DeepTutor Preview',
            provider: 'openai',
          },
        ],
        active: 'local-preview',
      });
    }
    if (pathname === '/api/settings/workspace/resources') {
      return sendJson({ skills: [], mcp: [], knowledge_bases: [] });
    }
    if (pathname === '/api/settings/workspace/registrations' || pathname === '/api/workspaces') {
      return sendJson({ workspaces: [] });
    }
    if (pathname === '/api/settings/page-customization' || pathname.startsWith('/api/settings/page-customization/')) {
      return sendJson({
        chat: {
          hidden_modes: [],
          controls: { skills: true, mcp: true, partners: true, preferences: true, voice: true },
          starters: {},
        },
        learning: { hidden_features: [] },
      });
    }
    if (pathname === '/api/capabilities' || pathname === '/api/capabilities/registered') {
      return sendJson({ capabilities: ['chat'] });
    }
    if (pathname === '/api/sessions') return sendJson({ sessions: sampleSessions });
    if (pathname.startsWith('/api/sessions/')) {
      const id = pathname.split('/')[3];
      const match = sampleSessions.find(s => s.id === id) ?? sampleSessions[0];
      return sendJson({ ...match, messages: [] });
    }
    if (pathname === '/api/dashboard/learning-index') {
      return sendJson({
        sources: { books: [], mastery: [], reading: [], watching: [], practice: [] },
        failed: [],
      });
    }
    if (pathname.startsWith('/api/dashboard/source-library')) return sendJson({ items: [] });
    if (pathname === '/api/dashboard/suggestions') return sendJson({ suggestions: [] });
    if (pathname === '/api/partners/navigation') {
      return sendJson({ partners: [], groups: [], sessions: [], unavailable: [] });
    }
    if (pathname === '/api/task-board/events') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream');
      res.end('\n');
      return;
    }
    if (pathname === '/api/task-board') return sendJson({ tasks: [] });
    if (pathname === '/api/notes' || pathname.startsWith('/api/notes/')) return sendJson({ notes: [], items: [] });
    if (pathname === '/api/notebooks' || pathname.startsWith('/api/notebooks/')) return sendJson({ notebooks: [], records: [] });
    if (pathname === '/api/books' || pathname.startsWith('/api/books/')) return sendJson({ books: [] });
    if (pathname === '/api/files' || pathname.startsWith('/api/files/')) return sendJson({ files: [] });
    if (pathname === '/api/folders' || pathname.startsWith('/api/folders/')) return sendJson({ folders: [] });
    if (pathname === '/api/engines') return sendJson({ engines: [] });
    if (pathname === '/api/catalog') return sendJson({ items: [], skills: [], personas: [], mcp: [] });
    if (
      pathname === '/api/mastery-paths/topics/index'
      || pathname === '/api/reading/workspaces/index'
      || pathname === '/api/space/mcp/servers'
      || pathname === '/api/partner-groups'
      || pathname.includes('partners')
      || pathname.includes('personas')
    ) {
      return sendJson([]);
    }
    if (pathname.includes('tools')) return sendJson({ tools: [] });
    if (pathname.includes('knowledge')) return sendJson({ knowledge_bases: [], tasks: [] });
    if (pathname.includes('skills')) return sendJson({ skills: [] });
    if (pathname.includes('tags')) return sendJson({ tags: [] });
    if (pathname.includes('activities')) return sendJson({ activities: [] });
    if (pathname.includes('settings')) return sendJson({});
    return sendJson({});
  });

  server.listen(BACKEND_PORT, '127.0.0.1');
  await once(server, 'listening');
  return {
    server,
    setTheme(theme) { currentTheme = theme; },
    getApiHitSummary() { return Object.fromEntries(apiHits.entries()); },
  };
}

async function waitHttpReady(url, child, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`Server process exited early with code ${child.exitCode}`);
    }
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {}
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function extractDesktopUnitReports() {
  const logFile = path.join(evidenceDir, 'desktop-npm-test.log');
  try {
    const raw = await readFile(logFile, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const match = /^\s*#\s*(\{.+\})\s*$/.exec(line);
      if (!match) continue;
      try {
        const obj = JSON.parse(match[1]);
        if (obj.applicationMenuLabels && obj.editors) {
          await writeFile(path.join(evidenceDir, 'editing-shortcuts-report.json'), JSON.stringify(obj, null, 2));
        } else if (obj.osProbe && obj.scales) {
          await writeFile(path.join(evidenceDir, 'display-scaling-report.json'), JSON.stringify(obj, null, 2));
        } else if (obj.osMonitorProbe && obj.scenarios) {
          await writeFile(path.join(evidenceDir, 'mixed-dpi-report.json'), JSON.stringify(obj, null, 2));
        }
      } catch {}
    }
  } catch (error) {
    console.warn('Could not parse desktop-npm-test.log diagnostics:', error.message);
  }
}

async function main() {
  await mkdir(evidenceDir, { recursive: true });
  await extractDesktopUnitReports();

  console.log('[ci-windows] Starting loopback mock DeepTutor API server on', BACKEND_URL);
  const mockBackend = await startMockBackendServer();

  const standaloneServer = path.join(webRoot, '.next/standalone/server.js');
  console.log('[ci-windows] Starting production Next.js standalone server:', standaloneServer);
  const nextLogs = [];
  const nextProc = spawn(process.execPath, [standaloneServer], {
    cwd: path.dirname(standaloneServer),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      HOSTNAME: '127.0.0.1',
      PORT: String(FRONTEND_PORT),
      BACKEND_PORT: String(BACKEND_PORT),
      DEEPTUTOR_API_BASE_URL: BACKEND_URL,
      NEXT_PUBLIC_API_BASE: BACKEND_URL,
      NEXT_PUBLIC_AUTH_ENABLED: 'false',
      DEEPTUTOR_AUTH_ENABLED: 'false',
      NEXT_TELEMETRY_DISABLED: '1',
    },
  });
  nextProc.stdout.on('data', chunk => {
    nextLogs.push(chunk.toString());
    if (nextLogs.length > 80) nextLogs.shift();
  });
  nextProc.stderr.on('data', chunk => {
    nextLogs.push(chunk.toString());
    if (nextLogs.length > 80) nextLogs.shift();
  });

  try {
    await waitHttpReady(`${FRONTEND_URL}/chat`, nextProc, 60_000);
    console.log('[ci-windows] Production Next.js /chat ready at', FRONTEND_URL);

    const electronBin = require('electron');
    const passes = [
      {
        name: '100pct-light',
        scale: 1,
        dpiArgs: [], // Zero DPI flags: genuine native 100% (96 DPI) OS desktop scaling!
        theme: 'snow',
        exerciseRoutes: true,
        exerciseShortcuts: true,
        screenshots: {
          chat: path.join(evidenceDir, 'win-100pct-light-chat.png'),
          space: path.join(evidenceDir, 'win-100pct-light-space.png'),
        },
      },
      {
        name: '100pct-dark',
        scale: 1,
        dpiArgs: [], // Zero DPI flags: genuine native 100% (96 DPI) OS desktop scaling!
        theme: 'dark',
        exerciseRoutes: false,
        exerciseShortcuts: false,
        screenshots: {
          chat: path.join(evidenceDir, 'win-100pct-dark-chat.png'),
        },
      },
      {
        name: '125pct-light',
        scale: 1.25,
        dpiArgs: ['--high-dpi-support=1', '--force-device-scale-factor=1.25'],
        theme: 'snow',
        exerciseRoutes: false,
        exerciseShortcuts: false,
        screenshots: {
          chat: path.join(evidenceDir, 'win-125pct-light-chat.png'),
        },
      },
      {
        name: '150pct-light',
        scale: 1.5,
        dpiArgs: ['--high-dpi-support=1', '--force-device-scale-factor=1.5'],
        theme: 'snow',
        exerciseRoutes: true,
        exerciseShortcuts: false,
        screenshots: {
          chat: path.join(evidenceDir, 'win-150pct-light-chat.png'),
        },
      },
      {
        name: '150pct-dark',
        scale: 1.5,
        dpiArgs: ['--high-dpi-support=1', '--force-device-scale-factor=1.5'],
        theme: 'dark',
        exerciseRoutes: false,
        exerciseShortcuts: false,
        screenshots: {
          chat: path.join(evidenceDir, 'win-150pct-dark-chat.png'),
        },
      },
    ];

    const passReports = [];
    for (const pass of passes) {
      console.log(`[ci-windows] Running Open DeepTutor + Next.js pass: ${pass.name}`);
      mockBackend.setTheme(pass.theme);
      const tempHome = await mkdtemp(path.join(os.tmpdir(), `deeptutor-ci-${pass.name}-`));
      const reportFile = path.join(tempHome, 'pass-report.json');
      const env = {
        ...process.env,
        OPEN_DEEPTUTOR_TEST_HOME: tempHome,
        CI_NEXT_FRONTEND_URL: FRONTEND_URL,
        CI_MOCK_BACKEND_URL: BACKEND_URL,
        CI_PASS_REPORT_FILE: reportFile,
        CI_PASS_CONFIG: JSON.stringify(pass),
      };
      delete env.ELECTRON_RUN_AS_NODE;

      try {
        await exec(electronBin, [...pass.dpiArgs, driverScript], {
          env,
          timeout: 120_000,
          maxBuffer: 2 * 1024 * 1024,
        });
        const report = JSON.parse(await readFile(reportFile, 'utf8'));
        passReports.push({ name: pass.name, dpiArgs: pass.dpiArgs, ...report });
      } catch (error) {
        throw new Error(
          `Pass ${pass.name} failed:\nSTDOUT:\n${error.stdout ?? ''}\nSTDERR:\n${error.stderr ?? ''}\nNEXT LOGS:\n${nextLogs.join('')}`,
        );
      } finally {
        await rm(tempHome, { recursive: true, force: true }).catch(() => {});
      }
    }

    const expectedScreenshots = [
      'win-100pct-light-chat.png',
      'win-100pct-dark-chat.png',
      'win-100pct-light-space.png',
      'win-125pct-light-chat.png',
      'win-150pct-light-chat.png',
      'win-150pct-dark-chat.png',
    ];
    const screenshotFiles = [];
    for (const file of expectedScreenshots) {
      const full = path.join(evidenceDir, file);
      const info = await stat(full);
      assert.ok(info.size > 5000, `Screenshot ${file} unexpectedly small (${info.size} bytes)`);
      screenshotFiles.push({ file, bytes: info.size });
    }

    const combined = {
      generatedAt: new Date().toISOString(),
      passes: passReports,
      screenshots: screenshotFiles,
      apiHits: mockBackend.getApiHitSummary(),
    };
    await writeFile(
      path.join(evidenceDir, 'nextjs-windows-integration-report.json'),
      JSON.stringify(combined, null, 2),
    );
    console.log('[ci-windows] All 5 Next.js Windows passes and 6 PNG screenshots succeeded.');
  } finally {
    nextProc.kill();
    mockBackend.server.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
