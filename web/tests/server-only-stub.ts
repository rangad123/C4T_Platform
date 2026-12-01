/** `server-only` throws under node; import this before a module that reaches it. */
import Module from 'node:module'

const req = Module.createRequire(__filename)
req.cache[req.resolve('server-only')] = { exports: {} } as (typeof req.cache)[string]
