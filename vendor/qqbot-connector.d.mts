export interface QrConnectCredentials {
  appId: string
  appSecret: string
  userOpenid?: string
}

export interface QrConnectCallbacks {
  onSuccess: (credentials: QrConnectCredentials[]) => void
  onFailure: (error: Error) => void
  onQrDisplayed?: (url: string) => void
  onQrExpired?: () => void
}

export interface QrConnectOptions {
  displayQrCodeToConsole?: boolean
  signal?: AbortSignal
  source?: string
}

export function startQrConnect(callbacks: QrConnectCallbacks, options?: QrConnectOptions): () => void
export function qrConnect(options?: Omit<QrConnectOptions, 'displayQrCodeToConsole'>): Promise<QrConnectCredentials[]>
