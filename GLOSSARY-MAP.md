# Glossary Map

Each mod and skill in this harness keeps its own vocabulary and decisions beside it.

## Contexts

- [prose-lint](./mods/prose-lint/GLOSSARY.md): lints the prose Claude writes and keeps stats on it; decisions in [docs/adr](./mods/prose-lint/docs/adr/)
- [agent skills](./skills/GLOSSARY.md): the orchestrator, workflows, protocols and principles that take work from an idea to a merged pull request

## Relationships

- **agent skills → prose-lint**: the `houston` CLI lints the text it posts with prose-lint's **bundled rules** where there is no **project config** or **user config**, and reports each **alert**
