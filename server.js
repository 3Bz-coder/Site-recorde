const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');
const { chromium } = require('playwright');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const VIDEOS_DIR = path.join(__dirname, 'recordings');
const REPLAY_DIR = path.join(__dirname, 'replay_tmp');
if (!fs.existsSync(VIDEOS_DIR)) fs.mkdirSync(VIDEOS_DIR, { recursive: true });
if (!fs.existsSync(REPLAY_DIR)) fs.mkdirSync(REPLAY_DIR, { recursive: true });

const AUTO_DELETE_MS = 5 * 60 * 1000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/recordings', express.static(VIDEOS_DIR));

const QUALITY_PRESETS = {
  low: { scale: 0.65, fps: 15, crf: '30', jpegQ: 48, nth: 2, label: '480p • 15fps' },
  med: { scale: 0.85, fps: 30, crf: '26', jpegQ: 58, nth: 1, label: '720p • 30fps' },
  high: { scale: 1.0, fps: 60, crf: '23', jpegQ: 68, nth: 1, label: '1080p • 60fps' }
};

const DEVICE_VIEWPORTS = {
  desktop: {
    width: 1280, height: 720, deviceScaleFactor: 1, isMobile: false,
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  },
  tablet: {
    width: 820, height: 1024, deviceScaleFactor: 1, isMobile: true,
    ua: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
  },
  mobile: {
    width: 390, height: 844, deviceScaleFactor: 1, isMobile: true,
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
  }
};

function scheduleAutoDelete(filePath) {
  setTimeout(() => {
    fs.unlink(filePath, () => {});
  }, AUTO_DELETE_MS);
}

function parseProxy(proxyUrl) {
  if (!proxyUrl || !proxyUrl.trim()) return undefined;
  try {
    const u = new URL(proxyUrl.trim());
    const cfg = { server: `${u.protocol}//${u.hostname}${u.port ? ':' + u.port : ''}` };
    if (u.username) cfg.username = decodeURIComponent(u.username);
    if (u.password) cfg.password = decodeURIComponent(u.password);
    return cfg;
  } catch {
    return { server: proxyUrl.trim() };
  }
}

wss.on('connection', (ws) => {
  const sessionId = 's_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
  const sessionReplayDir = path.join(REPLAY_DIR, sessionId);

  let browser = null;
  let context = null;
  let page = null;
  let cdp = null;
  let scrollTimer = null;
  let ffmpegProc = null;
  let audioProc = null;

  function cleanReplayDir() {
    if (fs.existsSync(sessionReplayDir)) {
      fs.rmSync(sessionReplayDir, { recursive: true, force: true });
    }
  }

  async function cleanup() {
    if (scrollTimer) { clearInterval(scrollTimer); scrollTimer = null; }
    if (ffmpegProc) {
      try { ffmpegProc.stdin.end(); ffmpegProc.kill('SIGTERM'); } catch {}
      ffmpegProc = null;
    }
    if (audioProc) {
      try { audioProc.kill('SIGTERM'); } catch {}
      audioProc = null;
    }
    try { if (cdp) await cdp.send('Page.stopScreencast').catch(() => {}); } catch {}
    try { if (context) await context.close(); } catch {}
    try { if (browser) await browser.close(); } catch {}
    browser = null; context = null; page = null; cdp = null;
    cleanReplayDir();
  }

  function startReplayRing(fps, width, height, crf) {
    cleanReplayDir();
    fs.mkdirSync(sessionReplayDir, { recursive: true });
    const segPattern = path.join(sessionReplayDir, 'seg_%03d.ts');
    ffmpegProc = spawn('ffmpeg', [
      '-y',
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      '-framerate', String(fps),
      '-i', '-',
      '-vf', `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-tune', 'zerolatency',
      '-threads', '1',
      '-crf', crf,
      '-pix_fmt', 'yuv420p',
      '-f', 'segment',
      '-segment_time', '10',
      '-segment_wrap', '18',
      '-reset_timestamps', '1',
      segPattern
    ]);
    ffmpegProc.on('error', () => {});
  }

  function startAudioStream() {
    try {
      audioProc = spawn('ffmpeg', [
        '-f', 'pulse',
        '-i', 'virtual_speaker.monitor',
        '-ac', '1',
        '-ar', '24000',
        '-f', 's16le',
        'pipe:1'
      ], {
        env: { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || '/tmp/runtime-root' }
      });
      audioProc.stdout.on('data', (chunk) => {
        if (ws.readyState === 1 && ws.bufferedAmount < 120000) {
          const out = Buffer.allocUnsafe(chunk.length + 1);
          out[0] = 0x02;
          chunk.copy(out, 1);
          ws.send(out);
        }
      });
      audioProc.on('error', () => {});
    } catch {}
  }

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (msg.type === 'start') {
      await cleanup();
      const targetUrl = (msg.url || '').trim();
      if (!/^https?:\/\//i.test(targetUrl)) {
        ws.send(JSON.stringify({ type: 'error', message: 'الرابط غير صالح' }));
        return;
      }

      const vp = DEVICE_VIEWPORTS[msg.device] || DEVICE_VIEWPORTS.desktop;
      const preset = QUALITY_PRESETS[msg.quality] || QUALITY_PRESETS.low;
      const width = Math.round((vp.width * preset.scale) / 2) * 2;
      const height = Math.round((vp.height * preset.scale) / 2) * 2;
      const proxy = parseProxy(msg.proxyUrl);

      try {
        ws.send(JSON.stringify({ type: 'status', message: proxy ? 'جاري الاتصال عبر البروكسي...' : 'جاري تشغيل Chrome السحابي...' }));

        const launchOpts = {
          headless: true,
          args: [
            '--headless=new',
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-blink-features=AutomationControlled',
            '--autoplay-policy=no-user-gesture-required'
          ],
          env: { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || '/tmp/runtime-root' }
        };
        if (fs.existsSync('/usr/bin/google-chrome')) {
          launchOpts.executablePath = '/usr/bin/google-chrome';
        }

        browser = await chromium.launch(launchOpts);

        context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: vp.deviceScaleFactor,
          isMobile: vp.isMobile,
          userAgent: vp.ua,
          locale: 'ar-SA',
          proxy
        });

        await context.addInitScript(() => {
          Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
          window.chrome = window.chrome || { runtime: {} };
        });

        page = await context.newPage();
        cdp = await context.newCDPSession(page);

        startReplayRing(preset.fps, width, height, preset.crf);
        startAudioStream();

        await cdp.send('Page.startScreencast', {
          format: 'jpeg',
          quality: preset.jpegQ,
          maxWidth: width,
          maxHeight: height,
          everyNthFrame: preset.nth
        });

        cdp.on('Page.screencastFrame', async (frame) => {
          const jpgBuf = Buffer.from(frame.data, 'base64');
          if (ws.readyState === 1 && ws.bufferedAmount < 180000) {
            const pkt = Buffer.allocUnsafe(jpgBuf.length + 1);
            pkt[0] = 0x01;
            jpgBuf.copy(pkt, 1);
            ws.send(pkt);
          }
          if (ffmpegProc && ffmpegProc.stdin.writable) {
            ffmpegProc.stdin.write(jpgBuf);
          }
          await cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {});
        });

        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
        ws.send(JSON.stringify({ type: 'started', message: `البث جاهز (${preset.label})` }));

        const speed = Number(msg.scrollSpeed) || 0;
        if (speed > 0) {
          scrollTimer = setInterval(async () => {
            if (!page) return;
            await page.evaluate((step) => {
              window.scrollBy({ top: step * 18, behavior: 'auto' });
              if ((window.innerHeight + window.scrollY) >= document.body.scrollHeight - 4) {
                window.scrollTo(0, 0);
              }
            }, speed).catch(() => {});
          }, 60);
        }
      } catch (err) {
        ws.send(JSON.stringify({ type: 'error', message: 'تعذر فتح الرابط: ' + err.message }));
        await cleanup();
      }
    }

    if (msg.type === 'save_replay') {
      if (!fs.existsSync(sessionReplayDir)) {
        ws.send(JSON.stringify({ type: 'error', message: 'لا يوجد بث نشط لحفظ الريبلاي' }));
        return;
      }
      const minutes = Math.min(3, Math.max(1, Number(msg.minutes) || 1));
      const neededSegs = minutes * 6;
      const files = fs.readdirSync(sessionReplayDir)
        .filter((f) => f.endsWith('.ts'))
        .map((f) => {
          const full = path.join(sessionReplayDir, f);
          return { full, mtime: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => a.mtime - b.mtime)
        .slice(-neededSegs);

      if (!files.length) {
        ws.send(JSON.stringify({ type: 'error', message: 'انتظر بضع ثوانٍ لامتلاء ذاكرة الريبلاي' }));
        return;
      }

      const listFile = path.join(sessionReplayDir, `concat_${Date.now()}.txt`);
      fs.writeFileSync(listFile, files.map((f) => `file '${f.full.replace(/'/g, "'\\''")}'`).join('\n'));
      const outName = `replay_${minutes}m_${Date.now()}.mp4`;
      const outPath = path.join(VIDEOS_DIR, outName);

      const merge = spawn('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', outPath]);
      merge.on('close', (code) => {
        fs.unlink(listFile, () => {});
        if (code === 0 && fs.existsSync(outPath)) {
          scheduleAutoDelete(outPath);
          const size = fs.statSync(outPath).size;
          ws.send(JSON.stringify({
            type: 'saved',
            url: '/recordings/' + outName,
            fileName: outName,
            label: `ريبلاي آخر ${minutes} د`,
            size,
            expiresInSec: 300
          }));
        } else {
          ws.send(JSON.stringify({ type: 'error', message: 'تعذر دمج مقطع الريبلاي' }));
        }
      });
    }

    if (msg.type === 'stop') {
      await cleanup();
      ws.send(JSON.stringify({ type: 'stopped', message: 'تم إيقاف البث السحابي' }));
    }

    if (msg.type === 'click' && page) {
      const btn = msg.button === 'right' ? 'right' : 'left';
      await page.mouse.click(Number(msg.x) || 0, Number(msg.y) || 0, { button: btn }).catch(() => {});
    }
    if (msg.type === 'move' && page) {
      await page.mouse.move(Number(msg.x) || 0, Number(msg.y) || 0).catch(() => {});
    }
    if (msg.type === 'wheel' && page) {
      await page.mouse.wheel(0, Number(msg.deltaY) || 0).catch(() => {});
    }
    if (msg.type === 'back' && page) {
      await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => {});
    }
    if (msg.type === 'reload' && page) {
      await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
    }
    if (msg.type === 'type' && page && msg.text) {
      await page.keyboard.type(String(msg.text)).catch(() => {});
      if (msg.enter) await page.keyboard.press('Enter').catch(() => {});
    }
  });

  ws.on('close', cleanup);
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Site Recorder Pro running on http://localhost:${PORT}`);
});
