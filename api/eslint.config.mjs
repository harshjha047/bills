import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/"] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    rules: {
      // Express identifies error handlers by their 4 parameters, so unused `_next` must stay.
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      // With noUncheckedIndexedAccess, regex groups that the match guarantees are typed string | undefined;
      // `!` states that guarantee, where `?? ""` would hide a broken pattern.
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },
);
