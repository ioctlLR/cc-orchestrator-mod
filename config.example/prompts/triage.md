# triage

Triage the QA run's raw defect list against the spec the QA run names: in scope → a card; spec gap → a revision past clarification; duplicate → fold into the one it duplicates; flaky or environment → one QA re-run, kept if it fails again; won't fix → a reason for the merge report. Out the kept defects (defects; empty when none is kept) and the triage summary.

End with fleet_handoff. Its summary is at most 150 words and each citation note one sentence: a longer call is refused, and you call it again with shorter text. Each kept defect is a citation group headed with the defect; the summary is the triage summary.
