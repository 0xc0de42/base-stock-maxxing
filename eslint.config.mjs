// Backend, indexer, frontend and packages/http. Tooling is not linted yet.
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

export default [
  {
    files: ["backend/src/**/*.ts", "packages/indexer/**/*.ts"],
    ignores: ["packages/indexer/ponder-env.d.ts", "packages/indexer/.ponder/**", "packages/indexer/generated/**"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { project: ["./backend/tsconfig.json", "./packages/indexer/tsconfig.json"], tsconfigRootDir: import.meta.dirname },
    },
    plugins: { "@typescript-eslint": tseslint.plugin },
    rules: {
      "@typescript-eslint/no-floating-promises": ["error", { ignoreVoid: false }],
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/only-throw-error": "error",
      "@typescript-eslint/ban-ts-comment": "error",
    },
  },
  {
    files: ["frontend/src/**/*.{ts,tsx}", "frontend/app/**/*.{ts,tsx}", "frontend/instrumentation*.ts", "packages/http/src/**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { project: ["./frontend/tsconfig.json", "./backend/tsconfig.json"], tsconfigRootDir: import.meta.dirname, ecmaFeatures: { jsx: true } },
    },
    plugins: { "@typescript-eslint": tseslint.plugin, "react-hooks": reactHooks },
    rules: {
      "@typescript-eslint/no-floating-promises": ["error", { ignoreVoid: false }],
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/only-throw-error": "error",
      "@typescript-eslint/ban-ts-comment": "error",
      "react-hooks/rules-of-hooks": "error",
    },
  },
];
