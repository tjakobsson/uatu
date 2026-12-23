# src/ignore/

The `.gitignore` + `.uatu.json ignore` engine + the file's single config loader.

## Modules

- `config.ts` — the `.uatu.json ignore` block: exclude patterns and `respectGitignore`, with a warning for the retired `include`.
- `engine.ts` — the ignore engine.
