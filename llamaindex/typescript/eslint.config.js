import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/', 'coverage/'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      // pline.ai responses are dynamic JSON passed through as-is (PlineResponse is
      // Record<string, any> on purpose), so `any` is allowed.
      '@typescript-eslint/no-explicit-any': 'off',
      // `const { dropped, ...rest } = obj` is how fields are left out.
      '@typescript-eslint/no-unused-vars': ['error', { ignoreRestSiblings: true }],
    },
  },
);
