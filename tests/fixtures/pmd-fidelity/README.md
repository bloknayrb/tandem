# Fidelity check fixtures

Written for Tandem's .pmd fidelity check (`scripts/pmd-fidelity.ts`, ADR-063 rule 6). They are not from the PMD spec repository, so they do not follow `PMD_SPEC_COMMIT` and its MIT licence (`../pmd/LICENSE`) does not cover them.

- `fidelity.pmd`: Tandem's own sample text, part of this repository. The fonts embedded in it are copied byte for byte from the spec samples in `../pmd/` (`article.pmd`, `form.pmd`), under the SIL Open Font License 1.1 (`OFL.txt`, copied from there).
- `fidelity-golden.json`: the hand-written golden counts for every sample the check reads, this one and the spec samples in `../pmd/`.
