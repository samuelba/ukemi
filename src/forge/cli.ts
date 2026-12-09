import { homedir } from 'node:os'
import type { HttpFetch } from './types'
import { runTool } from '../util/runTool'

const CLI_TIMEOUT_MS = 30_000
const MAX_OUTPUT = 10 * 1024 * 1024
const MISSING_RETRY_MS = 30_000
// A response with one of these statuses has no body, and fetch refuses to build one with a body.
const NO_BODY_STATUSES = new Set([204, 205, 304])

export type CliBinary = 'gh' | 'glab'

export interface CliRunResult {
  stdout: string
  code: number
}

export type CliRun = (args: readonly string[], stdin: string | undefined) => Promise<CliRunResult>

export async function runCli(
  binary: CliBinary,
  args: readonly string[],
  stdin: string | undefined,
): Promise<CliRunResult> {
  // A neutral folder keeps the CLI from picking up a repository's own configuration.
  const { stdout, code } = await runTool(binary, args, {
    cwd: homedir(),
    stdin,
    env: { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' },
    timeoutMs: CLI_TIMEOUT_MS,
    maxOutput: MAX_OUTPUT,
  })
  return { stdout, code }
}

const availability = new Map<string, { ok: boolean; at: number }>()

// A missing binary is retried after a short delay so that installing it takes effect without a restart.
export async function cliAvailable(
  binary: CliBinary,
  run: CliRun = (args, stdin) => runCli(binary, args, stdin),
  now: number = Date.now(),
): Promise<boolean> {
  const known = availability.get(binary)
  if (known && (known.ok || now - known.at < MISSING_RETRY_MS)) {
    return known.ok
  }
  let ok: boolean
  try {
    await run(['--version'], undefined)
    ok = true
  } catch {
    ok = false
  }
  availability.set(binary, { ok, at: now })
  return ok
}

export function resetCliAvailability(): void {
  availability.clear()
}

// Both `gh api` and `glab api` print the status line and headers, a blank line, then the body.
export function responseFromCli(stdout: string, code: number, name: string): Response {
  const statusLine = /^HTTP\/\d+(?:\.\d+)?\s+(\d{3})/.exec(stdout)
  if (!statusLine) {
    return new Response(JSON.stringify({ message: `${name} api failed` }), {
      status: code === 0 ? 200 : 500,
    })
  }
  const separator = /\r?\n\r?\n/.exec(stdout)
  const body = separator ? stdout.slice(separator.index + separator[0].length) : ''
  const head = separator ? stdout.slice(0, separator.index) : stdout
  const status = Number(statusLine[1])
  return new Response(NO_BODY_STATUSES.has(status) ? null : body, {
    status,
    headers: cliHeaders(head),
  })
}

function cliHeaders(head: string): Headers {
  const headers = new Headers()
  for (const line of head.split(/\r?\n/).slice(1)) {
    const colon = line.indexOf(':')
    if (colon > 0) {
      try {
        headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim())
      } catch {
        // A header name that fetch does not accept carries nothing Ukemi reads.
      }
    }
  }
  return headers
}

// Sends an HttpFetch request through `gh api` or `glab api`; `endpoint` maps and checks the URL.
export function cliFetch(
  binary: CliBinary,
  host: string,
  endpoint: (url: string) => string,
  run: CliRun,
): HttpFetch {
  return async (url, init = {}) => {
    const path = endpoint(url)
    const method = (init.method ?? 'GET').toUpperCase()
    const stdin = typeof init.body === 'string' ? init.body : undefined
    const args = ['api', '--hostname', host, '--include', '--method', method]
    if (stdin !== undefined) {
      args.push('--header', `Content-Type: ${cliContentType(init.headers)}`, '--input', '-')
    }
    args.push(path)
    const result = await run(args, stdin)
    return responseFromCli(result.stdout, result.code, binary)
  }
}

const DEFAULT_CONTENT_TYPE = 'application/json'
const SAFE_MEDIA_TYPE =
  /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+(?:[ \t]*;[ \t]*[\w!#$&^.+-]+=[\w!#$&^.+-]+)*$/

export function cliContentType(headers: HeadersInit | undefined): string {
  const value = contentTypeHeader(headers)?.trim()
  return value && SAFE_MEDIA_TYPE.test(value) ? value : DEFAULT_CONTENT_TYPE
}

function contentTypeHeader(headers: HeadersInit | undefined): string | undefined {
  if (!headers) {
    return undefined
  }
  if (Array.isArray(headers)) {
    const found = headers.find(([name]) => name.toLowerCase() === 'content-type')
    return found?.[1]
  }
  if (headers instanceof Headers) {
    return headers.get('content-type') ?? undefined
  }
  const name = Object.keys(headers).find((key) => key.toLowerCase() === 'content-type')
  return name ? headers[name] : undefined
}

export function isSafeEndpoint(endpoint: string): boolean {
  return (
    endpoint.startsWith('/') &&
    !/[\n\r\0{}]/.test(endpoint) &&
    !endpoint.startsWith('//') &&
    !endpoint.includes('\\')
  )
}
