# `pi` configuration

This folder contains my configuration for `pi`.

## Validation

- **TypeScript compilation**: When validating TypeScript changes to extensions, use the `tsconfig.json` file in that folder (`cd agent/extensions && tsc -p tsconfig.json`).
- **Formatting**: Use `oxfmt` to format all files in this folder (`oxfmt` from the repository root; configured in `.oxfmtrc.json`).
- **Git**: This configuration is tracked via a bare Git repository using a sparse checkout. Because of this special setup don't perform any `git` operations in this folder.

## Documentation and code organization

- Extensions should live in their own folder with an `index.ts` entrypoint, even when they consist of a single file.
- Extensions should include comments explaining the core logic and design. Don't go overboard: comments shouldn't explain what's obvious from the code.
- Don't add `README` files, comments in the implementation code is more than enough.
