# Review remediation checklist

Stable numbering follows the user's approved list. Updated30 November2026.
Status definitions: IN PROGRESS is not merged; PENDING needs work; BASELINE VERIFIED describes existing behavior, not a new fix; UNVERIFIED requires evidence. Production remains v340 until a separately recorded deployment.

Latest local verification: item28 full native4570 passed,17 skipped,0 failed. Independent review found a CRLF/CSP mismatch; a failing Windows-source regression now passes after normalization. Five startup controls pass; three browser scenarios await Linux CI. Items23–28 remain unmerged; the saved-review browser fixture asserts read-only opening and explicit fresh Auto-Pick. Production deployment remains separate.
