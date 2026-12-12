import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', 'coverage/**', 'node_modules/**', 'clients/typescript/schema.d.ts'] },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      globals: globals.node,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      // Money must never go through floating point.
      'no-restricted-globals': ['error', 'parseFloat'],
      'no-restricted-properties': [
        'error',
        {
          object: 'Number',
          property: 'parseFloat',
          message: 'Do not parse money/quantities as floats.',
        },
      ],
      // Nest classes are used as DI tokens, so they must be value imports.
      '@typescript-eslint/consistent-type-imports': 'off',
      '@typescript-eslint/no-extraneous-class': 'off',
      // Nest options and swagger DTOs are classes that are routinely satisfied with object literals.
      '@typescript-eslint/no-unsafe-class-instance-assignment': 'off',
    },
  },
  {
    // D-005: the costing code does money in bigint only. No Math.*, no float parsing or formatting.
    files: [
      'src/modules/inventory/domain/money.ts',
      'src/modules/reports/domain/costing-report.ts',
      'src/modules/reports/domain/report-rules.ts',
    ],
    rules: {
      'no-restricted-globals': ['error', 'parseFloat'],
      'no-restricted-properties': [
        'error',
        ...['round', 'floor', 'ceil', 'trunc', 'pow', 'sqrt'].map((property) => ({
          object: 'Math',
          property,
          message: 'Money is bigint: no floating-point arithmetic (D-005).',
        })),
        { object: 'Number', property: 'parseFloat', message: 'No float parsing of money (D-005).' },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.property.name='toFixed']",
          message: 'No toFixed on money (D-005).',
        },
      ],
    },
  },
  {
    files: ['**/*.js', '**/*.mjs'],
    ...tseslint.configs.disableTypeChecked,
  },
);
