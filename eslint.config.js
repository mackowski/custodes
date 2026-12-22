// @ts-check
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  {
    ignores: [
      '**/dist/**',
      '**/.wrangler/**',
      '**/node_modules/**',
      '**/coverage/**',
      '**/worker-configuration.d.ts',
      // Built by evals/build-runtime.sh (git-ignored).
      'evals/output/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
      globals: { ...globals.es2022 },
    },
    rules: {
      // Security-relevant strictness
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      // this.sql`...` statements are side-effecting tagged templates (Agents SDK SQL).
      '@typescript-eslint/no-unused-expressions': ['error', { allowTaggedTemplates: true }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/consistent-type-imports': ['error', { prefer: 'type-imports' }],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
    },
  },
  {
    files: ['**/*.test.ts'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },
  {
    // typescript-eslint 8.73: the global URL (workers-types) and node:url's URL are two declared
    // classes, so `readFileSync(new URL(...))` is flagged. In Node they are the same class. Node
    // tests and scripts only; Worker code keeps the rule.
    files: ['**/*.test.ts', '**/scripts/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-class-instance-assignment': 'off',
    },
  },
  {
    files: [
      'eslint.config.js',
      '**/*.config.{js,mjs,ts}',
      'scripts/**/*.ts',
      'scripts/**/*.mjs',
      'apps/cli/**/*.ts',
      'evals/**/*.mjs',
      '.claude/hooks/**/*.mjs',
    ],
    languageOptions: { globals: { ...globals.node } },
  },
  prettier,
);
