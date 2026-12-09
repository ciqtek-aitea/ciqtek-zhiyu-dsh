import { readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build as esbuild } from 'esbuild'
import { compile as compileTailwind } from 'tailwindcss'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(__dirname, '..')
const pkgJson = JSON.parse(await readFile(path.join(pkgRoot, 'package.json'), 'utf8'))
const PACKAGE_ID = pkgJson.name

/**
 * Shared DSH browser platform modules (packages/client/web/src/platform.ts).
 * Must NEVER be bundled into the plugin client bundle so React/Cordis/Slots stay singletons.
 */
const DSH_PLATFORM_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit'
]

async function collectClientSourceFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await collectClientSourceFiles(full)))
    } else if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name)) {
      files.push(full)
    }
  }
  return files
}

function extractCandidates(sourceText) {
  const candidates = new Set()
  const rawTokens = sourceText.match(/[^\s"'`<>()]+/g) ?? []
  for (const tok of rawTokens) {
    if (tok.length > 0 && tok.length <= 80 && !tok.includes('http://') && !tok.includes('https://')) {
      candidates.add(tok)
    }
  }
  // Also preserve Tailwind v4 arbitrary-value classes containing parentheses,
  // e.g. h-[min(86vh,760px)], w-[min(96vw,1080px)], text-[var(--paper-ink)], max-h-[calc(100vh-32px)]
  const arbitraryTokens =
    sourceText.match(/[A-Za-z0-9_:/!-]*\[[^\s"'`<>]+\](?:\/[A-Za-z0-9_.[\]%]+)?/g) ?? []
  for (const tok of arbitraryTokens) {
    if (tok.length > 0 && tok.length <= 120 && !tok.includes('http://') && !tok.includes('https://')) {
      candidates.add(tok)
    }
  }
  return candidates
}

async function compileRecruitingStylesheet() {
  const tokensCss = await readFile(path.join(pkgRoot, 'src/client/styles/tokens.css'), 'utf8')
  const recruitingCss = await readFile(
    path.join(pkgRoot, 'src/client/styles/recruiting.css'),
    'utf8'
  )
  const clientFiles = await collectClientSourceFiles(path.join(pkgRoot, 'src/client'))
  const allCandidates = new Set()

  for (const file of clientFiles) {
    const text = await readFile(file, 'utf8')
    for (const token of extractCandidates(text)) {
      allCandidates.add(token)
    }
  }

  // Tailwind v4 without Preflight so we never reset or break DSH's own UI layout
  const tailwindInput = `
@import "tailwindcss/theme.css";
@import "tailwindcss/utilities.css";

@theme inline {
  --color-bg-rail: var(--bg-rail);
  --color-bg-canvas: var(--bg-canvas);
  --color-bg-subtle: var(--bg-subtle);
  --color-bg-elevated: var(--bg-elevated);
  --color-bg-hover: var(--bg-hover);
  --color-bg-active: var(--bg-active);
  --color-bg-inset: var(--bg-inset);
  --color-bg-row-selected: var(--bg-row-selected);
  --color-bg-scrim: var(--bg-scrim);

  --color-border-subtle: var(--border-subtle);
  --color-border-default: var(--border-default);
  --color-border-strong: var(--border-strong);

  --color-text-primary: var(--text-primary);
  --color-text-secondary: var(--text-secondary);
  --color-text-muted: var(--text-muted);
  --color-text-inverse: var(--text-inverse);

  --color-action-primary-bg: var(--action-primary-bg);
  --color-action-primary-hover: var(--action-primary-hover);
  --color-action-primary-text: var(--action-primary-text);
  --color-accent-ai: var(--accent-ai);
  --color-accent-ai-soft: var(--accent-ai-soft);
  --color-accent-ai-border: var(--accent-ai-border);

  --color-status-success: var(--status-success);
  --color-status-success-bg: var(--status-success-bg);
  --color-status-success-border: var(--status-success-border);
  --color-status-warning: var(--status-warning);
  --color-status-warning-bg: var(--status-warning-bg);
  --color-status-warning-border: var(--status-warning-border);
  --color-status-danger: var(--status-danger);
  --color-status-danger-bg: var(--status-danger-bg);
  --color-status-danger-border: var(--status-danger-border);
  --color-status-neutral: var(--status-neutral);
  --color-status-neutral-bg: var(--status-neutral-bg);

  --font-sans: var(--font-sans);
  --font-mono: var(--font-mono);
}
`

  const tailwindPkgDir = path.join(pkgRoot, 'node_modules', 'tailwindcss')
  const compiler = await compileTailwind(tailwindInput, {
    base: pkgRoot,
    loadStylesheet: async (id) => {
      if (id === 'tailwindcss/theme.css') {
        const filePath = path.join(tailwindPkgDir, 'theme.css')
        return { path: filePath, base: tailwindPkgDir, content: await readFile(filePath, 'utf8') }
      }
      if (id === 'tailwindcss/utilities.css') {
        const filePath = path.join(tailwindPkgDir, 'utilities.css')
        return { path: filePath, base: tailwindPkgDir, content: await readFile(filePath, 'utf8') }
      }
      throw new Error(`Unsupported stylesheet import: ${id}`)
    }
  })

  const utilityCss = compiler.build([...allCandidates])

  const scopedReset = `
/* Scoped base reset strictly confined to recruiting plugin containers (zero specificity via :where so utility classes always win) */
:where(.dsh-recruiting-root) {
  box-sizing: border-box;
  font-family: var(--font-sans);
  color: var(--text-primary);
  background-color: var(--bg-canvas);
  line-height: 1.4;
}
:where(.dsh-recruiting-root) *,
:where(.dsh-recruiting-root) *::before,
:where(.dsh-recruiting-root) *::after {
  box-sizing: border-box;
}
:where(.dsh-recruiting-root) button {
  cursor: pointer;
  background-color: transparent;
  border: 0 solid transparent;
  font: inherit;
  color: inherit;
}
:where(.dsh-recruiting-root) button:disabled {
  cursor: not-allowed;
}
:where(.dsh-recruiting-root) input,
:where(.dsh-recruiting-root) select,
:where(.dsh-recruiting-root) textarea {
  font: inherit;
  color: inherit;
}
:where(.dsh-recruiting-root) table {
  border-collapse: collapse;
}
/* macOS window drag support for @kadaliao/dsh-bots & embedded recruiting plugin headers */
[data-dsh-bots-panel] [data-window-drag="true"],
.dsh-recruiting-root [data-window-drag="true"],
[data-dsh-bots-window-drag-strip="true"] {
  -webkit-app-region: drag;
}
[data-dsh-bots-panel] [data-window-drag="true"] :is(button, a, input, select, textarea, [role="button"], [contenteditable="true"]),
.dsh-recruiting-root [data-window-drag="true"] :is(button, a, input, select, textarea, [role="button"], [contenteditable="true"]),
.dsh-recruiting-root [role="dialog"],
.dsh-recruiting-root [role="dialog"] * {
  -webkit-app-region: no-drag;
}
[data-ds-dark-theme] .dsh-recruiting-root,
[data-color-scheme="dark"] .dsh-recruiting-root,
[data-theme="dark"] .dsh-recruiting-root,
.dark .dsh-recruiting-root,
.dsh-recruiting-root[data-theme="dark"] {
  --bg-rail: #0f1115;
  --bg-canvas: #14171d;
  --bg-subtle: #181c24;
  --bg-elevated: #1c202a;
  --bg-hover: #222733;
  --bg-active: #293040;
  --bg-inset: #101318;
  --bg-row-selected: rgba(109, 141, 255, 0.11);
  --bg-scrim: rgba(0, 0, 0, 0.62);
  --border-subtle: #1f242f;
  --border-default: #282e3b;
  --border-strong: #394152;
  --text-primary: #eceff4;
  --text-secondary: #a1a9b8;
  --text-muted: #6c7486;
  --text-inverse: #111318;
  --action-primary-bg: #eef1f6;
  --action-primary-hover: #ffffff;
  --action-primary-text: #111318;
  --accent-ai: #7494ff;
  --accent-ai-soft: rgba(116, 148, 255, 0.14);
  --accent-ai-border: rgba(116, 148, 255, 0.3);
  --status-success: #34d399;
  --status-success-bg: rgba(52, 211, 153, 0.13);
  --status-success-border: rgba(52, 211, 153, 0.28);
  --status-warning: #fbbf24;
  --status-warning-bg: rgba(251, 191, 36, 0.14);
  --status-warning-border: rgba(251, 191, 36, 0.3);
  --status-danger: #f87171;
  --status-danger-bg: rgba(248, 113, 113, 0.14);
  --status-danger-border: rgba(248, 113, 113, 0.3);
  --status-neutral: #9ca3af;
  --status-neutral-bg: rgba(156, 163, 175, 0.14);
}
`

  return `${tokensCss}\n${scopedReset}\n${recruitingCss}\n${utilityCss}`
}

async function buildClientBundle() {
  const compiledCss = await compileRecruitingStylesheet()

  const result = await esbuild({
    entryPoints: [path.join(pkgRoot, 'src/client/dsh-client-plugin.tsx')],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: ['es2022'],
    jsx: 'automatic',
    sourcemap: false,
    minify: true,
    external: DSH_PLATFORM_EXTERNALS,
    define: {
      'process.env.NODE_ENV': '"production"'
    }
  })

  if (!result.outputFiles || result.outputFiles.length === 0) {
    throw new Error('esbuild produced no output for client bundle')
  }

  const cjsBody = result.outputFiles[0].text

  // Safety checks: must NEVER contain reverse cookies.set or inline React runtime
  if (/\bcookies\s*\.\s*set\b/.test(cjsBody)) {
    throw new Error('SECURITY VIOLATION: client bundle contains forbidden cookies.set')
  }

  const wrappedBundle = [
    `window.__ModuleLoader__.load({ id: ${JSON.stringify(PACKAGE_ID)}, factory: (require) => {`,
    `try {`,
    `  if (typeof document !== 'undefined' && document.head) {`,
    `    var __styleId = 'dsh-recruiting-plugin-styles';`,
    `    var __styleEl = document.getElementById(__styleId);`,
    `    if (!__styleEl) {`,
    `      __styleEl = document.createElement('style');`,
    `      __styleEl.id = __styleId;`,
    `      __styleEl.setAttribute('data-dsh-plugin', ${JSON.stringify(PACKAGE_ID)});`,
    `      document.head.appendChild(__styleEl);`,
    `    }`,
    `    var __cssText = ${JSON.stringify(compiledCss)};`,
    `    if (__styleEl.textContent !== __cssText) __styleEl.textContent = __cssText;`,
    `  }`,
    `} catch (_) {}`,
    'var module = { exports: {} }; var exports = module.exports;',
    cjsBody,
    'return module.exports;',
    `}, meta: () => ({ stylesheets: { "src/client/recruiting.css": { text: () => ${JSON.stringify(compiledCss)} } } }) });`
  ].join('\n')

  const outPath = path.join(pkgRoot, 'dist/client.js')
  const cssOutPath = path.join(pkgRoot, 'dist/recruiting.css')
  await writeFile(outPath, `${wrappedBundle}\n`, 'utf8')
  await writeFile(cssOutPath, compiledCss, 'utf8')

  const jsKb = (Buffer.byteLength(wrappedBundle, 'utf8') / 1024).toFixed(1)
  const cssKb = (Buffer.byteLength(compiledCss, 'utf8') / 1024).toFixed(1)
  console.log(`[build-client] emitted dist/client.js (${jsKb} kB) + dist/recruiting.css (${cssKb} kB)`)
}

await buildClientBundle()
