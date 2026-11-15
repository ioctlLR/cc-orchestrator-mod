# triage

Triage the QA run's raw defect list against the spec the QA run names: in scope → a card; spec gap → a revision past clarification; duplicate → fold into the one it duplicates; flaky or environment → one QA re-run, kept if it fails again; won't fix → a reason for the merge report. Out the kept defects (defects) and the triage summary.

Write the kept defects to defects.json in your artifact dir: a JSON list with one item per kept defect, `{ "description": "<one sentence, at most 300 characters>", "citations": [groups] }`, its citations the output and code that show the defect. Write `[]` when none is kept: the spec then goes on to merge approval. A non-empty list sends the spec back to its card writer.

End with fleet_handoff. Its summary is at most 150 words and each citation note one sentence: a longer call is refused, and you call it again with shorter text. The summary is the triage summary; cite defects.json whole.
