import { chromium } from 'playwright-core';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'tests', 'fixtures', 'extension-storage');
const BROWSER = process.env.E2E_BROWSER || 'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe';
const work = mkdtempSync(join(tmpdir(), 'drops-storage-fixture-'));
const ext = join(work, 'ext');
const profile = join(work, 'profile');
mkdirSync(ext);
writeFileSync(join(ext, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'storage fixture', version: '1', permissions: ['storage', 'unlimitedStorage'], background: { service_worker: 'sw.js' } }));
writeFileSync(join(ext, 'sw.js'), '');

async function session(run) {
  const ctx = await chromium.launchPersistentContext(profile, {
    executablePath: BROWSER,
    headless: true,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  try {
    const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 20000 });
    await sw.evaluate(run);
    return new URL(sw.url()).host;
  } finally {
    await ctx.close();
  }
}

// NOTE: a real browser writes this over two sessions: the first flushes a compressed table, the second leaves newer values and a removal in the log, seen 2026-11-23
try {
  await session(async () => {
    const set = (o) => chrome.storage.local.set(o);
    await set({ unchanged: { text: 'still here', accents: 'é 한글' }, gone: 'removed in the second session' });
    const rows = [];
    for (let i = 0; i < 400; i++) rows.push({ m: 1000 + i, c: `alphatv`, d: i % 2, note: `row ${i} of 400` });
    await set({ many: rows });
    // NOTE: just over LevelDB's 4 MB write buffer so the next write flushes a table; seen 2026-11-23
    for (let i = 0; i < 21; i++) await set({ filler: 'x'.repeat(200000) + i });
    await set({ state: { n: 1, pad: 'abcdefgh'.repeat(500) } });
    // NOTE: filler is removed first so the flushed table stays small, seen 2026-11-23
    await chrome.storage.local.remove('filler');
  });
  const id = await session(async () => {
    const set = (o) => chrome.storage.local.set(o);
    for (let i = 0; i < 3; i++) await set({ state: { n: 100 + i, pad: '' } });
    // WARNING: must exceed one 32 KB log block so the record is split, which tests/leveldb.test.mjs relies on, seen 2026-11-23
    await set({ long: Array.from({ length: 9000 }, (_, i) => i).join(',') });
    await chrome.storage.local.remove('gone');
  });
  const src = join(profile, 'Default', 'Local Extension Settings', id);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  // NOTE: LOG is skipped on purpose, it holds the folder's full path; seen 2026-11-23
  for (const f of readdirSync(src).filter((x) => /^(\d+\.(ldb|log)|CURRENT|MANIFEST-\d+)$/.test(x))) {
    copyFileSync(join(src, f), join(out, f));
    console.log(f, statSync(join(out, f)).size);
  }
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
