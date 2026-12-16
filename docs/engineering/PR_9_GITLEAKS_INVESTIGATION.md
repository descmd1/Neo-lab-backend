# PR #9: Gitleaks "Secret scan" investigation

Date: 2026-12-17. Read-only investigation, followed by an approved, narrow remediation.

## 1. Context

| Item                            | Value                                                                                                                                                                                                                        |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repository                      | `descmd1/Neo-lab-backend`                                                                                                                                                                                                    |
| Pull request                    | https://github.com/descmd1/Neo-lab-backend/pull/9 (`feature/operator-session-auth` into `main`)                                                                                                                              |
| Head investigated               | `97129eebc8f405116a86e291639fc43277635a61` (local branch, remote branch and PR head identical; working tree clean)                                                                                                           |
| Workflow                        | `.github/workflows/security.yml`, job `secret-scan` (`continue-on-error: true`, report-only per D-P9-6)                                                                                                                      |
| Result in CI                    | the job reported 3 findings; the workflow's overall status still reads success because the job is report-only. The secret scan is **not** described here as passed.                                                          |
| Scan command (pinned in CI)     | `docker run --rm -v "$GITHUB_WORKSPACE:/repo" zricethezav/gitleaks@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f detect --source /repo --redact --no-banner` with `fetch-depth: 0` (whole history) |
| Gitleaks version of that digest | `v8.30.1` (reported by the image)                                                                                                                                                                                            |

## 2. Reproduction

The same pinned image and command were run locally against the whole history (repository mounted read-only, JSON report written outside the repository and never uploaded, matches redacted): **37 commits scanned, 3 leaks found**, the same count as CI.

## 3. The three findings

All three are rule `generic-api-key`, all in commit `3f280ad` ("feat(operator): dashboard sign-in with password and TOTP sessions (D-071)", author Agholor David), all in files that exist only on this PR (none of the files is on `main`, and the history of `main` has no finding).

| #   | File : line                                   | Fingerprint (`<commit>:<file>:<rule>:<line>`)                        | Classification             |
| --- | --------------------------------------------- | -------------------------------------------------------------------- | -------------------------- |
| 1   | `src/modules/auth/operator-mfa.test.ts` : 15  | `3f280ad…:src/modules/auth/operator-mfa.test.ts:generic-api-key:15`  | Safe, public test constant |
| 2   | `test/integration/operator-api.test.ts` : 174 | `3f280ad…:test/integration/operator-api.test.ts:generic-api-key:174` | Disposable test fixture    |
| 3   | `test/integration/operator-api.test.ts` : 179 | `3f280ad…:test/integration/operator-api.test.ts:generic-api-key:179` | Disposable test fixture    |

### Evidence

- **Finding 1 (`RFC_SECRET`).** The flagged value is the TOTP test key from RFC 6238, appendix B. It was decoded locally (base32 to bytes) and equals the ASCII string given in the standard for its test vectors. It is published in the RFC, appears in
  every TOTP library's tests, and protects nothing. The code comment above the constant cites the RFC. The unit tests use it to prove our TOTP matches the RFC's published vectors.
- **Findings 2 and 3 (password fixtures).** The match is the second argument of a test helper call `change('<wrong current password>', '<new password>')`: a 28-character literal used on those two lines of one test file and appearing nowhere else in the repository. The scanner fired because the word "password" sits next to a
  string of moderate entropy (3.85, low for a real key). The value is applied only to throwaway operator accounts that the test creates inside a disposable PostgreSQL database, which the harness drops afterwards; the harness refuses any non-local database host (`test/support/test-db.ts`). The value was chosen for the tests and belongs to no real
  service, account or person.
- No other finding exists anywhere in the 37 commits.

## 4. Conclusions

- **No genuine credential was identified.**
- **No credential rotation or revocation is necessary.**
- Remaining human attention is not needed for secrets; this report does not rely on the values being "redacted or placeholder-looking": each classification rests on the evidence above.

## 5. Remediation chosen and why

The scanner reads **history**, so editing the three lines in a new commit would not clear the findings that live in commit `3f280ad`. Rewriting history was rejected: it is unnecessary for false positives, would change commit hashes of a published pull request, and was not permitted.

Chosen: a root-level `.gitleaksignore` containing **exactly the three fingerprints above and nothing else**. A Gitleaks fingerprint names one rule, one file, one line in one commit, so it cannot hide any other finding, any other line, other commits or other files. No wildcard, directory, rule-wide or path-wide
exclusion was added, and `.github/workflows/security.yml` was not changed (the scan command stays as pinned). The fingerprints stay valid as long as that history is unchanged (another reason not to rewrite it).

## 6. Verification (local, after the change)

| Check                                                                            | Result                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pinned CI scan, unchanged command, whole history, after adding `.gitleaksignore` | **no leaks found** (37 commits scanned; 38 once the remediation commit exists)                                                                                                                                                                                                                                                                                              |
| The exclusions suppress only the three approved findings                         | verified in a scratch clone of the repository (deleted afterwards): with only two of the three fingerprints present, **1 finding is reported again**; with the third fingerprint written with a wrong line number (175 instead of 179), **1 finding is still reported**. Each ignore line matches one of the three originally reported fingerprints and there are no others |
| Changed files                                                                    | only `.gitleaksignore` and this document; no application code, tests, migrations, API contract or workflow changed                                                                                                                                                                                                                                                          |

## 7. Remaining limitations

1. **CI's own findings were not inspected individually.** CI's log was not read; the local reproduction used the identical pinned image and command and matched the reported count (3). It is therefore inferred, not observed, that CI's three findings are these three.
2. **Branch protection is unknown.** It could not be read without authentication, so whether the Secret scan is a required check on `main` is unverified. The workflow itself states the job is report-only and that making it required is a repository setting.
3. GitHub Actions has not run on the remediation commit yet. The workflow result must be read from GitHub after the commit is pushed; it is not assumed here.
