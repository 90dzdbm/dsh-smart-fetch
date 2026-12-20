/**
 * dsh-smart-download — entry point.
 *
 * A DSH host plugin that gives agents a download tool which decides for itself
 * how many connections a resource deserves: a handful for a fast direct host,
 * many more for a shaped overseas link such as GitHub. The decision is made
 * from the live network path (host, route, measured throughput), not from a
 * fixed guess.
 *
 * The plugin is host-only: it registers `download`, `download_status`,
 * `download_cancel`, `download_probe` and `download_config`, and adds no
 * browser UI. Only `tools` is injected; everything else is looked up lazily so
 * a host without those services still loads the plugin.
 */
import { resolveConfig, ConfigError } from './src/config.js'
import { DownloadManager } from './src/tasks.js'
import { createTools } from './src/tools.js'

export const name = 'dsh-smart-download'

export const inject = ['tools']

/**
 * Mount the plugin.
 *
 * Config errors are reported once and fall back to defaults so a typo cannot
 * prevent the host from booting.
 *
 * The plugin deliberately exports no `Config` schema: the host validates an
 * exported schema through the Standard Schema protocol, and a plain JSON
 * Schema has no `~standard` member, so exporting one makes the host throw
 * while loading. `src/config.js` validates the raw config instead and reports
 * unknown keys itself.
 */
export function apply(ctx, config) {
  let resolved
  try {
    resolved = resolveConfig(config)
  } catch (error) {
    const detail = error instanceof ConfigError ? error.message : String(error?.message ?? error)
    ctx.logger?.warn?.(`[dsh-smart-download] ${detail}; falling back to defaults`)
    resolved = resolveConfig(undefined)
  }

  const manager = new DownloadManager({
    config: resolved,
    env: process.env,
    logger: ctx.logger,
  })

  const getConfig = () => resolved
  const tools = createTools({ ctx, getConfig, manager, logger: ctx.logger })

  for (const tool of tools) {
    ctx.tools.register(tool)
  }

  ctx.logger?.debug?.(
    `[dsh-smart-download] ready: threads direct=${resolved.threads.direct} proxied=${resolved.threads.proxied} severe=${resolved.threads.severe} proxy=${resolved.proxy}`,
  )

  // Registered last so it runs after the tool registrations above are torn
  // down: a transfer must not outlive the tools that can cancel it.
  ctx.effect(
    () => () => {
      for (const task of manager.tasks.values()) {
        try {
          task.cancel('plugin disposed')
        } catch {}
      }
    },
    'dsh-smart-download.dispose',
  )
}

const plugin = { name, inject, apply }

export default plugin
