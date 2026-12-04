import js from '@eslint/js'
import security from 'eslint-plugin-security'
import globals from 'globals'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  { ignores: ['dist', 'coverage', 'node_modules', 'src/web/assets.generated.ts'] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  security.configs.recommended,
  {
    languageOptions: { globals: globals.node },
    rules: {
      'no-console': 'off',
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
    },
  },
  {
    // detect-object-injection flags every obj[key]. Here keys either come from the
    // data model defined in code, or user input is checked against a Map / Object.hasOwn
    // before use (validateValues, formula FUNCTIONS, ERP lookup tables), so the rule
    // only produces noise. Prototype-pollution cases are covered by tests instead.
    files: ['src/**/*.ts', 'web/**/*.ts'],
    rules: { 'security/detect-object-injection': 'off' },
  },
  {
    // Tests poke at loosely-typed JSON responses and known-present fixtures.
    files: ['test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      'security/detect-object-injection': 'off',
    },
  },
)
