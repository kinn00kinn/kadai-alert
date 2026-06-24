import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import notifier from 'node-notifier';

const APP_NAME = 'kadai-alert';
const ROOT = process.cwd();
const CONFIG_PATH = path.join(ROOT, 'config.json');
const PROFILE_DIR = path.join(ROOT, '.profile');
const SNAPSHOT_PATH = path.join(ROOT, '.last-snapshot.txt');
const DEFAULT_CONFIG = {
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
  changedSnapshotFile: 'last-change.txt'
};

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

function normalizePositiveInteger(value, fallback, minimum) {
  const normalized = Number.parseInt(value, 10);
  if (!Number.isFinite(normalized) || normalized < minimum) {
    return fallback;
  }
  return normalized;
}

function normalizeConfig(config) {
  const merged = {
    ...DEFAULT_CONFIG,
    ...config,
    alarm: {
      ...DEFAULT_CONFIG.alarm,
      ...(config.alarm ?? {})
    }
  };

  return {
    ...merged,
    intervalSeconds: normalizePositiveInteger(
      merged.intervalSeconds,
      DEFAULT_CONFIG.intervalSeconds,
      5
    ),
    stableLoadWaitMs: normalizePositiveInteger(
      merged.stableLoadWaitMs,
      DEFAULT_CONFIG.stableLoadWaitMs,
      0
    ),
    watchSelector: typeof merged.watchSelector === 'string' && merged.watchSelector.trim()
      ? merged.watchSelector.trim()
      : DEFAULT_CONFIG.watchSelector,
    ignorePatterns: Array.isArray(merged.ignorePatterns)
      ? merged.ignorePatterns.filter(pattern => typeof pattern === 'string')
      : DEFAULT_CONFIG.ignorePatterns,
    changedSnapshotFile:
      typeof merged.changedSnapshotFile === 'string' && merged.changedSnapshotFile.trim()
        ? merged.changedSnapshotFile.trim()
        : DEFAULT_CONFIG.changedSnapshotFile,
    alarm: {
      ...merged.alarm,
      repeatBeeps: normalizePositiveInteger(
        merged.alarm.repeatBeeps,
        DEFAULT_CONFIG.alarm.repeatBeeps,
        1
      ),
      beepIntervalMs: normalizePositiveInteger(
        merged.alarm.beepIntervalMs,
        DEFAULT_CONFIG.alarm.beepIntervalMs,
        50
      ),
      desktopNotification: Boolean(merged.alarm.desktopNotification),
      browserAudio: Boolean(merged.alarm.browserAudio)
    }
  };
}

async function loadConfig() {
  if (!(await fileExists(CONFIG_PATH))) {
    throw new Error('config.json がありません。config.example.json をコピーして moodleUrl を設定してください。');
  }

  const raw = await fs.readFile(CONFIG_PATH, 'utf8');
  const config = JSON.parse(raw);

  if (!config.moodleUrl || config.moodleUrl.includes('YOUR-MOODLE-SITE')) {
    throw new Error('config.json の moodleUrl を自分の Moodle dashboard URL に変更してください。');
  }

  return normalizeConfig(config);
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
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      resolve();
    };
    const timeoutId = setTimeout(finish, 1500);

    try {
      notifier.notify({ title, message, sound: true, wait: false }, finish);
    } catch {
      finish();
    }
  });
}

async function confirmStartup() {
  const warningLines = [
    `${APP_NAME} は起動時に Chromium を開きます。`,
    '変化を検知すると、ターミナルベル音やブラウザ内アラート音、OS 通知音が鳴ることがあります。'
  ];

  console.log(warningLines.join('\n'));

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.warn(`[${now()}] 対話入力が使えないため、確認を省略して続行します。`);
    return;
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  try {
    const answer = await rl.question('続行しますか？ [y/N] ');
    if (!/^y(es)?$/i.test(answer.trim())) {
      throw new Error('起動をキャンセルしました。');
    }
  } finally {
    rl.close();
  }
}

async function terminalBeep(count, intervalMs) {
  for (let i = 0; i < count; i++) {
    process.stdout.write('\x07');
    await sleep(intervalMs);
  }
}

async function browserBeep(page, count, intervalMs) {
  await page.evaluate(async ({ count, intervalMs }) => {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;

    const ctx = new AudioContextClass();
    const pattern = [
      { freq: 740, durationMs: 140, gain: 0.06, type: 'triangle' },
      { freq: 988, durationMs: 180, gain: 0.08, type: 'triangle' },
      { freq: 1318, durationMs: 260, gain: 0.12, type: 'sine' }
    ];

    for (let i = 0; i < count; i++) {
      for (const note of pattern) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        const startAt = ctx.currentTime;
        const endAt = startAt + note.durationMs / 1000;

        osc.type = note.type;
        osc.frequency.setValueAtTime(note.freq, startAt);
        gain.gain.setValueAtTime(0.0001, startAt);
        gain.gain.exponentialRampToValueAtTime(note.gain, startAt + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, endAt);

        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(startAt);
        osc.stop(endAt);
        await new Promise(resolve => setTimeout(resolve, note.durationMs + 35));
      }

      await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
    await ctx.close();
  }, { count, intervalMs });
}

async function alertChange(page, config, diffText) {
  const count = Number(config.alarm.repeatBeeps ?? 5);
  const intervalMs = Number(config.alarm.beepIntervalMs ?? 650);

  console.log(`\n🚨 ${APP_NAME}: Moodle dashboard に変化あり`);
  console.log(diffText);
  console.log('');

  const tasks = [terminalBeep(count, intervalMs)];

  if (config.alarm.desktopNotification) {
    tasks.push(
      desktopNotify(`${APP_NAME}: 変化を検出`, '抜き打ちテストや新着通知の可能性があります。Chromiumを確認してください。')
    );
  }

  if (config.alarm.browserAudio) {
    tasks.push(
      browserBeep(page, count, intervalMs).catch(error => {
        console.warn(`[${now()}] ブラウザ音の再生に失敗: ${error.message}`);
      })
    );
  }

  await Promise.all(tasks);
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

  await confirmStartup();

  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    channel: undefined,
    viewport: { width: 1400, height: 950 },
    args: ['--disable-blink-features=AutomationControlled']
  });

  const page = context.pages()[0] ?? await context.newPage();
  page.setDefaultTimeout(30_000);

  console.log(`[${now()}] ${APP_NAME} が Moodle dashboard を開きます: ${config.moodleUrl}`);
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
  console.error(`[${now()}] ${APP_NAME} の起動に失敗: ${error.message}`);
  process.exit(1);
});
