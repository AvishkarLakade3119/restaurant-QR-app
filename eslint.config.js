'use strict';

// ESLint 9 flat config. Starts lenient on unused variables (warn) so legacy code does not block CI;
// tighten to "error" once the warnings are cleaned up.
const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  { ignores: ['node_modules/**', 'data/**', 'coverage/**'] },
  js.configs.recommended,
  {
    files: ['src/**/*.js', 'scripts/**/*.js', 'tests/**/*.js', '*.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'commonjs', globals: { ...globals.node } },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', caughtErrors: 'none' }],
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    // page.evaluate() callbacks in the UI test run inside the browser, so document/window exist there.
    files: ['tests/ui.test.js'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
  {
    // Browser scripts share globals across files (common.js -> admin-*.js), so no-undef cannot work here.
    files: ['public/js/**/*.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'script', globals: { ...globals.browser } },
    rules: { 'no-undef': 'off', 'no-unused-vars': 'off', 'no-empty': ['error', { allowEmptyCatch: true }] },
  },
];
