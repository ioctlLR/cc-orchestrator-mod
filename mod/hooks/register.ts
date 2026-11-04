// The fleet mod: one codebase, the role from userConfig (DESIGN §2):
// client (terminal chats and issue chats) or agent (Anthropic agents fleetd
// launches). This file owns the module graph's only on('session.start'), since
// validate refuses two even on exclusive branches; it calls the role's start.
import type { Register } from 'claude-code'
import { readOptions } from './options.ts'
import { registerClient, startClient } from './client/index.ts'
import { registerAgent, startAgent } from './agent/index.ts'

export const register: Register = (on, options) => {
  const opts = readOptions(options)
  if (opts.role === 'client') registerClient(on, opts)
  else registerAgent(on, opts)

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if (opts.role === 'client') await startClient($, e, opts)
    else await startAgent($, e, opts)
    return started
  })
}
