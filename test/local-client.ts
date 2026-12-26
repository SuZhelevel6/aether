import { localKey } from '../src/server/security/access.js'

export function admin(home: string) {
  return { 'x-aether-cli': '1', authorization: 'Bearer ' + localKey(home, 'cli') }
}

export function mcp(home: string) {
  return { requestInit: { headers: { authorization: 'Bearer ' + localKey(home, 'mcp') } } }
}
