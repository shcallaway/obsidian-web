---
type: plan
status: active
tags: [homelab, backup/nas]
aliases: [Backup plan, 3-2-1]
created: 2026-11-02
modified: 2026-12-14
owner: "[[Alex Rivera]]"
---
# Home lab backup plan

Nightly snapshots go to the [[NAS setup|NAS]], weekly copies go off site. Read the [[#Restore drill]] first: **a backup is only real once it has been restored**, and ==the last drill was in June==. See also [[Restore drill checklist#Steps]] and [[Network map]].

> [!note] Retention
> Snapshots keep 14 daily and 8 weekly copies. #homelab/retention

> [!warning]- Foldable, shown open
> Do not prune before the weekly copy finishes.

> [!tip] Hint with a list
> - first
> - second

> [!question]
> Is the off-site copy encrypted?

%% a hidden comment that never shows %%

## Restore drill

1. Pick a random dataset.
2. Restore it to `/tmp/drill`.

```bash
zfs send tank/data@weekly | ssh nas zfs recv backup/data
```

```ts
export const retention = { daily: 14, weekly: 8 } as const;
```

```mermaid
graph TD
  A[Nightly] --> B[NAS]
  B --> C[Off site]
```

| Dataset | Size | Notes |
|:--|--:|---|
| photos | 412 | see [[NAS setup\|the NAS]] |
| documents | 38 | `tar` |

- [x] Snapshots scheduled
- [ ] Off-site key rotated

## Embeds

![[Restore drill checklist#Steps]]

![[NAS setup#^uptime]]

![[diagram.png|240]]

![[Home lab backup plan]]

Inline footnote[^1] and a link to a missing page: [[Not written yet]]. A link in a code span stays code: `[[Not a link]]`.

[^1]: Footnotes render at the end.
