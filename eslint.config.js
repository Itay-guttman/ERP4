// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', 'specs/**', 'coverage/**'] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    rules: {
      // Money and quantities must never be JS numbers; see docs/invariants.md invariant 4.
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.name='parseFloat']",
          message: 'Use decimal.js (packages/money) for money and quantities, never parseFloat.',
        },
      ],
    },
  },
  {
    // ADR-0002: core code never imports ERP4 Custom code; the server loads it at run time.
    files: ['**/*.{ts,tsx,js}'],
    ignores: ['**/*.custom/**', '**/*.custom.*'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@erp4/reg-il',
                '@erp4/reg-il/*',
                '@erp4/migrate-priority',
                '@erp4/migrate-priority/*',
                '@erp4/migrate-netsuite',
                '@erp4/migrate-netsuite/*',
                '**/*.custom',
                '**/*.custom/**',
                '**/*.custom.*',
              ],
              message:
                'Core code must not import ERP4 Custom code (ADR-0002). Register it in custom-modules instead.',
            },
          ],
        },
      ],
    },
  },
  {
    // ERP4 apps (the starter kit and the examples) are plain Node.js with no build step.
    files: ['packages/create-erp4-app/**/*.js', 'examples/**/*.js'],
    languageOptions: {
      globals: Object.fromEntries(
        ['fetch', 'URL', 'URLSearchParams', 'console', 'process', 'setInterval', 'setTimeout'].map(
          (g) => [g, 'readonly'],
        ),
      ),
    },
  },
  {
    files: ['**/*.test.ts'],
    rules: { '@typescript-eslint/no-non-null-assertion': 'off' },
  },
);
