import js from '@eslint/js';
import parser from '@typescript-eslint/parser';
import globals from 'globals';
export default [
  { ignores: ['dist/**', 'site/**', 'node_modules/**', 'private/**'] },
  { files: ['**/*.js', '**/*.mjs', '**/*.ts'], languageOptions: { globals: { ...globals.browser, ...globals.node } }, rules: { ...js.configs.recommended.rules, 'no-unused-vars': 'off' } },
  { files: ['**/*.ts'], languageOptions: { parser }, rules: { 'no-undef': 'off' } },
];
