## Agent skills

### Issue tracker

GitHub Issues，开在本仓库的 fork（`origin` = `XuShikun/thoughtdagx`）。上游 `chenxiachan/thoughtdag` 的 issue 只作只读上下文。读写本仓库 issue 一律显式带 -R XuShikun/thoughtdagx（裸 gh 会因 remote 排序落到上游）。见 `docs/agents/issue-tracker.md`。

### Triage labels

五个标准 triage 角色沿用默认名（`needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix`），仓库中均已存在。见 `docs/agents/triage-labels.md`。

### Domain docs

single-context：根目录 `GLOSSARY.md` + `docs/adr/`。见 `docs/agents/domain.md`。
