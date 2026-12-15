/**
 * dsh-pr-tower Host entry.
 *
 * The bundle inserts one Host row. This entry starts the watcher service and registers the
 * panel's authenticated RPC routes; the browser half lives in ./client.js.
 */

import { PrTowerService } from './src/host/tower.js'
import { registerPrTowerRpc } from './src/host/rpc.js'

export const name = 'dsh-pr-tower'
export const inject = []

/**
 * @param {any} ctx - Cordis Host context.
 * @param {Record<string, any>} [config] - Optional row config: stateDir, ghCommand, gitCommand, repoLimit.
 */
export function apply(ctx, config = {}) {
  const service = new PrTowerService(ctx, { config })
  const ready = service.init()
  ready.catch(error => {
    try { ctx.logger?.warn?.(`dsh-pr-tower: initialization failed: ${error?.message || error}`) } catch { /* ignore */ }
  })

  let stop = () => {}
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => { void service.stop() }, 'dsh-pr-tower: watcher lifecycle')
  }

  const register = () => {
    registerPrTowerRpc(ctx, service)
  }
  if (typeof ctx.inject === 'function') {
    // RPC routes need the Host connection service. Everything else is optional and feature-detected.
    ctx.inject(['connection'], () => register())
  } else {
    register()
  }
  return service
}
