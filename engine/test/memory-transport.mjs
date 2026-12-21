// On hosts denying loopback, exercise the same HTTP parser on paired streams.
import http from 'node:http'
import { duplexPair } from 'node:stream'

export function memoryServer() {
  const server = http.createServer()
  server.listen = (port, host) => {
    if (host !== '127.0.0.1') throw new Error('Unexpected listen address')
    server.address = () => ({ port })
    queueMicrotask(() => port === 3080
      ? server.emit('error', Object.assign(new Error(), { code: 'EADDRINUSE' }))
      : server.emit('listening'))
  }
  server.connect = () => {
    const [client, peer] = duplexPair()
    server.emit('connection', peer)
    return client
  }
  return server
}
