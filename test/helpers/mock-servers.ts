import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
export type MockRequest = { method?: string; url?: string; headers: IncomingMessage['headers']; body: Buffer }
export async function mockServer(handler: (request: MockRequest, response: ServerResponse) => void | Promise<void>) {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    await handler({ method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks) }, response)
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('mock server address unavailable')
  return { server, url: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
}
export function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body))
}
