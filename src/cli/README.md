# src/cli/

CLI domain. The root `cli.ts` imports these modules. They are side-effect-free so the unit suite can import them.

## Modules

- `output.ts` — TTY banner + indexing status (TTY startup output).
- `parse.ts` — argument parsing: flags, usage text, and the refusal a user-shaped `serve` gets.
