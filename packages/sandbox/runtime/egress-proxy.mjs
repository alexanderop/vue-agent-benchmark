/**
 * Model-only egress proxy.
 *
 * Runs in its own container, bridging the attempt container's internal (no
 * route to the internet) network to the outside world. Every request is
 * authenticated and matched against an allowlist; everything else is refused
 * and logged. The log is the evidence that the agent reached only its model
 * service.
 *
 * Dependency-free plain ESM so it can be bind-mounted into a stock Node image
 * with no build step. Exported helpers are unit-tested from the TypeScript
 * side.
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'

/** Strips a port and lowercases; returns '' when the authority is unusable. */
export function normalizeHost(authority) {
  if (typeof authority !== 'string' || authority.length === 0) return ''
  let host = authority.trim().toLowerCase()
  // Bracketed IPv6 literal, e.g. [::1]:443
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    return end === -1 ? '' : host.slice(1, end)
  }
  const colon = host.indexOf(':')
  if (colon !== -1) host = host.slice(0, colon)
  return host
}

/**
 * Matches a hostname against one allowlist pattern.
 *
 * `api.example.com` matches only that host. `.example.com` and `*.example.com`
 * match the domain and any subdomain. A bare `*` never matches — an allowlist
 * that opens everything is a configuration bug, not a valid policy.
 */
export function hostMatches(host, pattern) {
  if (!host || typeof pattern !== 'string') return false
  const needle = pattern.trim().toLowerCase()
  if (needle === '' || needle === '*') return false

  if (needle.startsWith('*.')) {
    const domain = needle.slice(2)
    return host === domain || host.endsWith(`.${domain}`)
  }
  if (needle.startsWith('.')) {
    const domain = needle.slice(1)
    return host === domain || host.endsWith(`.${domain}`)
  }
  return host === needle
}

export function isHostAllowed(host, allowlist) {
  if (!Array.isArray(allowlist) || allowlist.length === 0) return false
  return allowlist.some((pattern) => hostMatches(host, pattern))
}

/** Constant-time comparison of proxy credentials. */
export function credentialsMatch(presented, expected) {
  const a = createHash('sha256').update(String(presented)).digest()
  const b = createHash('sha256').update(String(expected)).digest()
  return timingSafeEqual(a, b)
}

/** Extracts `user:pass` from a `Proxy-Authorization: Basic ...` header. */
export function parseBasicCredentials(header) {
  if (typeof header !== 'string') return null
  const match = /^basic\s+(.+)$/i.exec(header.trim())
  if (!match) return null
  try {
    return Buffer.from(match[1], 'base64').toString('utf8')
  } catch {
    return null
  }
}

function createLogger(logPath) {
  return (entry) => {
    const line = `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`
    if (logPath) {
      try {
        appendFileSync(logPath, line)
      } catch {
        // Losing a log line must never take the proxy down.
      }
    }
    process.stdout.write(line)
  }
}

export function createEgressProxy(options) {
  const {
    allowlist,
    expectedCredentials,
    allowedPorts = [443],
    logPath,
    connectTimeoutMs = 30_000,
  } = options

  const log = createLogger(logPath)

  /** Returns null when authorized, or an entry describing the refusal. */
  function authorize(request, host, port, method) {
    const presented = parseBasicCredentials(
      request.headers['proxy-authorization'],
    )
    if (presented === null) {
      return { status: 407, reason: 'missing_proxy_credentials' }
    }
    if (!credentialsMatch(presented, expectedCredentials)) {
      return { status: 407, reason: 'invalid_proxy_credentials' }
    }
    if (!isHostAllowed(host, allowlist)) {
      return { status: 403, reason: 'host_not_allowlisted' }
    }
    if (!allowedPorts.includes(port)) {
      return { status: 403, reason: 'port_not_allowed' }
    }
    void method
    return null
  }

  const server = http.createServer()

  // Plain HTTP proxying. Allowlisted hosts only; everything else is refused.
  server.on('request', (request, response) => {
    let target
    try {
      target = new URL(request.url)
    } catch {
      log({ event: 'deny', reason: 'unparsable_request_uri', url: request.url })
      response.writeHead(400).end('Bad proxy request\n')
      return
    }

    const host = normalizeHost(target.host)
    const port = Number(target.port || 80)
    const refusal = authorize(request, host, port, request.method)
    if (refusal) {
      log({
        event: 'deny',
        reason: refusal.reason,
        protocol: 'http',
        host,
        port,
        method: request.method,
      })
      response
        .writeHead(refusal.status, {
          'proxy-authenticate': 'Basic realm="vue-agent-benchmark"',
        })
        .end(`Blocked by benchmark egress policy: ${refusal.reason}\n`)
      return
    }

    log({
      event: 'allow',
      protocol: 'http',
      host,
      port,
      method: request.method,
    })
    const headers = { ...request.headers }
    delete headers['proxy-authorization']
    delete headers['proxy-connection']

    const upstream = http.request(
      {
        host,
        port,
        method: request.method,
        path: `${target.pathname}${target.search}`,
        headers,
      },
      (upstreamResponse) => {
        response.writeHead(
          upstreamResponse.statusCode ?? 502,
          upstreamResponse.headers,
        )
        upstreamResponse.pipe(response)
      },
    )
    upstream.on('error', (error) => {
      log({
        event: 'error',
        protocol: 'http',
        host,
        port,
        message: error.message,
      })
      if (!response.headersSent) response.writeHead(502)
      response.end('Upstream error\n')
    })
    request.pipe(upstream)
  })

  // HTTPS tunnelling. This is the path the agent's model traffic takes.
  server.on('connect', (request, clientSocket, head) => {
    const host = normalizeHost(request.url)
    const portPart = String(request.url).split(':').pop()
    const port = Number(portPart)

    const refusal = authorize(request, host, port, 'CONNECT')
    if (refusal) {
      log({
        event: 'deny',
        reason: refusal.reason,
        protocol: 'https',
        host,
        port,
        method: 'CONNECT',
      })
      clientSocket.write(
        `HTTP/1.1 ${refusal.status} Blocked\r\n` +
          'Proxy-Authenticate: Basic realm="vue-agent-benchmark"\r\n' +
          'Connection: close\r\n\r\n',
      )
      clientSocket.destroy()
      return
    }

    log({ event: 'allow', protocol: 'https', host, port, method: 'CONNECT' })

    const upstream = net.connect({ host, port })
    upstream.setTimeout(connectTimeoutMs, () => upstream.destroy())
    upstream.on('connect', () => {
      upstream.setTimeout(0)
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head?.length) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })

    const teardown = (error) => {
      if (error) {
        log({
          event: 'error',
          protocol: 'https',
          host,
          port,
          message: error.message,
        })
      }
      upstream.destroy()
      clientSocket.destroy()
    }
    upstream.on('error', teardown)
    clientSocket.on('error', teardown)
  })

  return { server, log }
}

/** Entry point when the file is executed directly inside the proxy container. */
function main() {
  const allowlist = (process.env.EGRESS_ALLOWLIST ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  const expectedCredentials = process.env.EGRESS_CREDENTIALS ?? ''
  const port = Number(process.env.EGRESS_PORT ?? 8080)
  const logPath = process.env.EGRESS_LOG ?? ''

  if (allowlist.length === 0) {
    console.error('EGRESS_ALLOWLIST is empty; refusing to start an open proxy.')
    process.exit(1)
  }
  if (expectedCredentials.length < 16) {
    console.error('EGRESS_CREDENTIALS is missing or too short.')
    process.exit(1)
  }

  const { server, log } = createEgressProxy({
    allowlist,
    expectedCredentials,
    logPath,
  })

  server.listen(port, '0.0.0.0', () => {
    log({ event: 'start', port, allowlist })
  })

  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      log({ event: 'stop', signal })
      server.close(() => process.exit(0))
    })
  }
}

if (process.env.EGRESS_PROXY_MAIN !== 'off') {
  const invokedDirectly = process.argv[1]?.endsWith('egress-proxy.mjs')
  if (invokedDirectly) main()
}
