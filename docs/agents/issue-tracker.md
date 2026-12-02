# Issue tracker: GitHub

Issues and PRDs for `darjss/vit-store` live in GitHub Issues.

## Tools

- Prefer T3 Code's issue tools (`list_issues`, `read_issue`, `create_issue`, `comment_on_issue`, `set_issue_state`, `link_issue`) when available.
- Fallback when outside T3 Code: `gh issue create|view|list|comment|edit|close` (infers repo from `git remote -v`).

## Triage labels

Canonical five-label vocabulary (1:1 in this tracker): `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`.

## Pull requests as a triage surface

**PRs as a request surface: no.** External PRs are not incoming requests; collaborators' in-flight PRs are left alone.
