/** The local API token: a per-state-directory secret that local scripts read to call the submit routes. */
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const TOKEN_FILE = 'api-token'
/** Tokens seen before, by state directory, so route handlers read the file once. */
const cache = new Map<string, string>()

/** Returns the state directory's API token, creating a random one (mode 0600) on first use. */
export function apiToken(stateDir: string): string {
  const known = cache.get(stateDir)
  if (known) return known
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const file = join(stateDir, TOKEN_FILE)
  let token = ''
  try { token = readFileSync(file, 'utf8').trim() } catch { token = '' }
  if (!/^[\w-]{32,64}$/.test(token)) {
    token = randomBytes(24).toString('hex')
    writeFileSync(file, `${token}\n`, { mode: 0o600 })
    chmodSync(file, 0o600)
  }
  cache.set(stateDir, token)
  return token
}

/** Whether an `authorization` header carries the state directory's token as `Bearer <token>`. */
export function tokenAuthorized(stateDir: string, header: string | undefined): boolean {
  if (!header?.startsWith('Bearer ')) return false
  const given = Buffer.from(header.slice('Bearer '.length).trim())
  const expected = Buffer.from(apiToken(stateDir))
  return given.length === expected.length && given.equals(expected)
}
