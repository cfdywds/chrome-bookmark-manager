/* 书签管家 · ESLint flat config（ESLint 9+） */
import globals from 'globals';

export default [
  {
    files: ['js/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: {
        ...globals.browser,
        ...globals.webextensions,
        BM: 'readonly',
        BMAnalyzer: 'readonly',
        BM_CONST: 'readonly',
        BM_RULES: 'readonly',
        BMUpdater: 'readonly',
        BMPinyin: 'readonly',
        BMPopupDnd: 'readonly',
        BMPopupModals: 'readonly',
        BMSearchEngine: 'readonly',
        BMUpdater: 'readonly',
        UI: 'readonly'
      }
    },
    rules: {
      'no-undef': 'error',
      'no-dupe-keys': 'error',
      'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none', varsIgnorePattern: '^_' }],
      'no-console': 'off',
      'no-empty': ['warn', { allowEmptyCatch: true }],
      'no-constant-condition': ['error', { checkLoops: false }]
    }
  },
  {
    files: ['js/background.js'],
    languageOptions: {
      globals: {
        ...globals.serviceworker,
        ...globals.webextensions,
        BM_CONST: 'readonly',
        BM_RULES: 'readonly',
        BMUpdater: 'readonly'
      }
    }
  },
  {
    files: ['tests/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node }
    }
  },
  {
    ignores: ['node_modules/', '.workbuddy/']
  }
];
