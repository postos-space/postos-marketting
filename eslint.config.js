import js from '@eslint/js';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

/**
 * ESLint 9 flat config.
 *
 * Type-aware rules are on. They cost a slower run, but they are the only ones
 * that catch the mistakes this codebase is actually exposed to: an unawaited
 * promise in a Nest lifecycle hook, or a rejected promise passed where a boolean
 * is expected. `no-floating-promises` in particular is load-bearing here —
 * detached work is written as an explicit `void` in the inline queue publisher,
 * and this rule is what keeps that deliberate choice from spreading by accident.
 *
 * Formatting is Prettier's job; `prettier` goes last so it wins any overlap.
 */
export default [
  {
    ignores: [
      'dist/**',
      'coverage/**',
      'node_modules/**',
      'prisma/migrations/**',
      '**/*.tsbuildinfo',
      'eslint.config.js',
    ],
  },

  js.configs.recommended,

  {
    files: ['{src,test}/**/*.ts'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        // Resolves each file against the nearest tsconfig, so type-aware rules
        // work for src and test without maintaining a project list here.
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
      globals: { ...globals.node },
    },
    plugins: { '@typescript-eslint': tsPlugin },
    rules: {
      ...tsPlugin.configs['eslint-recommended'].overrides[0].rules,
      ...tsPlugin.configs.recommended.rules,
      ...tsPlugin.configs['recommended-requiring-type-checking'].rules,

      // Decorator metadata means interfaces used only as types still appear at
      // runtime; the base rule cannot see that.
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],

      // Nest injects private fields the class may not read yet (loggers on
      // handlers awaiting their platform clients, for one).
      '@typescript-eslint/no-unused-private-class-members': 'off',

      // Prisma's JSON columns and the AWS SDK's loosely typed inputs surface as
      // `any` at the boundary. Banning the type outright would only push the
      // casts somewhere less visible.
      '@typescript-eslint/no-explicit-any': 'warn',

      // Off because it fights the provider pattern: `MockAIProvider.generateText`
      // and `HashingEmbeddingProvider.embed` have to be async to satisfy
      // `AIProvider`, whether or not that particular implementation awaits
      // anything. The rule would demand a pointless `await` or a disable comment
      // on every synchronous implementation of an async contract.
      '@typescript-eslint/require-await': 'off',
    },
  },

  {
    // Tests stub collaborators with `as never` and partial objects on purpose:
    // asserting behaviour should not require constructing a whole Nest graph.
    files: ['test/**/*.ts'],
    rules: {
      // Stubs are `async () => value` by the shape of the method they replace,
      // so demanding an `await` inside them is noise, not a finding.
      '@typescript-eslint/require-await': 'off',

      // Several suites throw strings and plain objects deliberately, to prove the
      // error-handling paths survive a non-Error rejection from an SDK.
      '@typescript-eslint/only-throw-error': 'off',

      // Asserting on a jest mock reads `obj.method` without calling it, which is
      // exactly the pattern this rule exists to catch in production code.
      '@typescript-eslint/unbound-method': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },

  prettier,
];
