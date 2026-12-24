import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      '.cache/**',
      'packages/**/dist/**',
      'services/**/dist/**',
      'src/**/*.mjs',
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts'],
    linterOptions: {
      reportUnusedDisableDirectives: false,
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      // The legacy codebase does not yet have a no-unused cleanup baseline;
      // TypeScript remains the source of truth for type correctness while this
      // lint gate enforces runtime-safety rules on every production source.
      '@typescript-eslint/no-unused-vars': 'off',
      'no-console': 'error',
      'no-constant-condition': 'off',
      'no-prototype-builtins': 'off',
      'no-useless-assignment': 'off',
      'preserve-caught-error': 'off',
      'prefer-const': 'off',
      eqeqeq: 'off',
    },
  },
  {
    files: ['src/scripts/**/*.ts'],
    rules: {
      'no-console': 'off',
    },
  },
);
