module.exports = {
  root: true,
  parser: "@typescript-eslint/parser",
  parserOptions: {
    ecmaVersion: 2022,
    sourceType: "module",
  },
  plugins: ["@typescript-eslint"],
  extends: ["eslint:recommended", "plugin:@typescript-eslint/recommended"],
  env: {
    es2022: true,
    node: true,
  },
  ignorePatterns: [
    "**/dist/**",
    "**/node_modules/**",
    "**/.expo/**",
    "**/*.cjs",
    "**/*.config.js",
  ],
  rules: {
    "@typescript-eslint/no-explicit-any": "error",
    "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    "no-console": "off",
  },
  overrides: [
    {
      files: ["apps/web/src/**/*.{ts,tsx}", "apps/mobile/**/*.{ts,tsx}"],
      plugins: ["react", "react-hooks"],
      extends: [
        "plugin:react/recommended",
        "plugin:react-hooks/recommended",
        "plugin:@typescript-eslint/recommended",
      ],
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
      settings: {
        react: { version: "detect" },
      },
      env: {
        browser: true,
      },
      rules: {
        "react/prop-types": "off",
        "react/react-in-jsx-scope": "off",
      },
    },
    {
      files: ["apps/api/src/**/*.ts", "apps/api/test/**/*.ts"],
      rules: {
        "@typescript-eslint/no-deprecated": "off",
      },
    },
  ],
};
