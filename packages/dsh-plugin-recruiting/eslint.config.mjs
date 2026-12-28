import js from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'

const NO_REVERSE_COOKIE_SET_RULES = [
  {
    selector: "MemberExpression[object.property.name='cookies'][property.name='set']",
    message:
      'FORBIDDEN: Never call session.cookies.set to reverse-inject protocol cookies into a browser partition (Browser -> Protocol ONLY invariant).'
  },
  {
    selector: "MemberExpression[object.name='cookies'][property.name='set']",
    message:
      'FORBIDDEN: Never call cookies.set to reverse-inject protocol cookies into a browser partition (Browser -> Protocol ONLY invariant).'
  },
  {
    selector: "CallExpression[callee.property.name='setCookies']",
    message:
      'FORBIDDEN: Never call setCookies to reverse-inject protocol cookies into a browser partition (Browser -> Protocol ONLY invariant).'
  }
]

const NO_BARE_DINGTALK_SESSION_SCAN_RULES = [
  {
    selector:
      "CallExpression[callee.property.name=/^(includes|indexOf)$/] > Literal[value='[DINGTALK_HM_SESSION]']",
    message:
      'FORBIDDEN (Item #703/#788): Never use bare .includes("[DINGTALK_HM_SESSION]") or .indexOf("[DINGTALK_HM_SESSION]") in src/host/**. Anchor detection to structured two-line inbound envelopes via extractDingTalkHmSessionInfo().'
  },
  {
    selector:
      "CallExpression[callee.property.name=/^(includes|indexOf)$/] > Identifier[name='DINGTALK_HM_SESSION_MARKER']",
    message:
      'FORBIDDEN (Item #703/#788): Never use bare .includes(DINGTALK_HM_SESSION_MARKER) or .indexOf(DINGTALK_HM_SESSION_MARKER) in src/host/**. Use structured two-line inbound envelope parsing via extractDingTalkHmSessionInfo().'
  }
]

const NO_RAW_OS_TMPDIR_SPAWN_CWD_RULES = [
  {
    selector:
      "CallExpression[callee.name=/^(spawn|spawnSync|execFile|execFileSync|exec|execSync)$/] ObjectExpression > Property[key.name='cwd'][value.callee.name='tmpdir']",
    message:
      'FORBIDDEN (Item #699/#788): Never pass raw tmpdir() as child-process cwd in src/host/**. Use resolveSafeTempDir()/resolveSafeProbeCwd() from safe-temp-dir.ts.'
  },
  {
    selector:
      "CallExpression[callee.name=/^(spawn|spawnSync|execFile|execFileSync|exec|execSync)$/] ObjectExpression > Property[key.name='cwd'][value.callee.property.name='tmpdir']",
    message:
      'FORBIDDEN (Item #699/#788): Never pass raw os.tmpdir() as child-process cwd in src/host/**. Use resolveSafeTempDir()/resolveSafeProbeCwd() from safe-temp-dir.ts.'
  },
  {
    selector:
      "CallExpression[callee.property.name=/^(spawn|spawnSync|execFile|execFileSync|exec|execSync)$/] ObjectExpression > Property[key.name='cwd'][value.callee.name='tmpdir']",
    message:
      'FORBIDDEN (Item #699/#788): Never pass raw tmpdir() as child-process cwd in src/host/**. Use resolveSafeTempDir()/resolveSafeProbeCwd() from safe-temp-dir.ts.'
  },
  {
    selector:
      "CallExpression[callee.property.name=/^(spawn|spawnSync|execFile|execFileSync|exec|execSync)$/] ObjectExpression > Property[key.name='cwd'][value.callee.property.name='tmpdir']",
    message:
      'FORBIDDEN (Item #699/#788): Never pass raw os.tmpdir() as child-process cwd in src/host/**. Use resolveSafeTempDir()/resolveSafeProbeCwd() from safe-temp-dir.ts.'
  }
]

export default tseslint.config(
  {
    ignores: ['dist/**', 'assets/**', 'vendor/**', 'node_modules/**', 'coverage/**']
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: [
      'src/index.ts',
      'src/shared/**/*.ts',
      'src/host/**/*.ts',
      'tests/**/*.ts',
      'eval/**/*.ts',
      'eval/**/*.mjs',
      'scripts/**/*.mjs',
      'bin/**/*.mjs',
      '*.ts',
      '*.mjs'
    ],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: {
        ...globals.node
      }
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' }
      ],
      'no-restricted-syntax': ['error', ...NO_REVERSE_COOKIE_SET_RULES]
    }
  },
  {
    files: ['src/host/**/*.ts'],
    ignores: ['src/host/services/safe-temp-dir.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...NO_REVERSE_COOKIE_SET_RULES,
        ...NO_BARE_DINGTALK_SESSION_SCAN_RULES,
        ...NO_RAW_OS_TMPDIR_SPAWN_CWD_RULES
      ]
    }
  },
  {
    files: ['src/host/services/safe-temp-dir.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...NO_REVERSE_COOKIE_SET_RULES,
        ...NO_BARE_DINGTALK_SESSION_SCAN_RULES
      ]
    }
  },
  {
    files: ['src/client/**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: {
        ...globals.browser
      }
    },
    plugins: {
      'react-hooks': reactHooks
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' }
      ],
      'no-restricted-syntax': ['error', ...NO_REVERSE_COOKIE_SET_RULES]
    }
  }
)
