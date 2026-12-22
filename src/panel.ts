import type {} from 'orca/frame'
import { channels, defaultGroupMode, requestEvent, stateEvent, type Channel, type Snapshot } from './protocol.ts'

type Result = { ok: true; snapshot: Snapshot } | { ok: false; error: string }

const get = <T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document) =>
  root.querySelector<T>(selector)!
const button = (selector: string, root?: ParentNode) => get<HTMLButtonElement>(selector, root)
const input = (selector: string, root?: ParentNode) => get<HTMLInputElement>(selector, root)
const labels = {
  stopped: '已停止', connecting: '连接中', connected: '已连接',
  retrying: '等待重连', expired: '凭据或平台拒绝连接'
}
const messages: Record<string, string> = {
  configure: 'QQ 配置失败，请核对 AppID、AppSecret、网络以及 Orca 的系统密钥环。',
  refresh: '无法读取本机 Bot 列表，请检查 Orca CLI。',
  wrapperInstall: '本机命令安装失败，请检查安装位置是否已有同名文件，以及目录权限。',
  wrapperUninstall: '本机命令卸载失败，请检查安装位置是否存在非插件管理的入口或链接。',
  start: '无法启动，请核对 Bot 选择、频道绑定和系统密钥环。',
  verify: '验证码提交失败，请核对微信显示的数字。'
}

let snapshot: Snapshot | undefined
const selecting: Partial<Record<Channel, string>> = {}
let busy = false
let confirming: Channel | undefined
const activeToasts = new Map<string, string>()
const toastTimers = new Map<string, ReturnType<typeof setTimeout>>()
const appId = input('#app-id')
const appSecret = input('#app-secret')
const code = input('#code')
const groupList = get<HTMLSelectElement>('#qq-group-list')
const groupId = input('#qq-group-id')
const groupOwner = input('#qq-group-owner')
const groupBot = get<HTMLSelectElement>('#qq-group-bot')
const groupEnabled = input('#qq-group-enabled')
const everyone = input('#qq-support-everyone')
const groupMode = get<HTMLSelectElement>('#qq-group-mode')
const modeHelp: Record<string, string> = {
  question: '每次单独 @ 开一个新问题。成员直接回复机器人的回答，就能继续该问题，无需 @。',
  member: '每位成员各用一个会话。可直接回复机器人给自己的回答。',
  group: '全群成员共用一个会话。直接回复机器人的回答也会继续这个会话。'
}
const dmMembers = get<HTMLSelectElement>('#qq-dm-members')
const groupMembers = get<HTMLSelectElement>('#qq-group-members')
const qrImage = get<HTMLImageElement>('#qr')
const qqImage = get<HTMLImageElement>('#qq-qr')
const diagnostics = get('#diagnostics')

function showError(message = '') {
  const error = get('#error')
  error.textContent = message
  error.hidden = !message
  syncToast('error', message, 'error')
}

function syncToast(key: string, message: string, kind = 'info') {
  const previous = activeToasts.get(key)
  if (!message) {
    activeToasts.delete(key)
    const timer = toastTimers.get(key)
    if (timer) clearTimeout(timer)
    toastTimers.delete(key)
    get(`#toast-${key}`)?.remove()
    return
  }
  activeToasts.set(key, message)
  if (previous === message) return
  const region = get('#toast-region')
  let toast = get<HTMLDivElement>(`#toast-${key}`, region)
  if (!toast) {
    toast = document.createElement('div')
    toast.id = `toast-${key}`
    toast.className = 'toast'
    toast.setAttribute('role', kind === 'error' ? 'alert' : 'status')
    const text = document.createElement('span')
    const close = document.createElement('button')
    close.type = 'button'
    close.setAttribute('aria-label', '关闭提示')
    close.textContent = '×'
    close.onclick = () => {
      const timer = toastTimers.get(key)
      if (timer) clearTimeout(timer)
      toastTimers.delete(key)
      toast.remove()
    }
    toast.append(text, close)
    region.append(toast)
  }
  toast.dataset.kind = kind
  toast.querySelector('span')!.textContent = message
  const timer = toastTimers.get(key)
  if (timer) clearTimeout(timer)
  if (kind !== 'error') toastTimers.set(key, setTimeout(() => {
    toast.remove()
    toastTimers.delete(key)
  }, 5000))
}

async function action(name: string, channel?: Channel, data?: Record<string, string | boolean>) {
  busy = true
  showError()
  render()
  try {
    const result = await orca.plugin.request(requestEvent, { action: name, ...(channel && { channel }), ...data },
      { timeoutMs: 45_000 }) as Result
    if (!result.ok) throw new Error(result.error)
    acceptSnapshot(result.snapshot)
    if (name === 'wrapperInstall' || name === 'wrapperUninstall') {
      syncToast('wrapper', name === 'wrapperInstall' ? '本机命令已安装。' : '本机命令已卸载；已保留用户文件和数据。')
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'credential_missing') {
      showError('读不到当前插件的已有凭据，请解除绑定后重新绑定。')
      return
    }
    if (error instanceof Error && error.message === 'credential_unlock_required') {
      showError('无法读取原凭据，请解锁 Orca 的系统密钥环后重试。')
      return
    }
    showError(messages[name] ?? '操作失败，请检查频道状态并重试。')
  } finally {
    busy = false
    render()
  }
}

function channelControls(channel: Channel) {
  const root = get(`#${channel} .controls`)
  root.replaceWith(get<HTMLTemplateElement>('#channel-controls').content.cloneNode(true))
  const section = get(`#${channel}`)
  const select = get<HTMLSelectElement>('[data-bot]', section)
  const chatMode = get<HTMLSelectElement>('[data-chat-mode]', section)
  const outbound = input('[data-outbound] input', section)
  const start = button('[data-start]', section)
  const stop = button('[data-stop]', section)
  const unbind = button('[data-unbind]', section)
  const confirmUnbind = button('[data-confirm-unbind]', section)
  const status = get('[data-connection]', section)
  const actions = get('[data-actions]', section)
  const binding = get('[data-binding]', section)
  let botOptions: Snapshot['botOptions'] = []

  if (channel === 'qq') {
    get('[data-mode-label]', section).textContent = '私聊会话模式'
    actions.prepend(button('#qq-generate'), button('#qq-cancel'))
  } else {
    actions.prepend(button('#generate'), button('#cancel-qr'))
  }
  select.onchange = async () => {
    const bot = select.value
    if (bot === '@choose') return
    selecting[channel] = bot
    try { await action('select', channel, { bot }) }
    finally { delete selecting[channel]; render() }
  }
  chatMode.onchange = () => void action('chatMode', channel, { mode: chatMode.value })
  start.onclick = () => void action('start', channel)
  stop.onclick = () => void action('stop', channel)
  unbind.onclick = () => { confirming = channel; render() }
  confirmUnbind.onclick = () => {
    confirming = undefined
    void action('unbind', channel)
  }
  button('[data-cancel-unbind]', section).onclick = () => { confirming = undefined; render() }
  outbound.onchange = () => void action('outbound', channel, { allowed: outbound.checked })

  return (state: Snapshot) => {
    const current = state.channels[channel]
    const selected = selecting[channel] ?? state.selected[channel]
    if (botOptions.length !== state.botOptions.length || botOptions.some((bot, index) =>
      bot.value !== state.botOptions[index].value || bot.label !== state.botOptions[index].label)) {
      botOptions = state.botOptions
      select.replaceChildren(new Option('选择本机 Bot', '@choose'),
        ...botOptions.map(bot => new Option(bot.label, bot.value)))
    }
    select.querySelector('[data-unavailable]')?.remove()
    if (selected && !botOptions.some(bot => bot.value === selected)) {
      const unavailable = new Option(`已选 Bot（暂不可用）：${selected}`, selected)
      unavailable.dataset.unavailable = ''
      unavailable.disabled = true
      select.add(unavailable)
    }
    select.value = selected || '@choose'
    select.disabled = busy
    const existing = state.existingChats?.[channel]
    const custom = chatMode.querySelector('option[value=existing]')
    if (existing && !custom) chatMode.add(new Option('手机选定的会话', 'existing'))
    if (!existing) custom?.remove()
    chatMode.value = existing ? 'existing' : state.chatModes?.[channel] ?? 'independent'
    chatMode.disabled = busy || !state.chatModes
    select.parentElement!.hidden = !botOptions.length && !selected
    get('[data-no-bots]', section).hidden = Boolean(botOptions.length)
    const expired = channel === 'weixin' && current.connection === 'expired'
    const waitingForScan = channel === 'weixin' ? Boolean(state.qr.png) : state.qqQr.active
    const unbound = current.connection === 'stopped' && !current.credentialSaved
    const idleLabel = channel === 'weixin'
      ? (waitingForScan ? '等待扫码' : '待绑定')
      : (waitingForScan ? '等待手机确认' : '待连接')
    status.dataset.connection = current.connection
    const statusLabel = expired ? '登录失效' : unbound ? idleLabel : labels[current.connection]
    if (status.textContent !== statusLabel) status.textContent = statusLabel
    binding.hidden = !current.credentialSaved
    binding.textContent = current.paired ? '已配对' : '凭据已保存，待配对'
    start.disabled = busy || !current.credentialSaved || current.running || !selected || expired
    stop.hidden = unbind.hidden = !current.credentialSaved
    stop.disabled = busy
    unbind.disabled = confirmUnbind.disabled = busy
    get('[data-confirm]', section).hidden = confirming !== channel
    get('[data-outbound]', section).hidden = !current.paired
    outbound.checked = current.outboundAllowed
    outbound.disabled = busy
  }
}

const renderChannels = channels.map(channelControls)
const verify = button('#verify')
const configure = button('#configure')
const qqGenerate = button('#qq-generate')
const qqCancel = button('#qq-cancel')

function renderQr(image: HTMLImageElement, status: HTMLElement, qr: Snapshot['qr']) {
  status.textContent = qr.status
  status.hidden = true
  syncToast(status.id, qr.status, 'info')
  if (qr.png) {
    const src = `data:image/png;base64,${qr.png}`
    if (image.getAttribute('src') !== src) image.src = src
  } else {
    image.removeAttribute('src')
  }
  image.hidden = !qr.png
}

function render() {
  get('main').hidden = !snapshot
  get('#loading').hidden = Boolean(snapshot) || !get('#error').hidden
  button('#retry').hidden = Boolean(snapshot) || get('#error').hidden
  button('#retry').disabled = busy
  if (!snapshot) return

  const { runtime, protection, socket, channels: states, qr, qqQr, pairingCode } = snapshot
  const hasKeyring = protection !== 'unavailable'
  button('#refresh').disabled = busy
  button('#wrapper-install').disabled = button('#wrapper-uninstall').disabled = busy
  get('#local-command-paths').replaceChildren(...snapshot.localCommand.paths.map(path => {
    const row = document.createElement('li')
    const code = document.createElement('code')
    code.textContent = path
    row.append(code)
    return row
  }))
  get('#outbox-path').textContent = snapshot.localCommand.outbox
  get('#keyring-warning').hidden = hasKeyring
  get('#linux-credential-warning').hidden = protection !== 'linux-local-file' && !snapshot.fallbackSaved
  const unlockRequired = Object.values(states).some(state => state.lastError?.code === 'saved_credential_unlock_required')
  const credentialMissing = Object.values(states).some(state => state.lastError?.code === 'saved_credential_missing')
  get('#keyring-unlock').hidden = !unlockRequired
  get('#credential-missing').hidden = !credentialMissing
  for (const [id, visible] of [
    ['keyring-warning', !hasKeyring],
    ['linux-credential-warning', protection === 'linux-local-file' || snapshot.fallbackSaved],
    ['keyring-unlock', unlockRequired], ['credential-missing', credentialMissing]
  ] as const) {
    const element = get(`#${id}`)
    syncToast(id, visible ? element.textContent ?? '' : '', id === 'linux-credential-warning' ? 'info' : 'warning')
  }
  for (const renderChannel of renderChannels) renderChannel(snapshot)

  const expired = states.weixin.connection === 'expired'
  get('#weixin-bind-hint').hidden = states.weixin.credentialSaved || expired
  get('#weixin-expiry').hidden = !expired
  const canScanWeixin = !states.weixin.credentialSaved || expired
  const generate = button('#generate')
  generate.hidden = !canScanWeixin
  generate.textContent = expired ? '重新扫码' : qr.status ? '刷新二维码' : '扫码绑定'
  generate.disabled = busy || !hasKeyring
  button('#cancel-qr').hidden = !canScanWeixin || !qr.status
  button('#cancel-qr').disabled = busy
  get('#weixin-qr-panel').hidden = !qr.png && !qr.status
  renderQr(qrImage, get('#qr-status'), qr)
  button('#save-qr').hidden = !qr.png
  get('#verification').hidden = qr.status !== '请输入微信显示的验证码'
  verify.disabled = busy || !code.value

  const qqBound = states.qq.credentialSaved
  const qqStartHint = get('#qq-start-hint')
  qqStartHint.hidden = states.qq.running
  qqStartHint.textContent = qqBound ? '选择 Bot 后自动连接；主动停止后可点击「启动」恢复。' : '在手机 QQ 扫码并选择「连接」，选定 Bot 后自动连接。'
  const manual = get<HTMLDetailsElement>('#qq-manual')
  manual.hidden = qqBound
  if (qqBound) {
    manual.open = false
    appId.value = appSecret.value = ''
  }
  qqGenerate.hidden = qqBound
  qqGenerate.disabled = busy || !hasKeyring || Boolean(qqQr.active)
  qqGenerate.textContent = !qqQr.active && qqQr.status ? '重新生成二维码' : '连接 QQ'
  qqCancel.hidden = qqBound || !qqQr.active
  qqCancel.disabled = busy
  get('#qq-qr-panel').hidden = qqBound || (!qqQr.png && !qqQr.status)
  renderQr(qqImage, get('#qq-qr-status'), qqQr)
  appId.disabled = appSecret.disabled = busy || !hasKeyring
  configure.disabled = busy || !hasKeyring || !appId.value || !appSecret.value
  const qqConnected = states.qq.connection === 'connected'
  get('#qq-pairing').hidden = states.qq.paired || (!qqConnected && !pairingCode)
  get('#qq-pairing-hint').hidden = !qqConnected || Boolean(pairingCode)
  get('#qq-test-hint').hidden = !qqConnected || !states.qq.paired
  button('#pair').disabled = busy || (!pairingCode && (!snapshot.selected.qq || !hasKeyring))
  button('#pair').textContent = pairingCode ? '取消配对' : '生成 QQ 配对码'
  get('#pair-instructions').hidden = !pairingCode
  get('#pairing-code').textContent = pairingCode ? `/pair ${pairingCode}` : ''
  const pending = snapshot.pendingQQ ?? []
  const selectedQQ = snapshot.selected.qq
  const pendingRoot = get('#qq-pending')
  const pendingList = get('#qq-pending-list', pendingRoot)
  pendingRoot.hidden = !pending.length
  pendingList.replaceChildren(...pending.map(item => {
    const row = document.createElement('div')
    row.className = 'row'
    const label = document.createElement('span')
    label.textContent = item.kind === 'group' ? `群 ${item.group}，成员 ${item.member}` : `成员 ${item.member}`
    const authorize = document.createElement('button')
    authorize.textContent = '授权此目标'
    authorize.disabled = busy || !selectedQQ || !hasKeyring
    authorize.onclick = () => void action('authorize', 'qq', { key: item.key, confirm: true })
    row.append(label, authorize)
    return row
  }))
  renderQQAccess(snapshot)
  diagnostics.textContent = JSON.stringify({ runtime, protection, socket, channels: states }, null, 2)
}

function options(select: HTMLSelectElement, placeholder: string, rows: { value: string; label: string }[]) {
  if (select.options.length === rows.length + 1 && rows.every((row, index) =>
    select.options[index + 1].value === row.value && select.options[index + 1].text === row.label)) return
  const prior = select.value
  select.replaceChildren(new Option(placeholder, ''), ...rows.map(row => new Option(row.label, row.value)))
  select.value = rows.some(row => row.value === prior) ? prior : ''
}

function renderQQAccess(state: Snapshot) {
  const settings = state.qqOptions
  const qq = state.channels.qq
  get('#qq-access').hidden = !qq.paired || !settings
  if (!settings) return
  options(groupList, '新群', settings.groups.map(group => ({
    value: group.id,
    label: (group.enabled ? '已启用' : '已停用') + ' · ' +
      (group.allMemberSupport && !group.membersOnly ? '全员问答' : '逐人授权') + ' · ' +
      (group.mode === 'group' ? '按群' : group.mode === 'member' ? '按成员' : '按问题') + ' · ' + group.id
  })))
  options(groupBot, '选择本机 Bot', state.botOptions)
  const editing = settings.groups.find(group => group.id === groupList.value)
  options(dmMembers, '选择成员', settings.members.map(member => ({ value: member, label: member })))
  options(groupMembers, '选择成员', (editing?.members ?? []).map(member => ({ value: member, label: member })))
  groupList.disabled = groupBot.disabled = groupMode.disabled = groupEnabled.disabled = busy
  get('#qq-mode-help').textContent = modeHelp[groupMode.value] +
    (editing && editing.mode !== groupMode.value ? ' 保存后，旧模式的引用将失效。' : '')
  const scoped = editing?.allMemberSupport && editing.bot === groupBot.value
  get('#qq-support-access').hidden = !scoped
  everyone.disabled = busy || !scoped
  get('#qq-access-help').textContent = scoped && everyone.checked
    ? '启用此群后，任何成员都可 @ 或引用机器人提问。撤销单独授权不会阻止群内提问。私聊权限不变。'
    : '仅群 owner 和已授权群成员可用。'
  groupId.disabled = groupOwner.disabled = busy || Boolean(editing)
  button('#qq-group-save').disabled = busy || !groupId.value || !groupOwner.value || !groupBot.value
  button('#qq-dm-revoke').disabled = busy || !dmMembers.value
  button('#qq-group-revoke').disabled = busy || !editing || !groupMembers.value
}

groupList.onchange = () => {
  const group = snapshot?.qqOptions?.groups.find(group => group.id === groupList.value)
  groupId.value = group?.id ?? ''
  groupOwner.value = group?.owner ?? ''
  groupBot.value = group?.bot ?? ''
  groupMode.value = group?.mode ?? defaultGroupMode
  groupEnabled.checked = group?.enabled ?? false
  everyone.checked = !!group?.allMemberSupport && !group.membersOnly
  render()
}
everyone.onchange = groupMode.onchange = groupId.oninput = groupOwner.oninput = groupBot.onchange = dmMembers.onchange = groupMembers.onchange = render
button('#qq-group-save').onclick = async () => {
  const editing = groupId.value.trim()
  await action('groupSave', 'qq', {
    group: editing, owner: groupOwner.value.trim(), bot: groupBot.value, mode: groupMode.value, enabled: groupEnabled.checked,
    ...(everyone.disabled ? {} : { membersOnly: !everyone.checked })
  })
  if (snapshot?.qqOptions?.groups.some(group => group.id === editing)) {
    groupList.value = editing
    render()
  }
}
button('#qq-dm-revoke').onclick = () => void action('memberRevoke', 'qq', { member: dmMembers.value })
button('#qq-group-revoke').onclick = () => void action('memberRevoke', 'qq', {
  group: groupList.value, member: groupMembers.value
})

button('#retry').onclick = () => void action('snapshot')
button('#refresh').onclick = () => void action('refresh')
button('#wrapper-install').onclick = () => void action('wrapperInstall')
button('#wrapper-uninstall').onclick = () => void action('wrapperUninstall')
button('#generate').onclick = () => void action('generate', 'weixin')
button('#cancel-qr').onclick = () => void action('cancel', 'weixin')
qqGenerate.onclick = () => void action('generate', 'qq')
qqCancel.onclick = () => void action('cancel', 'qq')
button('#save-qr').onclick = async () => {
  const png = snapshot?.qr.png
  if (!png || !orca.files) return
  try {
    const bytes = Uint8Array.from(atob(png), char => char.charCodeAt(0))
    await orca.files.saveAs({ suggestedName: 'weixin-ilink-qr.png', mimeType: 'image/png', data: bytes.buffer })
  } catch {
    showError('二维码文件保存失败。')
  }
}
code.oninput = appId.oninput = appSecret.oninput = render
verify.onclick = () => {
  const value = code.value
  code.value = ''
  void action('verify', 'weixin', { code: value })
}
configure.onclick = () => {
  const id = appId.value
  const secret = appSecret.value
  appId.value = appSecret.value = ''
  void action('configure', 'qq', { appId: id, secret })
}
button('#pair').onclick = () => void action(snapshot?.pairingCode ? 'cancelPair' : 'pair', 'qq')
button('#copy-diagnostics').onclick = async () => {
  const status = get('#copy-status')
  try {
    await navigator.clipboard.writeText(diagnostics.textContent ?? '')
    status.textContent = '已复制脱敏诊断信息。'
  } catch {
    get<HTMLDetailsElement>('#diagnostics-details').open = true
    const range = document.createRange()
    range.selectNodeContents(diagnostics)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    status.textContent = '请使用系统复制快捷键复制所选诊断信息。'
  }
  status.hidden = false
}
function acceptSnapshot(value: Snapshot) {
  if (snapshot && value.workerSession === snapshot.workerSession && value.revision !== undefined &&
      snapshot.revision !== undefined && value.revision < snapshot.revision) return
  snapshot = value
}
orca.plugin.on(stateEvent, payload => {
  acceptSnapshot(payload as Snapshot)
  render()
})
void action('snapshot')
