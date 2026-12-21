import { build } from 'esbuild'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'

const require = createRequire(import.meta.url)
let playwright
try {
  playwright = require('playwright')
} catch {
  console.error('Playwright is unavailable; install it with npm install --no-save playwright before running this check.')
  process.exit(1)
}

const directory = await mkdtemp(join(tmpdir(), 'orca-panel-ui-'))
let browser
try {
  const bundle = join(directory, 'panel.js')
  await build({ entryPoints: ['src/panel.ts'], outfile: bundle, bundle: true, format: 'esm', platform: 'browser' })
  const js = await readFile(bundle, 'utf8')
  const html = (await readFile('src/panel.html', 'utf8')).replace('<script type="module" src="./panel.ts"></script>',
    () => '<script type="module">' + js + '</script>')
  browser = await playwright.chromium.launch({ headless: true })
  const page = await browser.newPage()
  const channel = {
    running: false, paired: false, connection: 'stopped', lastReceived: null, lastSent: null,
    lastError: null, reconnects: 0, turn: null, pending: 0, outboundAllowed: true
  }
  const localCommand = {
    paths: ['/home/example/.local/bin/orca-qq-wechat-bridge', '/home/example/.local/share/orca-qq-wechat-bridge'],
    outbox: '/home/example/.local/state/orca-qq-wechat-bridge/outbox'
  }
  const snapshot = (revision, protection = 'os-keyring') => ({
    revision, workerSession: 'ui-test', botOptions: [{ value: 'bot-a', label: 'Bot A' }],
    selected: { weixin: 'bot-a', qq: '' }, chatModes: { weixin: 'independent', qq: 'independent' },
    runtime: 'cli', localCommand, protection, socket: true, pairingCode: null,
    qr: { status: '' }, qqQr: { status: '' },
    channels: { weixin: { ...channel, credentialSaved: true }, qq: { ...channel, credentialSaved: false } }
  })
  await page.addInitScript(({ first }) => {
    let listener
    window.__actions = []
    window.orca = { plugin: {
      request: async (_event, input) => {
        window.__actions.push(input.action)
        return { ok: true, snapshot: first }
      },
      on: (_event, callback) => { listener = callback }
    }, files: { saveAs: async () => {} } }
    window.__pushSnapshot = value => listener?.(value)
  }, { first: snapshot(1) })
  const errors = []
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  page.on('pageerror', error => errors.push(error.message))
  await page.route('https://panel.example/**', route => route.fulfill({ contentType: 'text/html', body: html }))
  await page.goto('https://panel.example/', { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('main:not([hidden])')
  const push = value => page.evaluate(value => window.__pushSnapshot(value), value)
  let revision = 1
  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme })
    const warning = snapshot(++revision, 'unavailable')
    await push(warning)
    await push(warning)
    assert.equal(await page.locator('#toast-region .toast').count(), 1, 'duplicate snapshot created multiple toasts')
    await page.locator('#toast-keyring-warning button').click()
    await push(snapshot(++revision))
    await push(warning)
    assert.equal(await page.locator('#toast-keyring-warning').count(), 0, 'stale warning reappeared')
    await push(snapshot(++revision, 'unavailable'))
    assert.equal(await page.locator('#toast-keyring-warning').count(), 1, 'new warning did not reappear')
    await push(snapshot(++revision))
    const select = page.locator('select[data-bot]').first()
    assert.notEqual(await select.evaluate(element => getComputedStyle(element).lineHeight), 'normal')
    await push({ ...snapshot(1), selected: { weixin: '', qq: '' } })
    assert.equal(await select.inputValue(), 'bot-a', 'stale snapshot rolled selection back')
  }
  assert.deepEqual(await page.locator('#local-command-paths code').allTextContents(), localCommand.paths)
  assert.equal(await page.locator('#outbox-path').textContent(), localCommand.outbox)
  assert.deepEqual(await page.evaluate(() => window.__actions), ['snapshot'])
  await page.getByRole('button', { name: '安装本机命令', exact: true }).click()
  await page.getByRole('button', { name: '卸载本机命令', exact: true }).click()
  assert.deepEqual(await page.evaluate(() => window.__actions), ['snapshot', 'wrapperInstall', 'wrapperUninstall'])
  assert.deepEqual(errors, [])
  console.log('panel UI smoke test passed')
} finally {
  await browser?.close()
  await rm(directory, { recursive: true, force: true })
}
