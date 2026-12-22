import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  { ignores: ['dist/', 'coverage/'] },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    rules: {
      // `const { dropped, ...rest } = obj` is how fields are left out.
      '@typescript-eslint/no-unused-vars': ['error', { ignoreRestSiblings: true }],
    },
  },
  {
    // pline.ai responses are dynamic JSON passed through as-is (PlineResponse is
    // Record<string, any> on purpose), and the fake fetch records arbitrary bodies.
    files: ['src/client.ts', 'tests/helpers.ts'],
    rules: { '@typescript-eslint/no-explicit-any': 'off' },
  },
);
