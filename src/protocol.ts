export const channels = ['weixin', 'qq'] as const
export type Channel = typeof channels[number]
export type GroupMode = 'group' | 'member' | 'question'
export const defaultGroupMode: GroupMode = 'question'
export type ChatMode = 'independent' | 'home'
export type TurnState = 'pending' | 'streaming' | 'final' | 'failed'

export type ChannelStatus = {
  running: boolean
  paired: boolean
  credentialSaved: boolean
  connection: 'stopped' | 'connecting' | 'connected' | 'retrying' | 'expired'
  lastReceived: number | null
  lastSent: number | null
  lastError: { code: string; at: number } | null
  reconnects: number
  turn: TurnState | null
  pending: number
  outboundAllowed: boolean
}

export type Snapshot = {
  revision?: number
  workerSession?: string
  botOptions: { value: string; label: string }[]
  selected: Record<Channel, string>
  chatModes: Record<Channel, ChatMode>
  existingChats?: Partial<Record<Channel, string | null>>
  qqOptions?: {
    sandbox: boolean
    groupsEnabled: boolean
    groups: { id: string; allMemberSupport: boolean; membersOnly: boolean; mode: GroupMode; bot: string; owner: string; enabled: boolean; members: string[] }[]
    members: string[]
  }
  fallbackSaved?: boolean
  localCommand: { paths: string[]; outbox: string }
  runtime: 'cli' | 'unavailable' | 'probing'
  protection: 'os-keyring' | 'linux-local-file' | 'unavailable'
  socket: boolean
  channels: Record<Channel, ChannelStatus>
  qr: { status: string; png?: string }
  qqQr: Snapshot['qr'] & { active?: boolean }
  pairingCode: string | null
  pendingQQ?: { key: string; kind: 'user' | 'group'; group?: string; member: string; at: number }[]
}

export const requestEvent = 'im.request'
export const stateEvent = 'im.state'
