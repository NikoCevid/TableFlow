// @ts-check
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/**
 * Packages that must never reach the database layer. The web app, the design
 * system and the shared validation schemas talk to the API only.
 */
const NO_DATABASE_ACCESS = ['apps/web/**', 'packages/ui/**', 'packages/validation/**'];

const FLOAT_PARSING_MESSAGE =
  'parseFloat is banned: money is integer minor units. Use parseToMinorUnits() from @tableflow/shared.';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/.next/**',
      '**/coverage/**',
      '**/next-env.d.ts',
      '**/playwright-report/**',
      '**/test-results/**',
      '.artifacts/**',
      'packages/database/src/generated/**',
      // Generated from the API's OpenAPI document (pnpm api-client:generate).
      'packages/api-client/src/schema.ts',
    ],
  },

  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,

  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.node },
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    linterOptions: {
      reportUnusedDisableDirectives: 'error',
    },
    rules: {
      // --- Project rules (master spec, chapter 2) -------------------------
      '@typescript-eslint/no-explicit-any': 'error',
      'no-restricted-globals': ['error', { name: 'parseFloat', message: FLOAT_PARSING_MESSAGE }],
      'no-restricted-properties': [
        'error',
        { object: 'Number', property: 'parseFloat', message: FLOAT_PARSING_MESSAGE },
        { object: 'globalThis', property: 'parseFloat', message: FLOAT_PARSING_MESSAGE },
        { object: 'window', property: 'parseFloat', message: FLOAT_PARSING_MESSAGE },
      ],

      // --- Correctness ----------------------------------------------------
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/restrict-template-expressions': [
        'error',
        { allowNumber: true, allowBoolean: false, allowNullish: false },
      ],
      eqeqeq: ['error', 'always'],
      // NestJS modules are decorated classes that may only carry static factories.
      '@typescript-eslint/no-extraneous-class': ['error', { allowWithDecorator: true }],
      'no-console': 'error',
      'no-eval': 'error',
      'no-implied-eval': 'off',
      '@typescript-eslint/no-implied-eval': 'error',
    },
  },

  // Layering: these packages must not import Prisma or the database package.
  {
    files: NO_DATABASE_ACCESS,
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@prisma/*',
                '@prisma/client',
                'prisma',
                '@tableflow/database',
                '@tableflow/database/*',
              ],
              message:
                'This package must not access the database layer. Go through the API (web/ui) or keep schemas persistence-free (validation).',
            },
          ],
        },
      ],
    },
  },

  // Tests: relax rules that only add noise in assertions.
  {
    files: ['**/*.test.ts', '**/test/**/*.ts', '**/testing/**/*.ts'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/unbound-method': 'off',
    },
  },

  // React code: browser globals and the rules of hooks (incl. the React Compiler checks).
  {
    files: ['apps/web/**/*.{ts,tsx}', 'packages/ui/**/*.{ts,tsx}'],
    ...reactHooks.configs.flat['recommended-latest'],
    languageOptions: { globals: { ...globals.browser } },
  },

  // CLI entry points may write to stdout/stderr.
  {
    files: ['**/scripts/**/*.ts', '**/prisma/seed.ts', '**/src/cli/**/*.ts'],
    rules: { 'no-console': 'off' },
  },

  // Plain JS/MJS config files are not part of a TypeScript project.
  {
    files: ['**/*.{js,mjs,cjs}'],
    ...tseslint.configs.disableTypeChecked,
  },

  // k6 scripts run in k6's own JavaScript runtime.
  {
    files: ['load/**/*.k6.js'],
    languageOptions: { globals: { __ENV: 'readonly', __VU: 'readonly', __ITER: 'readonly' } },
  },

  prettier,
);
