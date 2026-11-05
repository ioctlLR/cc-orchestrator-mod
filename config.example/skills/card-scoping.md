# Card scoping

A card is the input of one `software` pipeline: a chunk of work sized for a local model. Cards with no deps between them run in parallel and integrate in completion order. These rules are guidelines and guardrails, not a calculation:

1. One observable behaviour change, or one behaviour-neutral refactor, never both.
2. Acceptance the test writer can turn into tests from the fact sheet alone.
3. Within one module boundary where possible; across one only for an interface change with both sides in the card.
4. No unrelated cleanup or renames.
5. Dependencies on other cards stated; no assuming another card's unintegrated work.

The cards together cover the spec's acceptance criteria, each criterion in a card, and nothing the spec does not ask for.
