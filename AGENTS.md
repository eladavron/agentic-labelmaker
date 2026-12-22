# Agent instructions

This repo is an agent-driven label maker for thermal label printers (Marklife P15/P12 built in; Brother QL/P-touch, Dymo LabelWriter/LabelManager and other Marklife models via `@thermal-label` drivers). Everything runs through the Node CLI `node src/cli.mjs`, so it works the same in any coding agent or terminal.

- For any request to design, preview or print a label (regular or cable), set up the environment or a printer, or add/calibrate a label roll or color: **read and follow [.claude/skills/label-designer/SKILL.md](.claude/skills/label-designer/SKILL.md)**. It is an [Agent Skills](https://agentskills.io) skill, auto-discovered by Claude Code and GitHub Copilot; other agents should open the file directly.
- **First run:** if `node_modules/` or `labelmaker.config.json` is missing, run the skill's setup (§0) first — check Node, `npm install`, `node src/cli.mjs doctor`, configure the printer and rolls — then continue with the user's request. `doctor` always tells you the next setup step.
- The user's printer, calibration and owned rolls are in `labelmaker.config.json` (personal, git-ignored). Shared data: `printers/`, `templates/`, `colors.json` (schemas in `schemas/`). If the user doesn't say which roll/color to use, ask — don't guess.
- Work in millimetres. Designs are SVGs in `designs/` with a mm viewBox for **one face** of the label.
- Always run `node src/cli.mjs preview ...`, inspect `out/<name>/preview.png`, show it to the user, and **never run `node src/cli.mjs print` until the user explicitly approves that preview**.
- `out/` is generated output. Run `npm test` after changing code in `src/`; see [CONTRIBUTING.md](CONTRIBUTING.md) for adding printers and templates.
