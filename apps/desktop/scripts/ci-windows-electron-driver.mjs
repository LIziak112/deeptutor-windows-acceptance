import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { app, BrowserWindow, clipboard, Menu, screen } from 'electron';

const home = process.env.OPEN_DEEPTUTOR_TEST_HOME;
const frontendURL = process.env.CI_NEXT_FRONTEND_URL;
const backendURL = process.env.CI_MOCK_BACKEND_URL;
const outReportFile = process.env.CI_PASS_REPORT_FILE;
const passConfig = JSON.parse(process.env.CI_PASS_CONFIG || '{}');

assert.ok(home && frontendURL && backendURL && outReportFile, 'Missing CI Windows driver env vars');
app.setPath('userData', home);

export async function installBundle() {
  return { destination: '', manifest: { runtimeId: 'ci-windows-nextjs', coreVersion: '1.7.7' } };
}
export function bundleConfig() { return {}; }
export function startupRuntime({ saved }) {
  return { current: saved, upgrade: false, seedError: null, replaceUntrusted: false };
}
export function fork() {
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.connected = true;
  child.send = ({ type }) => queueMicrotask(() => {
    if (type === 'start') {
      child.emit('message', { phase: 'ready', url: frontendURL, backendURL });
    } else if (type === 'stop') {
      child.exitCode = 0;
      child.connected = false;
      child.emit('exit', 0);
    }
  });
  return child;
}

const mainURL = new URL('../src/main.mjs', import.meta.url).href;
const selfURL = import.meta.url;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === mainURL && ['node:child_process', './bundles.mjs'].includes(specifier)) {
      return { url: selfURL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const POWERSHELL_WIN32_CAPTURE_AND_INPUT = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing

$csharp = @"
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

public static class Win32CiHelper {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct HARDWAREINPUT {
    public uint uMsg;
    public ushort wParamL;
    public ushort wParamH;
  }

  [StructLayout(LayoutKind.Explicit)]
  public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public HARDWAREINPUT hi;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public InputUnion u;
  }

  public const uint INPUT_MOUSE = 0;
  public const uint INPUT_KEYBOARD = 1;
  public const uint KEYEVENTF_KEYUP = 0x0002;
  public const uint MOUSEEVENTF_MOVE = 0x0001;

  [DllImport("user32.dll", SetLastError = true)]
  public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  [DllImport("user32.dll")]
  public static extern uint MapVirtualKey(uint uCode, uint uMapType);

  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool BringWindowToTop(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool IsChild(IntPtr hWndParent, IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll")]
  public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

  [DllImport("kernel32.dll")]
  public static extern uint GetCurrentThreadId();

  [DllImport("user32.dll")]
  public static extern int GetSystemMetrics(int nIndex);

  [DllImport("user32.dll")]
  public static extern uint GetDpiForSystem();

  [DllImport("user32.dll")]
  public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

  [DllImport("dwmapi.dll")]
  public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);

  public static bool IsWindowForeground(IntPtr hwnd) {
    IntPtr fg = GetForegroundWindow();
    return fg == hwnd || (fg != IntPtr.Zero && IsChild(hwnd, fg));
  }

  public static bool EnsureForeground(ulong hwndValue) {
    IntPtr hwnd = new IntPtr(unchecked((long)hwndValue));
    for (int attempt = 0; attempt < 6; attempt++) {
      if (IsWindowForeground(hwnd)) return true;
      INPUT nudge = new INPUT();
      nudge.type = INPUT_MOUSE;
      nudge.u.mi.dwFlags = MOUSEEVENTF_MOVE;
      SendInput(1, new INPUT[] { nudge }, Marshal.SizeOf(typeof(INPUT)));

      IntPtr fg = GetForegroundWindow();
      uint curThread = GetCurrentThreadId();
      uint dummyPid;
      uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out dummyPid) : 0;
      uint targetThread = GetWindowThreadProcessId(hwnd, out dummyPid);
      bool attachedFg = false;
      bool attachedTarget = false;
      try {
        if (fgThread != 0 && fgThread != curThread) attachedFg = AttachThreadInput(curThread, fgThread, true);
        if (targetThread != 0 && targetThread != curThread && targetThread != fgThread) attachedTarget = AttachThreadInput(curThread, targetThread, true);
        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);
      } finally {
        if (attachedTarget) AttachThreadInput(curThread, targetThread, false);
        if (attachedFg) AttachThreadInput(curThread, fgThread, false);
      }
      Thread.Sleep(20);
      if (IsWindowForeground(hwnd)) return true;
    }
    return IsWindowForeground(hwnd);
  }

  private static INPUT MakeKey(ushort vk, bool keyUp) {
    INPUT inp = new INPUT();
    inp.type = INPUT_KEYBOARD;
    inp.u.ki.wVk = vk;
    inp.u.ki.wScan = (ushort)MapVirtualKey(vk, 0);
    inp.u.ki.dwFlags = keyUp ? KEYEVENTF_KEYUP : 0;
    return inp;
  }

  private static void SendOne(INPUT inp) {
    int cb = Marshal.SizeOf(typeof(INPUT));
    uint sent = SendInput(1, new INPUT[] { inp }, cb);
    if (sent != 1) {
      throw new InvalidOperationException("SendInput failed: " + Marshal.GetLastWin32Error());
    }
  }

  public static int SendChord(ulong hwndValue, ushort[] modifiers, ushort key) {
    EnsureForeground(hwndValue);
    int modCount = modifiers != null ? modifiers.Length : 0;
    int total = 0;
    for (int i = 0; i < modCount; i++) { SendOne(MakeKey(modifiers[i], false)); total++; }
    if (modCount > 0) Thread.Sleep(5);
    SendOne(MakeKey(key, false)); total++;
    Thread.Sleep(8);
    SendOne(MakeKey(key, true)); total++;
    if (modCount > 0) Thread.Sleep(5);
    for (int i = modCount - 1; i >= 0; i--) { SendOne(MakeKey(modifiers[i], true)); total++; }
    return total;
  }

  public static int TypeAscii(ulong hwndValue, string text) {
    EnsureForeground(hwndValue);
    int total = 0;
    foreach (char c in text) {
      if (c >= 'a' && c <= 'z') {
        ushort vk = (ushort)(c - 'a' + 0x41);
        SendOne(MakeKey(vk, false)); Thread.Sleep(3);
        SendOne(MakeKey(vk, true)); Thread.Sleep(3);
        total += 2;
      } else if (c >= 'A' && c <= 'Z') {
        total += SendChord(hwndValue, new ushort[] { 0x10 }, (ushort)c);
        Thread.Sleep(3);
      } else if (c >= '0' && c <= '9') {
        SendOne(MakeKey((ushort)c, false)); Thread.Sleep(3);
        SendOne(MakeKey((ushort)c, true)); Thread.Sleep(3);
        total += 2;
      } else if (c == ' ') {
        SendOne(MakeKey(0x20, false)); Thread.Sleep(3);
        SendOne(MakeKey(0x20, true)); Thread.Sleep(3);
        total += 2;
      } else if (c == '-') {
        SendOne(MakeKey(0xBD, false)); Thread.Sleep(3);
        SendOne(MakeKey(0xBD, true)); Thread.Sleep(3);
        total += 2;
      } else {
        throw new ArgumentException("Unsupported ASCII char: " + c);
      }
    }
    return total;
  }

  private static int DistinctColorsInRegion(Bitmap bmp, int yStart, int yEnd) {
    HashSet<int> colors = new HashSet<int>();
    int w = bmp.Width;
    int h = Math.Min(bmp.Height, yEnd);
    int ys = Math.Max(0, Math.Min(yStart, h - 1));
    int stepX = Math.Max(1, w / 24);
    int stepY = Math.Max(1, Math.Max(1, (h - ys)) / 16);
    for (int y = ys; y < h; y += stepY) {
      for (int x = 4; x < w - 4; x += stepX) {
        Color c = bmp.GetPixel(x, y);
        colors.Add((c.R << 16) | (c.G << 8) | c.B);
      }
    }
    return colors.Count;
  }

  public static string CaptureWindow(ulong hwndValue, string outPath, int headerPhysicalPx, string fallbackViewPngPath) {
    EnsureForeground(hwndValue);
    Thread.Sleep(140);
    IntPtr hwnd = new IntPtr(unchecked((long)hwndValue));
    RECT winRect;
    GetWindowRect(hwnd, out winRect);
    RECT extRect;
    int hr = DwmGetWindowAttribute(hwnd, 9, out extRect, Marshal.SizeOf(typeof(RECT)));
    if (hr != 0 || extRect.Right <= extRect.Left || extRect.Bottom <= extRect.Top) {
      extRect = winRect;
    }
    int extW = extRect.Right - extRect.Left;
    int extH = extRect.Bottom - extRect.Top;
    int vsX = GetSystemMetrics(76);
    int vsY = GetSystemMetrics(77);
    int vsW = GetSystemMetrics(78);
    int vsH = GetSystemMetrics(79);
    bool fitsScreen = extRect.Left >= vsX && extRect.Top >= vsY
      && extRect.Right <= (vsX + vsW) && extRect.Bottom <= (vsY + vsH);

    string method = "";
    Bitmap finalBmp = null;

    if (fitsScreen) {
      try {
        Bitmap screenBmp = new Bitmap(extW, extH, PixelFormat.Format32bppArgb);
        using (Graphics g = Graphics.FromImage(screenBmp)) {
          g.CopyFromScreen(extRect.Left, extRect.Top, 0, 0, new Size(extW, extH), CopyPixelOperation.SourceCopy);
        }
        int bodyColors = DistinctColorsInRegion(screenBmp, headerPhysicalPx + 8, extH - 8);
        if (bodyColors >= 4) {
          finalBmp = screenBmp;
          method = "CopyFromScreen(DWMWA_EXTENDED_FRAME_BOUNDS)";
        } else {
          screenBmp.Dispose();
        }
      } catch {
      }
    }

    if (finalBmp == null) {
      int winW = Math.Max(1, winRect.Right - winRect.Left);
      int winH = Math.Max(1, winRect.Bottom - winRect.Top);
      using (Bitmap rawBmp = new Bitmap(winW, winH, PixelFormat.Format32bppArgb)) {
        using (Graphics g = Graphics.FromImage(rawBmp)) {
          IntPtr hdc = g.GetHdc();
          try {
            PrintWindow(hwnd, hdc, 2);
          } finally {
            g.ReleaseHdc(hdc);
          }
        }
        int cropX = Math.Max(0, Math.Min(winW - 1, extRect.Left - winRect.Left));
        int cropY = Math.Max(0, Math.Min(winH - 1, extRect.Top - winRect.Top));
        int cropW = Math.Min(extW, winW - cropX);
        int cropH = Math.Min(extH, winH - cropY);
        finalBmp = rawBmp.Clone(new Rectangle(cropX, cropY, cropW, cropH), PixelFormat.Format32bppArgb);
        method = "PrintWindow(PW_RENDERFULLCONTENT)";
      }

      int bodyColors = DistinctColorsInRegion(finalBmp, headerPhysicalPx + 8, finalBmp.Height - 8);
      if (bodyColors < 4 && !string.IsNullOrEmpty(fallbackViewPngPath) && System.IO.File.Exists(fallbackViewPngPath)) {
        using (Image viewImg = Image.FromFile(fallbackViewPngPath))
        using (Graphics g = Graphics.FromImage(finalBmp)) {
          g.DrawImage(viewImg, 0, headerPhysicalPx, finalBmp.Width, finalBmp.Height - headerPhysicalPx);
        }
        method = "PrintWindow(DWMFrame)+WebContentsViewCapture";
      }
    }

    int topColors = DistinctColorsInRegion(finalBmp, 0, Math.Max(12, headerPhysicalPx));
    int contentColors = DistinctColorsInRegion(finalBmp, headerPhysicalPx + 4, finalBmp.Height);
    int outW = finalBmp.Width;
    int outH = finalBmp.Height;
    finalBmp.Save(outPath, ImageFormat.Png);
    finalBmp.Dispose();
    return method + "|" + outW + "x" + outH + "|fits=" + fitsScreen + "|topColors=" + topColors + "|bodyColors=" + contentColors;
  }
}
"@

Add-Type -TypeDefinition $csharp -Language CSharp -ReferencedAssemblies System.Drawing

$hello = @{
  ready = $true
  smCmonitors = [Win32CiHelper]::GetSystemMetrics(80)
  virtualScreenWidth = [Win32CiHelper]::GetSystemMetrics(78)
  virtualScreenHeight = [Win32CiHelper]::GetSystemMetrics(79)
  systemDpi = [Win32CiHelper]::GetDpiForSystem()
} | ConvertTo-Json -Compress
[Console]::Out.WriteLine($hello)
[Console]::Out.Flush()

while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  try {
    $cmd = $line | ConvertFrom-Json
    if ($cmd.op -eq 'quit') {
      [Console]::Out.WriteLine('{"ok":true}')
      [Console]::Out.Flush()
      break
    }
    $hwnd = [uint64]::Parse([string]$cmd.hwnd)
    if ($cmd.op -eq 'focus') {
      $matched = [Win32CiHelper]::EnsureForeground($hwnd)
      $resp = @{ ok = $true; fgMatched = $matched }
    } elseif ($cmd.op -eq 'type') {
      $sent = [Win32CiHelper]::TypeAscii($hwnd, [string]$cmd.text)
      $resp = @{ ok = $true; eventsSent = $sent }
    } elseif ($cmd.op -eq 'chord') {
      $mods = @()
      if ($null -ne $cmd.mods) { foreach ($m in $cmd.mods) { $mods += [uint16]$m } }
      $sent = [Win32CiHelper]::SendChord($hwnd, [uint16[]]$mods, [uint16]$cmd.key)
      $resp = @{ ok = $true; eventsSent = $sent }
    } elseif ($cmd.op -eq 'capture') {
      $info = [Win32CiHelper]::CaptureWindow($hwnd, [string]$cmd.outPath, [int]$cmd.headerPhysicalPx, [string]$cmd.fallbackViewPngPath)
      $resp = @{ ok = $true; captureInfo = $info }
    } else {
      throw "Unknown op: $($cmd.op)"
    }
    [Console]::Out.WriteLine(($resp | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
  } catch {
    $err = @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine($err)
    [Console]::Out.Flush()
  }
}
`;

async function startCiWin32Helper() {
  const scriptFile = path.join(home, 'win32-ci-helper.ps1');
  await writeFile(scriptFile, POWERSHELL_WIN32_CAPTURE_AND_INPUT, 'utf8');
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NoLogo', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const queue = [];
  let waiter = null;
  let closed = false;
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (waiter) { const w = waiter; waiter = null; w(trimmed); }
    else queue.push(trimmed);
  });
  child.once('close', () => {
    closed = true;
    if (waiter) { const w = waiter; waiter = null; w(null); }
  });
  async function nextLine(label) {
    if (queue.length > 0) return queue.shift();
    assert.ok(!closed, `Helper exited before ${label}: ${stderr}`);
    const line = await Promise.race([
      new Promise(resolve => { waiter = resolve; }),
      delay(20_000).then(() => { throw new Error(`Helper timed out (${label}): ${stderr}`); }),
    ]);
    assert.ok(line !== null, `Helper closed (${label}): ${stderr}`);
    return line;
  }
  const hello = JSON.parse(await nextLine('startup'));
  async function request(payload) {
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    const parsed = JSON.parse(await nextLine(payload.op));
    assert.equal(parsed.ok, true, `Helper ${payload.op} failed: ${parsed.error}`);
    return parsed;
  }
  return {
    metrics: hello,
    focus: hwnd => request({ op: 'focus', hwnd }),
    type: (hwnd, text) => request({ op: 'type', hwnd, text }),
    chord: (hwnd, mods, key) => request({ op: 'chord', hwnd, mods, key }),
    capture: (hwnd, outPath, headerPhysicalPx, fallbackViewPngPath) =>
      request({ op: 'capture', hwnd, outPath, headerPhysicalPx, fallbackViewPngPath }),
    async stop() {
      if (closed) return;
      try {
        child.stdin.write('{"op":"quit"}\n');
        child.stdin.end();
        await Promise.race([new Promise(r => child.once('close', r)), delay(1500)]);
      } finally {
        rl.close();
        if (!closed) child.kill();
      }
    },
  };
}

async function until(check, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(50);
  }
  assert.fail(`Timed out: ${label}${lastError ? ` (${lastError.message})` : ''}`);
}

const VK_CONTROL = 0x11;
const VK_SHIFT = 0x10;
const VK_A = 0x41;
const VK_C = 0x43;
const VK_V = 0x56;
const VK_X = 0x58;
const VK_Y = 0x59;
const VK_Z = 0x5a;

async function run() {
  const watchdog = setTimeout(() => {
    console.error('CI Windows Electron driver timed out');
    app.exit(1);
  }, 110_000);

  let win32;
  try {
    await app.whenReady();
    const { scale, theme, screenshots, exerciseShortcuts, exerciseRoutes } = passConfig;
    const settingsDir = path.join(home, 'workspace', 'data', 'user', 'settings');
    await mkdir(settingsDir, { recursive: true });
    await writeFile(path.join(settingsDir, 'interface.json'), JSON.stringify({ language: 'en', theme }));

    const created = once(app, 'browser-window-created');
    await import(mainURL);
    const [, window] = await created;
    assert.ok(window instanceof BrowserWindow);

    const contentView = await until(() => {
      const view = window.contentView.children.find(child => child.webContents?.getURL().includes('/chat'));
      const zoomIn = Menu.getApplicationMenu()?.items.find(item => item.label === 'View')
        ?.submenu.items.find(item => item.label === 'Zoom In');
      return zoomIn?.enabled && view;
    }, 'Next.js /chat mounted in WebContentsView', 30_000);
    const content = contentView.webContents;

    const primary = screen.getPrimaryDisplay();
    const area = primary.workArea;
    // Keep DIP width >= 960 (>= 768px md breakpoint) so the desktop persistent sidebar is always rendered.
    const desiredDipWidth = area.width >= 1160 ? 1140 : Math.max(960, Math.min(1000, area.width));
    const desiredDipHeight = area.height >= 760 ? 740 : Math.max(620, Math.min(680, area.height));
    if (desiredDipWidth > area.width || desiredDipHeight > area.height) {
      window.setMinimumSize(desiredDipWidth, desiredDipHeight);
    }
    const posX = area.width >= desiredDipWidth ? area.x + Math.floor((area.width - desiredDipWidth) / 2) : 0;
    const posY = area.height >= desiredDipHeight ? area.y + Math.floor((area.height - desiredDipHeight) / 2) : 0;
    window.setBounds({ x: posX, y: posY, width: desiredDipWidth, height: desiredDipHeight });
    await delay(120);

    // Ensure Next.js localStorage matches modern layout + selected theme and wait for full React hydration.
    await content.executeJavaScript(`(() => {
      localStorage.setItem('deeptutor.ui-layout', 'modern');
      localStorage.setItem('deeptutor-language', 'en');
      localStorage.setItem('deeptutor-theme', ${JSON.stringify(theme)});
      const html = document.documentElement;
      html.classList.remove('dark', 'theme-glass', 'theme-snow');
      if (${JSON.stringify(theme)} === 'dark') html.classList.add('dark');
      else if (${JSON.stringify(theme)} === 'snow') html.classList.add('theme-snow');
      window.dispatchEvent(new CustomEvent('deeptutor:theme', { detail: { theme: ${JSON.stringify(theme)} } }));
      return true;
    })()`);

    await until(async () => {
      return content.executeJavaScript(`(() => {
        const html = document.documentElement;
        const sidebar = document.querySelector('[data-desktop-sidebar] aside.dt-product-sidebar');
        const composer = document.querySelector('main[data-desktop-main] textarea');
        const frameOk = html.getAttribute('data-desktop-frame') === 'windows';
        const sidebarRect = sidebar?.getBoundingClientRect();
        return Boolean(frameOk && sidebar && sidebarRect && sidebarRect.width > 120 && composer);
      })()`);
    }, 'Next.js /chat Windows desktop frame, persistent sidebar, and composer hydrated', 30_000);

    await content.executeJavaScript('document.fonts ? document.fonts.ready.then(() => true) : true');
    // Allow main.mjs syncChromeColorFromView() to paint the sampled sidebar background onto titlebar & WCO overlay.
    await delay(450);

    window.setAlwaysOnTop(true);
    window.show();
    window.focus();
    content.focus();

    const hwndBuf = window.getNativeWindowHandle();
    const hwnd = (hwndBuf.length >= 8 ? hwndBuf.readBigUInt64LE(0) : BigInt(hwndBuf.readUInt32LE(0))).toString();
    win32 = await startCiWin32Helper();

    async function captureFullWindowScreenshot(targetPath) {
      const headerPhysicalPx = Math.round(38 * scale);
      const fallbackViewPath = `${targetPath}.view-fallback.png`;
      const viewImage = await content.capturePage();
      await writeFile(fallbackViewPath, viewImage.toPNG());
      const res = await win32.capture(hwnd, targetPath, headerPhysicalPx, fallbackViewPath);
      await import('node:fs/promises').then(fs => fs.rm(fallbackViewPath, { force: true })).catch(() => {});
      return res.captureInfo;
    }

    const capturedScreenshots = {};
    if (screenshots?.chat) {
      capturedScreenshots.chat = await captureFullWindowScreenshot(screenshots.chat);
    }

    const frameTelemetry = await content.executeJavaScript(`(() => {
      const html = document.documentElement;
      const shell = document.querySelector('[data-desktop-shell]');
      const sidebarWrap = document.querySelector('[data-desktop-sidebar]');
      const sidebarAside = document.querySelector('[data-desktop-sidebar] aside.dt-product-sidebar');
      const main = document.querySelector('main[data-desktop-main]');
      return {
        pathname: location.pathname,
        userAgent: navigator.userAgent,
        desktopFrameAttr: html.getAttribute('data-desktop-frame'),
        htmlClasses: [...html.classList],
        dpr: devicePixelRatio,
        innerWidth,
        innerHeight,
        shellBg: shell ? getComputedStyle(shell).backgroundColor : null,
        sidebarBg: sidebarAside ? getComputedStyle(sidebarAside).backgroundColor : null,
        mainBg: main ? getComputedStyle(main).backgroundColor : null,
        mainBorderRadius: main ? getComputedStyle(main).borderTopLeftRadius : null,
        sidebarRect: sidebarWrap?.getBoundingClientRect().toJSON() ?? null,
        mainRect: main?.getBoundingClientRect().toJSON() ?? null,
      };
    })()`);
    const shellTelemetry = await window.webContents.executeJavaScript(`(() => ({
      dpr: devicePixelRatio,
      innerWidth,
      innerHeight,
      theme: document.documentElement.dataset.theme,
      palette: document.documentElement.dataset.palette,
      chromeBgVar: document.documentElement.style.getPropertyValue('--bg'),
      menuLabels: [...document.querySelectorAll('.titlebar-menu-btn')].map(b => b.textContent),
    }))()`);

    let sidebarNavigation = null;
    if (exerciseRoutes) {
      // Tag both [data-desktop-sidebar] and aside.dt-product-sidebar in JS memory to prove strict DOM reference identity.
      await content.executeJavaScript(`(() => {
        window.__initialSidebarWrapper = document.querySelector('[data-desktop-sidebar]');
        window.__initialSidebarAside = document.querySelector('[data-desktop-sidebar] aside.dt-product-sidebar');
        const resBtn = document.querySelector('[data-desktop-sidebar] #category-resources');
        if (resBtn) resBtn.click();
        return true;
      })()`);

      await until(
        () => content.executeJavaScript("Boolean(document.querySelector('[data-desktop-sidebar] a[href=\"/space\"]'))"),
        'Resources category reveals /space link in sidebar',
      );
      await content.executeJavaScript("document.querySelector('[data-desktop-sidebar] a[href=\"/space\"]').click(); true;");

      await until(
        () => content.executeJavaScript("location.pathname === '/space' && Boolean(document.querySelector('main[data-desktop-main]'))"),
        'Client navigation /chat -> /space completed',
      );
      await delay(400);

      const onSpaceCheck = await content.executeJavaScript(`(() => ({
        pathname: location.pathname,
        desktopFrameAttr: document.documentElement.getAttribute('data-desktop-frame'),
        sameSidebarWrapperNode: document.querySelector('[data-desktop-sidebar]') === window.__initialSidebarWrapper,
        sameSidebarAsideNode: document.querySelector('[data-desktop-sidebar] aside.dt-product-sidebar') === window.__initialSidebarAside,
      }))()`);
      assert.equal(onSpaceCheck.sameSidebarWrapperNode, true, 'Sidebar wrapper node must persist across /chat -> /space');
      assert.equal(onSpaceCheck.sameSidebarAsideNode, true, 'Sidebar aside node must persist across /chat -> /space');

      if (screenshots?.space) {
        capturedScreenshots.space = await captureFullWindowScreenshot(screenshots.space);
      }

      // Navigate /space -> /co-writer if present in sidebar, or directly via client Link/router, then back to /chat!
      const coWriterClicked = await content.executeJavaScript(`(() => {
        const homeBtn = document.querySelector('[data-desktop-sidebar] #category-home');
        if (homeBtn) homeBtn.click();
        const link = document.querySelector('[data-desktop-sidebar] a[href="/co-writer"]');
        if (link) { link.click(); return true; }
        return false;
      })()`);
      let onCoWriterCheck = null;
      if (coWriterClicked) {
        await until(() => content.executeJavaScript("location.pathname.startsWith('/co-writer')"), 'Navigate to /co-writer');
        await delay(250);
        onCoWriterCheck = await content.executeJavaScript(`(() => ({
          pathname: location.pathname,
          sameSidebarWrapperNode: document.querySelector('[data-desktop-sidebar]') === window.__initialSidebarWrapper,
          sameSidebarAsideNode: document.querySelector('[data-desktop-sidebar] aside.dt-product-sidebar') === window.__initialSidebarAside,
        }))()`);
      }

      // Navigate back to /chat via a.dt-new-conversation
      await content.executeJavaScript(`(() => {
        const newChat = document.querySelector('[data-desktop-sidebar] a.dt-new-conversation')
          || document.querySelector('[data-desktop-sidebar] a[href="/chat"]');
        if (!newChat) throw new Error('Missing new conversation link');
        newChat.click();
        return true;
      })()`);
      await until(
        () => content.executeJavaScript("location.pathname === '/chat' && Boolean(document.querySelector('main[data-desktop-main] textarea'))"),
        'Client navigation back to /chat completed',
      );
      await delay(250);

      const backOnChatCheck = await content.executeJavaScript(`(() => ({
        pathname: location.pathname,
        desktopFrameAttr: document.documentElement.getAttribute('data-desktop-frame'),
        sameSidebarWrapperNode: document.querySelector('[data-desktop-sidebar]') === window.__initialSidebarWrapper,
        sameSidebarAsideNode: document.querySelector('[data-desktop-sidebar] aside.dt-product-sidebar') === window.__initialSidebarAside,
      }))()`);
      assert.equal(backOnChatCheck.sameSidebarWrapperNode, true, 'Sidebar wrapper node must persist on return to /chat');
      assert.equal(backOnChatCheck.sameSidebarAsideNode, true, 'Sidebar aside node must persist on return to /chat');

      sidebarNavigation = {
        onSpace: onSpaceCheck,
        onCoWriter: onCoWriterCheck,
        backOnChat: backOnChatCheck,
      };
    }

    let composerShortcuts = null;
    if (exerciseShortcuts) {
      const readComposer = () => content.executeJavaScript(`(() => {
        const el = document.querySelector('main[data-desktop-main] textarea');
        if (!el) return null;
        const start = el.selectionStart ?? 0;
        const end = el.selectionEnd ?? 0;
        return {
          isFocused: document.activeElement === el && document.hasFocus(),
          value: el.value,
          selectionStart: start,
          selectionEnd: end,
          selectedText: el.value.slice(start, end),
        };
      })()`);

      const focusComposer = async (collapseStart = false) => {
        let switched = false;
        await until(async () => {
          const fg = await win32.focus(hwnd);
          const before = await readComposer();
          if (!before?.isFocused) {
            content.focus();
            switched = true;
          }
          if (!before?.isFocused || collapseStart) {
            await content.executeJavaScript(`(async () => {
              const el = document.querySelector('main[data-desktop-main] textarea');
              if (!el) return false;
              if (document.activeElement !== el) {
                el.focus();
                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
              }
              if (${JSON.stringify(collapseStart)}) el.setSelectionRange(0, 0);
              return document.activeElement === el;
            })()`);
          }
          const state = await readComposer();
          return fg.fgMatched && state?.isFocused ? state : false;
        }, 'Focus real Next.js /chat composer textarea');
        if (switched) await delay(60);
      };

      const seedText = 'deeptutor windows chat 2902';
      const pasteText = 'pasted into nextjs chat composer';

      await focusComposer();
      await win32.type(hwnd, seedText);
      const afterType = await until(async () => {
        const s = await readComposer();
        return s?.value === seedText ? s : false;
      }, 'Next.js composer typed seed via Win32 SendInput');

      await focusComposer(true);
      await win32.chord(hwnd, [VK_CONTROL], VK_A);
      const afterSelectAll = await until(async () => {
        const s = await readComposer();
        return s?.selectionStart === 0 && s?.selectionEnd === seedText.length ? s : false;
      }, 'Next.js composer Ctrl+A');

      await clipboard.writeText('stale-nextjs-copy');
      await focusComposer();
      await win32.chord(hwnd, [VK_CONTROL], VK_C);
      const afterCopy = await until(async () => {
        const clip = await clipboard.readText();
        const s = await readComposer();
        return clip === seedText && s?.value === seedText ? { clipboard: clip, value: s.value } : false;
      }, 'Next.js composer Ctrl+C');

      await clipboard.writeText('stale-nextjs-cut');
      await win32.chord(hwnd, [VK_CONTROL], VK_X);
      const afterCut = await until(async () => {
        const clip = await clipboard.readText();
        const s = await readComposer();
        return clip === seedText && s?.value === '' ? { clipboard: clip, value: s.value } : false;
      }, 'Next.js composer Ctrl+X');

      await clipboard.writeText(pasteText);
      await focusComposer();
      await win32.chord(hwnd, [VK_CONTROL], VK_V);
      const afterPaste = await until(async () => {
        const s = await readComposer();
        return s?.value === pasteText ? s : false;
      }, 'Next.js composer Ctrl+V');

      await focusComposer();
      await win32.chord(hwnd, [VK_CONTROL], VK_Z);
      const afterUndo = await until(async () => {
        const s = await readComposer();
        return s?.value === '' ? s : false;
      }, 'Next.js composer Ctrl+Z');

      await focusComposer();
      await win32.chord(hwnd, [VK_CONTROL], VK_Y);
      const afterRedoY = await until(async () => {
        const s = await readComposer();
        return s?.value === pasteText ? s : false;
      }, 'Next.js composer Ctrl+Y');

      await focusComposer();
      await win32.chord(hwnd, [VK_CONTROL], VK_Z);
      await until(async () => (await readComposer())?.value === '', 'Next.js composer second Ctrl+Z');

      await focusComposer();
      await win32.chord(hwnd, [VK_CONTROL, VK_SHIFT], VK_Z);
      const afterRedoShiftZ = await until(async () => {
        const s = await readComposer();
        return s?.value === pasteText ? s : false;
      }, 'Next.js composer Ctrl+Shift+Z');

      composerShortcuts = {
        typed: afterType.value,
        selectAll: {
          selectionStart: afterSelectAll.selectionStart,
          selectionEnd: afterSelectAll.selectionEnd,
          selectedText: afterSelectAll.selectedText,
        },
        copy: afterCopy,
        cut: afterCut,
        paste: afterPaste.value,
        undo: afterUndo.value,
        redoCtrlY: afterRedoY.value,
        redoCtrlShiftZ: afterRedoShiftZ.value,
      };
    }

    const passReport = {
      scale,
      theme,
      primaryDisplay: {
        scaleFactor: primary.scaleFactor,
        bounds: primary.bounds,
        workArea: primary.workArea,
      },
      win32Metrics: win32.metrics,
      windowBounds: window.getBounds(),
      contentBounds: window.getContentBounds(),
      viewBounds: contentView.getBounds(),
      applicationMenuLabels: Menu.getApplicationMenu().items.map(i => i.label),
      isMenuBarVisible: window.isMenuBarVisible(),
      shellTelemetry,
      frameTelemetry,
      sidebarNavigation,
      composerShortcuts,
      capturedScreenshots,
    };

    await writeFile(outReportFile, JSON.stringify(passReport, null, 2));
    await win32.stop();
    win32 = null;
    clearTimeout(watchdog);
    window.close();
  } catch (error) {
    clearTimeout(watchdog);
    if (win32) await win32.stop().catch(() => {});
    console.error(error);
    app.exit(1);
  }
}

void run();
