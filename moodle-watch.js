import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import notifier from 'node-notifier';

const ROOT = process.cwd();
const CONFIG_PATH = path.join(ROOT, 'config.json');
const PROFILE_DIR = path.join(ROOT, '.profile');
const SNAPSHOT_PATH = path.join(ROOT, '.last-snapshot.txt');

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function now() {
  return new Date().toLocaleString('ja-JP', { hour12: false });
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function loadConfig() {
  if (!(await fileExists(CONFIG_PATH))) {
    throw new Error('config.json がありません。まず `cp config.example.json config.json` して moodleUrl を設定してください。');
  }

  const raw = await fs.readFile(CONFIG_PATH, 'utf8');
  const config = JSON.parse(raw);

  if (!config.moodleUrl || config.moodleUrl.includes('YOUR-MOODLE-SITE')) {
    throw new Error('config.json の moodleUrl を自分の Moodle dashboard URL に変更してください。');
  }

  return {
    intervalSeconds: 60,
    watchSelector: 'body',
    ignorePatterns: [],
    stableLoadWaitMs: 3000,
    alarm: {
      repeatBeeps: 5,
      beepIntervalMs: 650,
      desktopNotification: true,
      browserAudio: true
    },
    changedSnapshotFile: 'last-change.txt',
    ...config,
    alarm: {
      repeatBeeps: 5,
      beepIntervalMs: 650,
      desktopNotification: true,
      browserAudio: true,
      ...(config.alarm ?? {})
    }
  };
}

function normalizeText(text, ignorePatterns = []) {
  let out = text
    .replace(/\r/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  for (const pattern of ignorePatterns) {
    try {
      out = out.replace(new RegExp(pattern, 'gimu'), '');
    } catch (error) {
      console.warn(`[${now()}] ignorePatterns の正規表現が不正です: ${pattern}`);
      console.warn(error.message);
    }
  }

  return out
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

function simpleDiff(before, after, limit = 80) {
  const a = new Set(before.split('\n').map(s => s.trim()).filter(Boolean));
  const b = new Set(after.split('\n').map(s => s.trim()).filter(Boolean));

  const added = [...b].filter(line => !a.has(line));
  const removed = [...a].filter(line => !b.has(line));

  const chunks = [];
  if (added.length) {
    chunks.push('--- 追加された行 ---');
    chunks.push(...added.slice(0, limit).map(line => `+ ${line}`));
    if (added.length > limit) chunks.push(`...さらに ${added.length - limit} 行`);
  }
  if (removed.length) {
    chunks.push('--- 消えた行 ---');
    chunks.push(...removed.slice(0, limit).map(line => `- ${line}`));
    if (removed.length > limit) chunks.push(`...さらに ${removed.length - limit} 行`);
  }
  return chunks.join('\n') || '差分はありますが、行単位では抽出できませんでした。';
}

async function desktopNotify(title, message) {
  // Failure is non-fatal. Terminal/browser alarm still runs.
  return new Promise(resolve => {
    try {
      notifier.notify({ title, message, sound: true, wait: false }, () => resolve());
    } catch {
      resolve();
    }
  });
}

async function browserBeep(page, count, intervalMs) {
  await page.evaluate(async ({ count, intervalMs }) => {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;

    const ctx = new AudioContextClass();
    for (let i = 0; i < count; i++) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 880;
      gain.gain.value = 0.2;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.28);
      await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
    await ctx.close();
  }, { count, intervalMs });
}

async function alertChange(page, config, diffText) {
  const count = Number(config.alarm.repeatBeeps ?? 5);
  const intervalMs = Number(config.alarm.beepIntervalMs ?? 650);

  console.log('\n🚨 Moodle dashboard に変化あり！');
  console.log(diffText);
  console.log('');

  for (let i = 0; i < count; i++) {
    process.stdout.write('\x07');
    await sleep(intervalMs);
  }

  if (config.alarm.desktopNotification) {
    await desktopNotify('Moodle dashboard に変化あり', '抜き打ちテスト/新規通知の可能性があります。Chromiumを確認してください。');
  }

  if (config.alarm.browserAudio) {
    try {
      await browserBeep(page, count, intervalMs);
    } catch (error) {
      console.warn(`[${now()}] ブラウザ音の再生に失敗: ${error.message}`);
    }
  }
}

async function getWatchedText(page, config) {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await sleep(Number(config.stableLoadWaitMs ?? 3000));

  const locator = page.locator(config.watchSelector).first();
  await locator.waitFor({ state: 'visible', timeout: 30_000 });
  const text = await locator.innerText({ timeout: 30_000 });
  return normalizeText(text, config.ignorePatterns);
}

async function main() {
  const config = await loadConfig();
  const changedSnapshotPath = path.resolve(ROOT, config.changedSnapshotFile || 'last-change.txt');

  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    channel: undefined,
    viewport: { width: 1400, height: 950 },
    args: ['--disable-blink-features=AutomationControlled']
  });

  const page = context.pages()[0] ?? await context.newPage();
  page.setDefaultTimeout(30_000);

  console.log(`[${now()}] Moodle dashboard を開きます: ${config.moodleUrl}`);
  await page.goto(config.moodleUrl, { waitUntil: 'domcontentloaded' });

  console.log('初回はChromium上でMoodleに手動ログインしてください。');
  console.log('dashboard が表示されたら、このまま監視を続けます。');
  console.log(`監視対象: ${config.watchSelector}`);
  console.log(`チェック間隔: ${config.intervalSeconds}秒`);

  let previous = '';
  if (await fileExists(SNAPSHOT_PATH)) {
    previous = await fs.readFile(SNAPSHOT_PATH, 'utf8');
    console.log(`[${now()}] 前回スナップショットを読み込みました。`);
  }

  while (true) {
    try {
      const current = await getWatchedText(page, config);

      if (!previous) {
        previous = current;
        await fs.writeFile(SNAPSHOT_PATH, current, 'utf8');
        console.log(`[${now()}] 初回スナップショットを保存。次回から差分チェックします。`);
      } else if (current !== previous) {
        const diffText = simpleDiff(previous, current);
        const report = [
          `検出時刻: ${now()}`,
          `URL: ${page.url()}`,
          '',
          diffText,
          '',
          '--- 現在の監視テキスト全文 ---',
          current
        ].join('\n');

        await fs.writeFile(changedSnapshotPath, report, 'utf8');
        await fs.writeFile(SNAPSHOT_PATH, current, 'utf8');
        await alertChange(page, config, diffText);
        previous = current;
      } else {
        console.log(`[${now()}] 変化なし`);
      }
    } catch (error) {
      console.error(`[${now()}] チェック失敗: ${error.message}`);
      console.error('ログイン切れ・ネットワーク不調・watchSelector不一致の可能性があります。Chromiumを確認してください。');
    }

    await sleep(Number(config.intervalSeconds ?? 60) * 1000);
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
