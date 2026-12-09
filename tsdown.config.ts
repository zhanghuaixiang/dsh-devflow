/**
 * Browser client bundle for dsh-ics-devflow, mirroring the DeepSeek Harness
 * `clientBundle` protocol (same closure-factory shape dsh-agent-teams uses):
 *
 * - CJS closure-factory artifact: `window.__ModuleLoader__.load({ id,
 *   factory: (require) => ... })`; externals resolve through the loader
 *   module table (`react`, `react/jsx-runtime` are platform seeds).
 * - Inline styles instead of CSS Modules: the panel is small, and skipping
 *   the lightningcss pipeline keeps the build dependency-light.
 * - Every @deepseek-ai value import is a build error (purity gate): the
 *   frozen module table cannot answer unlisted specifiers. Cross-plugin
 *   collaboration happens through cordis services, not imports.
 */

import { readFileSync } from 'node:fs'
import { defineConfig, type UserConfig } from 'tsdown'

/** Platform seed entries the browser module table answers (external). */
const PLATFORM_MODULES = ['react', 'react/jsx-runtime']

/**
 * Module id this bundle registers under via `__ModuleLoader__.load`. The host
 * looks the bundle up by the plugin's package name, so this must BE the
 * package name — read it from package.json rather than restating it.
 */
const PLUGIN_ID: string = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
).name

const config: UserConfig = {
  name: `${PLUGIN_ID}/client`,
  entry: { client: 'src/client/index.jsx' },
  outDir: 'lib',
  format: 'cjs',
  platform: 'browser',
  dts: false,
  sourcemap: false,
  clean: false,
  deps: {
    neverBundle: (id: string) => PLATFORM_MODULES.includes(id),
    alwaysBundle: (id: string) => !PLATFORM_MODULES.includes(id),
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
  },
  plugins: [{
    name: 'dsh-client-bundle-purity',
    resolveId(source: string) {
      if (!source.startsWith('@deepseek-ai/')) return null
      throw new Error(
        `client bundle purity: "${source}" is not a platform module — `
        + 'cross-plugin value imports are forbidden; collaborate through cordis services',
      )
    },
  }],
  outputOptions: {
    entryFileNames: 'client.js',
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PLUGIN_ID)}, factory: (require) => {`,
    footer: 'return module.exports; } });',
    intro: 'var module = { exports: {} }; var exports = module.exports;',
  },
}

export default config
