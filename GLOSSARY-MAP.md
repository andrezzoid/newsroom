# Glossary Map

Each mod and skill in this harness keeps its own vocabulary and decisions beside it.

## Contexts

- [prose-lint](./mods/prose-lint/GLOSSARY.md): lints the prose Claude writes and keeps stats on it; decisions in [docs/adr](./mods/prose-lint/docs/adr/)
- [agent skills](./skills/GLOSSARY.md): the orchestrator, workflows, protocols and principles that take work from an idea to a merged pull request

## Relationships

The houston CLI takes the body it posts only from `--body-file`, because prose-lint lints that file before the command runs.
