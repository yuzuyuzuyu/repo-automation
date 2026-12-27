# Repository automation

Shared GitHub Actions, Renovate policy and maintenance controllers for repositories
owned by this fleet. Consumers use a full commit SHA with a release-version
comment; Renovate proposes updates to both the actions and versioned presets.
No submodules, vendored scripts or synchronization command are needed.

## What lives here

| Component | Purpose |
| --- | --- |
| `.github/workflows/renovate-runner.yml` | App authentication, lookup token routing, keepalive, branch-protection preflight, digest-pinned Renovate engine and retained Docker candidates. |
| `actions/readiness` | Publish `Dependency update safety` from Renovate statuses on the exact PR head. No checkout or PR code execution. |
| `actions/watchdog` | Check stalled updates and retry allowlisted workflow failures once. |
| `actions/security-scan` | Install pinned Trivy, scan configured targets, reconcile issues, save reports/state, optionally upload SARIF and request a rebuild. |
| `actions/publication` | Emit `ready` only for the current default-branch revision with successful CI. Existing PR build behavior is preserved; publishers still exclude PRs themselves. |
| `actions/host-audit` | Reconcile a completed host audit without performing infrastructure operations. |
| `actions/keepalive` | Re-enable active or inactivity-disabled workflows, leaving manual disables alone. |
| `public.json`, `private.json`, `default.json` | Common Renovate policy and visibility-specific merge behavior. |
| Individual rule presets | Shared rules referenced at their original position so local exceptions and age annotations preserve precedence. |
| `src/`, `tests/` | Controller implementations, decision tests, action integration tests and Renovate policy tests. |

Repository-specific builds, package publishing, deployments, database upgrades and
infrastructure playbooks remain in their owning repositories. Each consumer keeps
its schedules, workflow/job names, permissions, `.github/maintenance.json`, scan
categories, retry allowlist and custom Renovate managers/exceptions.

See [maintenance behavior](docs/maintenance.md) for remediation windows, quiet
issue updates, lockfiles, age gates and bounded retries.

## Ansible collection checksums

A caller can pass `ansible-collection-checksums: true` to the shared Renovate
runner. It applies only to the root `requirements.yml` and requires the matching
`requirements.collections.sha256` lock. Other repositories keep the standard
Ansible manager. The opt-in uses GitHub releases from `ansible-collections`,
with the same version pins, grouping, age and merge rules. The repository
for `community.library_inventory_filtering_v1` omits the `_v1` suffix.

The pinned Renovate manager adapter checks each proposed source archive against
its GitHub tag's complete file tree and collection identity in memory. It returns
the updated SHA-256 lock as a Renovate artifact in the version bump commit.
Unchanged entries retain their hashes. A different checksum for an already
proposed release blocks regeneration and requires investigation. Consumer CI
must independently verify archives against the lock before installation.
The runner never executes a consumer script to generate checksums.

## Image discovery

Image discovery reserves top-level `*_image` variables for image references.
Invalid resolved values fail the scan with the source file, line and variable.
Use a different suffix for booleans. Optional images may resolve to an empty string.

## Consumer contract

Use Linux runners with Python 3.12 or newer and `gh` available (the hosted Ubuntu
runner supplies both). The scan action installs Trivy. The publication action
expects the consumer checkout and `.github/maintenance.json` to exist; watchdog
and security-scan check out the default branch themselves. Readiness requires no
checkout. All scripts resolve from the downloaded, pinned action directory.

Each repository declares the readiness triggers in its own workflow. Use
`workflow_run` to run readiness after PR CI or Renovate completes, and keep
Renovate status events and manual dispatch:

```yaml
on:
  status:
  workflow_run:
    workflows: [PR CI, Renovate]
    types: [completed]
  workflow_dispatch:
```

Give pull requests their own CI workflow and listen to that workflow by name.
Use shared job steps for PR and main CI so branch protection sees the same
checks, and keep publication workflows listening to main CI. In the
[readiness workflow](.github/workflows/renovate-readiness.yml), the job condition
selects PR CI completions, Renovate completions, `renovate/` statuses and manual
runs. The job's concurrency group serializes status updates. In consumer repos,
use the pinned `actions/readiness` step directly. It reads GitHub metadata and
publishes the status on each PR's head commit. Keep PR code and artifacts out of
the job because it has `statuses: write` permission.

The reusable Renovate workflow requires these named values, forwarded explicitly
so calls also work across owners:

- Input `app-client-id`: caller variable `RENOVATE_APP_CLIENT_ID`.
- Secret `RENOVATE_APP_PRIVATE_KEY`: the installed Renovate GitHub App's key.
- Secret `RENOVATE_GITHUB_LOOKUP_TOKEN`: the separate token for public GitHub tag,
  release and changelog lookups.

The App needs contents, pull requests, workflows, issues and commit statuses
write access, plus checks and vulnerability alerts read access. Credentials
remain in each consumer or its organization's Actions secret store; they are
never stored here or forwarded to other consumers. Installation tokens remain
scoped to the invoking repository.

For public repositories, `native-automerge: true` requires an enabled main-branch
ruleset with project CI/build checks and `Dependency update safety` from GitHub
Actions (integration ID 15368). Require either strict up-to-date checks or a
merge queue. With a merge queue, report the required checks on `merge_group`
events too. Enable GitHub's **Allow auto-merge** setting. The runner verifies
the required dependency safety check and the branch's merge protection.
Private repositories currently use daily bot-managed merges and pass
`native-automerge: false` because their plan lacks those rulesets.

The `renovate-config` input is trusted operator configuration, not PR input.
Consumers use it for local needs such as convex-googly-auth's exact
changeset-generation command allowlist.

The runner sets `RENOVATE_DOCKER_MAX_PAGES=10` centrally. Docker Hub rejects
anonymous tag listings beyond 1,000 entries; requesting another page makes
Renovate fall back to registry data without release timestamps, which blocks
release-age checks indefinitely. The cap retains the 1,000 most recently updated
Docker Hub tags per image. Reassess it if a consumer starts tracking tags outside
that window. Keep this shared default in the runner, not in each consumer's
`renovate-config` or the repository presets: `dockerMaxPages` is a self-hosted
Renovate option. Release-age and CI requirements still apply.

The retention runner requires default-branch invocation and `actions: write` for
its observation artifact. It checks out the reusable workflow's own commit via
GitHub.com's `job.workflow_repository` and `job.workflow_sha`, and fails if those
identities are missing. Artifact history is caller-local and is never restored
from PRs. The first live run begins observation; allow a full three days before
expecting third-party Docker updates. Publishing this implementation does not
activate it in callers until their pinned shared workflow references advance.
See [candidate retention and resolver policy](docs/maintenance.md).

For security scans, retain permissions for contents, actions, issues, packages,
pull requests, checks and statuses from the existing wrapper. Set `upload-sarif`
to `true` only when code scanning is available and grant `security-events: write`.
The `rebuild-workflow` input is the local allowlisted build workflow; leave it
empty where no image rebuild is supported. State is saved before dispatch.

## Developing and releasing

```sh
python3 -m venv .venv
.venv/bin/pip install --require-hashes -r requirements-dev.txt
npm ci --ignore-scripts
.venv/bin/ruff check .
.venv/bin/ruff format --check .
.venv/bin/mypy src
.venv/bin/python -m unittest discover -s tests -v
npm test
actionlint
```

CI runs these checks. Production controllers are typed and linted with the same
strict checks that caught the previous consumer CI failure. Policy tests use the
actual pinned Renovate engine, including recursive preset resolution and package
rule evaluation. The engine container in `config/renovate-image.json` and test dependency update
in one PR. Docker retention tests exercise the actual engine's lookup pipeline,
including moved tags, strict age filtering, major versions and missing content.
Compile development locks from `requirements-dev.in` with `.venv/bin/uv pip compile --universal --generate-hashes --python-version=3.15 --output-file=requirements-dev.txt requirements-dev.in`; `uv.toml` enforces the
three-day resolver cutoff. Do not edit generated requirements by hand.

After successful push CI on the current default-branch revision, **Release
shared automation** automatically publishes the next patch version when shared
actions, controller code, the Renovate runner, runtime `config/`, or root policy presets changed
since the last published release. Documentation, tests, release tooling and this
repository's own dependency bookkeeping do not trigger releases. This prevents
its own Renovate preset updates from creating a release loop.

PR CI never publishes. Stale revisions and failed or unfinished CI cannot
publish. The release controller refuses to move existing tags, repeat successful runs do nothing, and a retry after
tag creation resumes publishing that same tag. Manual dispatch remains available
for explicit minor/major versions or recovery; an empty version uses the automatic
patch policy. Breaking action inputs or policy contracts require an explicit
major version. Preserve workflow/check names and SARIF categories when compatible.

Renovate tracks GitHub Action references and the custom manager in `default.json`
tracks preset tags. The `Repository automation` group keeps these updates
together. Consumers must include the `automation-updates` rule preset after
general/local rules and before the age-note presets. It exempts only
`yuzuyuzuyu/repo-automation` from release-age delays, including major versions;
CI and the manual review rule for moved action tags still apply. Other packages
retain their existing age requirements. Consumers discover releases on their
next Renovate run; release publication does not dispatch consumer workflows.

Never use a floating `main` or movable `v1` reference for privileged actions.
Roll back by restoring the previous action SHA and preset version together; old
releases remain available. A consumer pinned to an older release needs a one-time
reference update before it can use a new shared rule preset.

Consumers pinned to `v1.0.0` may temporarily pass `dockerMaxPages: 10` themselves.
Remove this duplicate setting with or after updating to a release containing the
central cap, preserving other `renovate-config` entries such as command allowlists.
Renovate updates references automatically; it does not remove temporary overrides.

## Bootstrapping this repository

This repository must remain public for cross-owner consumers to download its
code without additional credentials. Allow GitHub Actions and the third-party
actions referenced here. Existing consumers do not need a new secret just to use
these shared actions or presets.

Its own hourly Renovate job stays disabled until `RENOVATE_APP_CLIENT_ID` is set.
Install the Renovate App on this repository, then populate the two secrets and
set the client ID last. Secret values cannot be read back from other repositories
through the GitHub API. These commands prompt for values without placing them in
shell history:

```sh
gh secret set RENOVATE_APP_PRIVATE_KEY --repo yuzuyuzuyu/repo-automation
gh secret set RENOVATE_GITHUB_LOOKUP_TOKEN --repo yuzuyuzuyu/repo-automation
gh variable set RENOVATE_APP_CLIENT_ID --repo yuzuyuzuyu/repo-automation
```

For the multiline private key, file input is also supported:
`gh secret set RENOVATE_APP_PRIVATE_KEY --repo yuzuyuzuyu/repo-automation < app-key.pem`.
Keep the key file outside the checkout. Before enabling this repo's Renovate,
require `test` and `Dependency update safety` on main, require up-to-date branches,
and enable auto-merge. A manual Renovate dry run verifies the installation.

After adding or rotating credentials, run **Check Renovate credentials** (or
`gh workflow run check-credentials.yml --repo yuzuyuzuyu/repo-automation`). It
checks the lookup token and App credentials independently, including the public
Aqua Security and shared-repository tag lookups, plus the installation permissions
Renovate needs. No
secret values are printed. An `Invalid keyData` error means the App key cannot be
parsed; upload the complete PEM using file input to avoid truncated multiline
pastes. After that check passes, run Renovate with `dry-run` enabled to verify the
full configuration before its next scheduled run.

The lookup token must also satisfy the organization policy for the public shared
repository. GitHub defaults to a maximum lifetime of 366 days for fine-grained
PATs. To permit a non-expiring lookup token, the organization owner must remove
that maximum-lifetime requirement in Personal access tokens settings. An upstream
lookup succeeding does not prove organization access works; rerun the credential
check after changing either the token or its policy. Changing only the policy
does not require replacing the stored secret. If regenerating changes the token
value, replace `RENOVATE_GITHUB_LOOKUP_TOKEN` in every consumer using it.

## Private Actions budget

Private repositories can opt into [the private Actions budget](docs/private-actions.md)
for batched dependency updates, scoped CI, and generated maintenance schedules.
Existing public and private presets retain their behavior.
