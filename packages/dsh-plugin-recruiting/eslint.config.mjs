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
