# FixLab commands

## Security evidence readiness

`fixlab security-evidence [repository]` reports optional
`analysis.securityEvidence` configuration offline. Add `--check-access` for
explicit read-only ADO project checks, or `--work-item <ADO-URL>` for bounded
discovery in the configured project allowlist. These flags are mutually
exclusive. `fixlab onboard --check-security-access --yes` also requests the
project checks after setup review; onboarding without approval never connects.
No scanner helper, binary attachment or dashboard is executed/downloaded.
Credential-bearing text fields, comments and attachment names are omitted.
A rejected token (HTTP 401) invalidates the shared token cache and stops further
reads in that operation; no failed request is replayed. A later independent
operation reacquires authentication without granting missing permissions.
Missing optional security evidence is separate from application readiness.
See [security evidence onboarding](repository-onboarding.md#optional-security-finding-evidence)
for settings, limits, scanner-helper discovery and exit statuses.

## Dashboard ownership recovery

`fixlab recover-sessions [repository]` previews obsolete dashboard registrations.
After verifying that the listed old dashboards and all their child resources
stopped, use the returned `--review-token <value> --confirm-quiescent --yes` to
archive that exact reviewed snapshot. Live/ambiguous owners and remaining
execution/testing reservations block confirmation. Jobs and validation results
are not changed or resumed. New provably quiescent, exited owners are recovered
automatically during scoped discovery; legacy records require review.
See [ownership recovery](repository-onboarding.md#obsolete-dashboard-registrations).

## Delivery defaults

New editing jobs use efficient delivery automatically: focused regression
checks and reviewed diff, then an authorized draft PR. Broader local unit tests
and optional builds are not automatically requested. Repository Settings saves
`workflow.mode` (`efficient` or `strict`), `workflow.publication` (`draft` by
default in efficient mode, `ready` by default in strict mode),
`workflow.unitTestsAfterPr` (default `false`), `workflow.optionalBuilds`
(default `false`) and `workflow.askBeforeLiveTests` (default `false`) once. Marking a draft ready requires a separate reviewed
decision. No per-stage workflow selection is needed.
After the default draft is published and verified, FixLab shares its URL, requests
PR review and continues needed focused live tests on the developer's machine
without another live-test handoff question. Existing authentication, runtime
permissions, ownership and environment/data-safety restrictions remain required.
Repository Settings can opt into `workflow.askBeforeLiveTests: true`; that mode
waits for acceptance after draft publication. Retry runs the focused live check;
Skip keeps the draft and records missing live evidence, never a pass.
DEV supports either approved read-only queries or configured read/write access
through `browserAutomation.dataSafety.devWrite.allowAll: true` and exact reviewed
origins. Enable that scope once in Repository Settings to use the existing guarded
API/browser helpers without per-job write prompts; automatic live testing itself
does not enable writes or change a read-only profile. Existing strict/ready, validation-only,
manual/all-UI, unit-test-only and explicit validation choices retain their contracts.
After an approved browser validation actually executes assertions for the source
Azure DevOps work item, the agent uses authorized Azure DevOps tools to attach an
available reviewed, non-sensitive screenshot and record the actual result and PR
link. If capture is unavailable, it records the result and reason without an image.
Blocked/skipped validation, API-only and unit-only runs do not upload screenshots.
Attachment access and publication are verified; unavailable capture or upload is
reported, never fabricated, and does not block the draft PR or waive required gates.
Human updates explain the issue's impact, the change, actual checks and next action
in everyday language, with a verified PR link or a commit link when available.
Review recipients come from assigned PR reviewers; Teams delivery still requires
an approved configured connection and verified identities.
Required local `validation.gates` remain publication-blocking in efficient
mode. For editing jobs with saved `publication: "draft"` (efficient or strict),
unavailable live integration does not block authorized frontend/backend code work
or the reviewed draft after required local checks pass. Record unavailable
startup, API authentication and browser checks as deferred, never passed; keep
actual gate outcomes and disclose unverified integration in the draft.
Ready/merge, explicit manual/all-UI and production-backed approval gates remain
unchanged. Optional gates remain runnable and keep their actual status; neither
publication nor `advisory` implies validation passed. Existing saved jobs retain
strict behavior unless explicitly migrated while stopped.

The browser reproduction/result-check mode (`playwright-only`) is the light
path for explicit reproduction-only and deployed browser-result requests. It
first reuses an approved existing application/validation session when supported,
skips irrelevant local-stack setup, and does not run broad unit/build gates or
create a PR. Missing browser runner/authentication prerequisites still block.
Local-fix and PR claims still require the matching checkout and application.

For a configured hosted browser target, start an explicitly read-only dashboard
job with `mode: "playwright-only"`, `browserTarget: "hosted-dev"` and
`targetEnvironment: "dev"`. Target IDs and HTTPS origins come from
`browserAutomation.targets`, not arbitrary request URLs. A browser-only request
containing one approved origin can select that configured target, including a
deep link; conflicting or unapproved URLs are rejected instead of falling back
to localhost. Use an explicit target when the request also contains ticket or
documentation URLs. `"local"` explicitly selects the existing local target.
Hosted jobs cannot start local applications, grant writes, intercept mutations,
skip live assertions or claim that unpublished code has been tested.

## Execution audit in the dashboard and Copilot Chat

Select a job and click **View audit trail** to inspect recorded native Copilot SDK
tool events. Starts record requested file paths; completion records success or
failure and SDK-reported committed file edits, including partial failures.
Only a small allowlist of argument-free package-script/test/build commands is displayed.
Other command arguments, search text, raw output, diffs, private paths and browser
state are deliberately omitted. Retention is bounded and reports dropped events.
Older jobs and non-SDK execution have no retroactive trace; this is not a complete
system or tamper-proof security audit.

In VS Code Copilot Chat, ask **"Show this FixLab job's audit trail in chat."**
`fixlab_dashboard_audit` renders a read-only MCP App with a **View audit trail**
button on hosts supporting MCP Apps. Expanding the trail starts serial live
reads every five seconds; hiding it, closing the view or hiding its document
stops polling. A failed read pauses automatic updates; explicit refresh retries
only the same job. Refresh reads the same
job through the MCP connection, without an AI request, job execution or new
permissions. Existing control tools are model-only, not callable by the app.
Clients without MCP Apps receive a dashboard link instead. Reload/restart the
FixLab MCP connection after updating the installed build to discover the tool.
The ordinary Copilot chat log does not automatically include FixLab's child SDK
tool events.

The dashboard fallback URL pins both job and instance. A dashboard restart
requires a fresh link, but validated audit metadata survives in job snapshots.
Opening either view does not start, resume, modify or authorize work.

## Interactive repository shell

Issue-specific trace lookups and transient browser reproductions use
[`fixlab issue-plan`](issue-plans.md). Plans are compiled for preview by default;
live execution and approved DEV writes require explicit flags.

```text
fixlab <repository> [--runtime <agency|copilot>]
```

Opens an interactive FixLab agent in the selected repository, retaining context
for onboarding, diagnosis, scoped changes, validation, and authorized PR work.
Interactive startup reuses the packaged agent's shared guidance while retaining
the selected environment and workflow settings, keeping the initial command
within Windows shell limits without taking over terminal input.

Use `fixlab run <repository> -- <request>` when the complete request is already
known and should execute without first entering the interactive conversation.

## Repository onboarding

```text
fixlab onboard [repository] [--yes] [--authenticate] [--start-dashboard] [--runtime <agency|copilot>]
```

The first run reuses `.github/fixlab/repository-profile.example.json` when the
repository supplies it, copying it unchanged to the local
`repository-profile.json`. Existing local profiles are never overwritten;
invalid repository examples fail rather than falling back to generic settings.
Repositories without an example receive the generic profile and stop before
using placeholder paths. With a repository-owned example or an existing
configured profile, a plan-only run prints the
repository-owned restore and Playwright commands. `--yes` approves those
commands, `--authenticate` runs the repository-owned interactive browser login,
and `--start-dashboard` starts the dashboard only after Doctor passes.

Direct `fixlab dashboard <repository>` also activates a repository-owned example
when the local profile is absent. Opening the dashboard does not restore
dependencies, start applications or jobs, sign in, or grant data/tool access.
It creates only the local profile, not additional repository agent/prompt files.

For first-time dependency setup, run
`fixlab dashboard <repository> --prepare` to review the restore and Playwright
plan. Add `--yes --open` to run it and then open the dashboard. Preparation holds
the repository's execution lease and stops on any failed command or verification;
it never starts applications, authentication, or a job. An optional
`validation.commands.browserRestore` runs in the configured browser directory,
allowing repositories to restore their locked browser dependencies before the
existing Playwright readiness check.
Setup validates configuration without requiring an existing sign-in, so a
fresh clone can be prepared first. The dashboard reports pending authentication
separately; live-profile validation and execution still require authentication.

`fixlab init` installs these prompt files under `.github/prompts` without
overwriting repository-owned versions.

| Command | Purpose | Completion gate |
|---|---|---|
| `/fixlab.bugfix` | Run the full VS Code reproduce, repair, and verification loop for one bug | The root cause is fixed and every affected gate has explicit evidence |
| `/fixlab.intake` | Capture the defect, expected behavior, scope, and safe data | The request is measurable and missing inputs are explicit |
| `/fixlab.diagnose` | Trace the affected code and establish the root cause | The cause is supported by repository evidence |
| `/fixlab.reproduce` | Create or run the smallest failing check | The original symptom is reproduced or a blocker is recorded |
| `/fixlab.fix` | Implement the smallest complete correction | Only required production and test files are changed |
| `/fixlab.validate` | Run focused tests, lint, type-check, and builds | Every required check passes or is explicitly skipped with risk |
| `/fixlab.live-test` | Start owned applications and run the browser journey | The running application proves the expected behavior |
| `/fixlab.pr` | Prepare the evidence-backed pull-request outcome | The PR contains the exact change, evidence, and remaining risks |
| `/fixlab.summary` | Optionally summarize an existing job in the conversation | Actual outcomes, regression gaps, findings, workarounds and must-know items are explicit; no execution or file changes |

The commands read `.github/fixlab/repository-profile.json` and repository
instructions before acting. They never replace repository-owned commands,
environment controls, or approval requirements.

For an optional engineering handoff, run `/fixlab.summary` in the VS Code
conversation containing the job evidence. It is never added to the automatic
bug-fix lifecycle. The prompt returns Markdown without rerunning checks,
changing job status, creating files or publishing changes. Active-job summaries
are interim; unavailable results are marked "Not verified". It distinguishes
runner-confirmed results from agent claims, local from deployed validation, and
known findings from suspected side effects. A folder or ZIP is a separate request.

Existing repositories can rerun `fixlab init` after updating FixLab to add the
missing prompt without replacing their profile, agents or customized prompts.
Other conversation hosts can paste the packaged
[`fixlab.summary.prompt.md`](../prompts/fixlab.summary.prompt.md) into the
same evidence-bearing conversation; this is a prompt file, not a new CLI
subcommand or a dashboard export button.

In the dashboard, select a current or saved job and click **View summary** in
the header. This separate read-only view assembles recorded investigation,
changes, gate results, scenario claims, findings and remaining gaps without an
AI call or job mutation. It refreshes that same job's evidence while open.
Detailed engineering records show the original bug, expected/actual behavior,
root cause, actual code correction, changed files, commit, regression details
and risks. They survive retries and restart instead of being replaced by a
"retained fix" stage message. Older jobs without a record explicitly identify
the missing explanation; reviewed notes can be imported by a confirmed local
client bound to that stopped job. Neither agent explanations nor reviewed notes
are new runner proof. Missing facts stay unverified; the view does not infer
them from a passed status or parse raw logs. For an AI-written
handoff with richer context, use the optional prompt in its original conversation.

## Executor-backed dashboard checks

`fixlab gate --port <port> --job <id> --gate <id> --repository <worktree>`
runs a required `validation.gates` entry through the dashboard-owned compact
executor. The dashboard supplies this command with the correct job and port.
It returns a nonzero exit code for failed, cancelled, timed-out, or stale
validation. It does not accept arbitrary commands or an arbitrary repository.
The repository must be the checkout selected when starting that dashboard.
The dashboard automatically provisions and assigns owned checkouts for
explicitly isolated editing jobs or detached checkouts outside shared mode.
Continue the same job through its assigned dashboard; an arbitrary sibling
cannot substitute evidence for that checkout.

Isolated code jobs run concurrently. Local-stack/live gates and managed
application/authentication startup wait automatically for the repository's
shared local-testing reservation. Before direct native startup or live checks,
use the job-supplied command with `--resource local-testing` instead of `--gate`.
This acquisition is not validation evidence. Stop cancels a queued wait or an
owned setup; a kept-open preview retains testing ownership until stopped.

Configure each gate in the repository profile:

```json
{
  "validation": {
    "gates": [
      {
        "id": "frontend-typecheck",
        "command": "npm",
        "args": ["run", "type-check"],
        "workingDirectory": "frontend",
        "timeoutSeconds": 300
      }
    ]
  }
}
```

Use focused, repository-owned commands and finite timeouts. By default every configured
gate is required; agent markers and ordinary `fixlab exec` runs cannot replace
its evidence. A profile may explicitly set `reuse: true` on eligible
deterministic local gates; reuse is off by default and must never be enabled
for live/browser checks or mutations. Source edits require revalidation.
Legacy profiles without gates
remain runnable but cannot establish executor-backed PR readiness. These
checks do not intercept all agent tools or enforce external PR permissions.

`stage: "live-test"` classifies a gate as integration-dependent by default.
Set the optional boolean `requiresLiveIntegration: true` for other commands
that genuinely require live services, such as backend health/Key Vault checks.
Use `requiresLiveIntegration: false` to retain a live-stage offline check as
draft-blocking. Local builds, type-checks and unit tests remain local gates;
do not relabel them to bypass failures. This classification affects only
eligible draft publication: all applicable gates keep their outcomes and
remain required for full validation. Missing or stale local evidence blocks
the draft, and profile/source changes require fresh verification.

### Synthetic checks before DEV business writes

In **Repository settings**, enable staged live validation and choose two
existing npm scripts from the configured browser package. Review the profile
change before applying it. Enabling these phases does not create test journeys,
grant DEV writes, authenticate, or start a job. Both scripts must assert the requested behavior,
not merely start an application, sign in, or capture a screenshot.

The equivalent optional browser profile configuration is:

```json
{
  "browserAutomation": {
    "workingDirectory": "frontend",
    "validationPhases": {
      "syntheticScript": "test:synthetic",
      "businessWriteScript": "test:business",
      "timeoutSeconds": 600
    }
  }
}
```

Define those npm scripts in the browser package first. Each may select a focused
Playwright journey. This configuration adds two required, non-reusable
dashboard-owned gates, including in Playwright-only mode:

1. `live-synthetic` runs the synthetic script with
   `FIXLAB_LIVE_TEST_PHASE=synthetic` and DEV mutation/selection modes set to
   `intercepted`. Its reviewed fixture must intercept mutations; the guarded
   real-write browser helper rejects this mode. This is not a network sandbox.
2. `live-business-write` runs the business script only after a successful
   synthetic command for the same source, profile and authentication-helper
   revision. It requires an explicitly selected DEV environment, normal
   authentication and separately reviewed persistent
   `browserAutomation.dataSafety.devWrite.allowAll=true` access. Read-only or
   intercepted job selections still prohibit this phase.

Live staged jobs must submit DEV explicitly, even for DEV-only profiles.
The ordinary single-environment fallback cannot authorize these phases.
Explicitly deferred draft code-work jobs retain their existing contract.

Both use the existing `fixlab gate` command supplied by the owning dashboard.
The business journey must write approved test records, capture their safe
references, independently read back the expected business state, and retain
actual assertions, request correlations, screenshots and permitted cleanup
outcomes. Runner success proves only its implemented assertions; a synthetic
pass or HTTP 200 never proves a real write persisted.

Failed, cancelled, changed or recovered synthetic evidence cannot unlock writes.
After a business command has been attempted, FixLab refuses to replay it in the
same job, including after recovery. Its attempt is saved before launch; missing
execution history or a persistence error blocks dispatch. Reconcile record state
and any uncertain submission before starting a new reviewed job. Never automatically retry a
non-idempotent submission. These phases do not enable SIT/PPE or production
writes, waive managed permissions, or replace human sign-in.

The new-job composer shows the configured commands and DEV access status before
execution. Its separate **Auto-approve eligible native tools**
choice uses the existing explicitly confirmed per-executor permission policy;
it does not grant business writes, managed approvals or authentication. Existing
jobs and their permissions are not changed. Direct `run`/`validate` cannot
replace these dashboard-owned phases; use `fixlab dashboard` or `fixlab chat`.

### API-only validation

To avoid running unrelated frontend checks for internal API changes, add an
opt-in policy alongside the existing `validation.gates`:

```json
{
  "apiOnly": {
    "baseRef": "origin/main",
    "paths": ["backend/src", "backend/tests"],
    "fullValidationPaths": ["backend/src/Contracts", "backend/src/Controllers"],
    "gateIds": ["backend-build", "backend-tests"]
  }
}
```

This object belongs at `validation.apiOnly`. Adapt every path, the target
reference, and gate ID to the repository. All listed gates must already exist.
Paths are literal repository-relative files or directory prefixes, not globs;
include every API contract or consumer-impacting surface in
`fullValidationPaths`. A path policy cannot prove semantic compatibility.
Request full validation whenever public behavior or frontend impact is uncertain.
Keep the policy absent until it has been reviewed; the template does not
automatically enable exclusions.

New jobs use `validationIntent: "affected"` by default only when this policy
exists. The dashboard's **Validation coverage** selector can explicitly choose
change-aware checks or **All configured checks**. API/MCP callers can select
`"affected"`, `"full"`, or `"scoped"` at job creation or on an authorized resume.
`"full"` always requires all configured gates; `"scoped"` still defers readiness.
Explicit all-UI or manual localhost requests also retain full coverage.

Change-aware validation compares committed changes, index changes, worktree
changes, deletions, both sides of renames, and new non-ignored files against a
pinned Git baseline. Shared checkout jobs use their assigned base commit;
other jobs pin the merge base with `baseRef`. Saved jobs retain that baseline.
Empty, unclassifiable, contract, shared, frontend, or unreadable change sets
require all configured gates. Older saved jobs without a verified baseline
cannot acquire API-only scope on resume.
This also applies when recovery starts a fresh runtime instead of reusing its
old session. Executed-gate history survives dashboard restarts: failed and
cancelled gates stay required, while saved passes become stale and must run
again. Missing legacy history retains full coverage; invalid history requires
a new reviewed job.

For a verified API-only change, `gate` reports excluded entries as
**NOT APPLICABLE**, without executing their commands or creating pass evidence.
The dashboard and conversation status show their reasons and label completion
**API-scope validation passed**, not full validation. Previously executed failures
are never rewritten as exclusions. Later edits can expand required coverage,
and final source verification still invalidates stale results.

Changing a policy requires a new reviewed job. Installing this feature does
not waive failures, change profiles, or upgrade a running dashboard in place.

## Reviewed component validation and permission preflight

### Component validation

For changes beyond the API-only case, a repository can instead configure
`validation.changeAware`. Do not combine it with `validation.apiOnly`.

```json
{
  "changeAware": {
    "baseRef": "origin/main",
    "fullValidationPaths": ["shared", "backend/Contracts", "package.json"],
    "scopes": [
      {
        "paths": ["backend/src", "backend/tests"],
        "gateIds": ["backend-build", "backend-tests"]
      },
      {
        "paths": ["web/src", "web/e2e"],
        "gateIds": ["web-types", "web-tests", "web-build", "web-browser"]
      }
    ]
  }
}
```

Every gate ID must already exist in `validation.gates`. A path can match more
than one scope: the union of all matching gate sets is required. Include shared
mandatory checks in each applicable gate set. Policies support 1-100 scopes,
each with 1-100 literal path prefixes, and require full-validation paths.
This policy uses the same pinned baseline, complete Git change discovery,
recovery safeguards, evidence invalidation and explicit full/scoped behavior
as API-only validation. Unknown paths, an empty change set or any matching
full-validation path require all gates. Previously executed gates remain
required, including failures. Exclusions mean **not applicable**, never passed.

The dashboard defaults a new policy-enabled job to affected validation.
Component-scope completion is labelled separately from full validation; it is
not permission to omit repository-mandated browser, build, or other checks.
Do not enable the policy in a consuming repository until its mapping has been
reviewed.

### Pre-launch permission handoff

The dashboard job form does not enable an optional pre-launch folder review.
Normal runtime permission requests still require review when they occur.
For a known external-folder prerequisite, an API/control client can explicitly
pass `permissionPreflight: true` to the existing job-start API/control.
That job pauses before any executor launch, workspace acquisition, or frontend
warmup. Review an exact required folder, then separately confirm its resolved
scope through the existing job/request-bound approval flow. Review is not
approval. The first launch is fresh, not a resume of a nonexistent session.
The normal folder restrictions, nonce/origin checks and job-local grant expiry
still apply; restarts do not inherit authorization.

Dashboard recovery remembers that preflight completed so an existing runtime
session resumes with the new user instruction rather than restarting its
initial request. Folder grants are still cleared. Restarting as a new job ID
resets preflight and requires fresh approval. If the first approved launch is
blocked by workspace admission, the job keeps its already approved folder and
exposes a separate workspace review. Explicit workspace approval preserves
the reviewed work and starts the first runtime session fresh.
To avoid resuming that job, use **Review workspace**, inspect the proposed
base and untracked-file list, then confirm **Stash files and start fresh**.
FixLab keeps the same folder, saves eligible files in a retained stash, refreshes
the configured base (for example, `origin/develop`), and creates a new job branch.
The old job and branch remain preserved. Restore the reported stash separately;
it is never automatically applied to the clean new branch.
This separately confirmed Git recovery can prepare the branch before a new
job's external-folder preflight. It grants no folder or tool access; the fresh
executor still waits for any required approval.
If the approved folder changes before that first launch, FixLab clears the
invalid grant and requires a replacement review and approval while preserving
the fresh initial prompt and non-resume launch.

This is opt-in and does not preapprove a tool, URL, authentication step, or
organization-policy restriction. It cannot eliminate all noninteractive
permission denials. Status reports grants already present so an unclassified
denial does not trigger repeated grants or speculative widening.

## Visual Studio Code bugfix agent

`fixlab init` also installs `.github/agents/fixlab-autofix.agent.md`. Open the
onboarded repository in Visual Studio Code, open Copilot Chat, select
`fixlab-autofix` from the agent picker, and provide one bug description. You
can also run `/fixlab.bugfix` to start the same focused workflow.

The agent provides a reusable bugfix workflow: it reads the target
repository's profile instead of hard-coding product components. It classifies the
smallest allowed component, reproduces the defect, traces React or .NET data
flow, makes a surgical fix, adds focused regression coverage, runs configured
validation, and reports evidence for developer review.

## MCP server

FixLab ships a repository-local stdio MCP server:

```shell
fixlab-mcp
```

The `.vscode/mcp.json` configuration starts it over standard input/output. It
exposes read-only tools to summarize FixLab profile readiness and discover
repository validation commands. These tools do not execute commands or make
network requests.

`fixlab_dashboard_status` and `fixlab_dashboard_reply` additionally connect an
existing conversation to a running loopback dashboard using an explicit
repository and port. Status returns a compact question and gate summary,
without raw logs. Reply requires the user's explicit answer and matching
instance/job IDs, and may queue a comment or resume that same job. It does not
start a replacement job or grant runtime permissions. The dashboard retains
execution, process ownership and validation authority. See
[Copilot dashboard chat setup](installation.md#chat-with-an-existing-dashboard-from-copilot).

### Copilot dashboard control

`fixlab_dashboard_control` accepts `repository`, loopback `port`, current
`instanceId`, current `jobId` (or `null` when none), `operation` and a
`parameters` object containing the normal dashboard API payload.
Mutations require `confirmed: true` representing actual user authorization.
Read status again after a conflict or timeout; do not blindly replay an
operation that may already have started.

| Operations | Parameters / behavior |
|---|---|
| `sessions`, `onboarding-status`, `frontend-status`, `authentication-status` | `{}`; reads existing configuration/session status |
| `metrics` | Optional `period`; reads aggregate metrics |
| `job-start` | `request`, `mode`, optional `targetEnvironment`, model and existing job options; creates/queues a job |
| `job-stop`, `job-dismiss` | `{}`; acts on the bound current job |
| `job-hold`, `job-resume`, `job-restart`, `queue-cancel` | `jobId` identifies the existing current/held/queued job; restart explicitly creates a new job, unlike recovery reply |
| `history-purge` | Existing dashboard purge payload and confirmation; never removes code or untracked source |
| `frontend-start`, `frontend-stop` | `{}`; uses profile settings and tracked process ownership |
| `authentication-start` | `{}`; opens configured human sign-in, never supplies credentials or completes MFA |
| `session-control` | `ownerId`, `jobId`, `action`, `resource`, and `confirmed` where required by normal session controls |
| `permission-review` | `jobId`, `requestId`, `directory`; reviews the exact existing folder request |
| `permission-approve` | Reviewed `jobId`, fresh `requestId`, exact `directory`, `confirmed: true`; never grants tools or URLs |
| `validation-run` | `jobId`, `gateId`, `repository`; runs only a configured required gate on the assigned checkout |
| `onboarding-configure` | Existing Azure DevOps organization/project settings; preserves onboarding validation |
| `work-items-load` | Existing Azure DevOps intake selection; preserves authenticated read-only loading |

Control uses an explicit route allow-list, not arbitrary URLs or shell
commands. The server checks instance/repository/job identity before dispatch
and again after reading a request body. Responses contain only bounded
operational metadata, not raw logs, credentials, screenshots or browser-state
files; full evidence remains in the dashboard. A start/stop acceptance is not
proof that a test passed. Ordinary operations have a ten-second deadline;
configured validation gates retain the bounded gate execution deadline.

For example, after status verifies the correct PR checkout, start browser-only
testing with `operation: "job-start"` and:

```json
{
  "request": "Test this PR using the configured Playwright settings; do not change code.",
  "mode": "playwright-only",
  "targetEnvironment": "dev"
}
```

Use only an environment allowed by that repository's profile. An already
running or blocked job can cause this request to queue; inspect the returned
job/queue state rather than assuming immediate execution.

## Change-only Copilot notifications

```text
fixlab notifications [repository] [--yes]
```

Plan the installation first, then use `--yes` to add a project-local Copilot
extension loader referencing this installation. Existing custom code is never
overwritten. Reload extensions and explicitly start one job-bound monitor
using `fixlab_watch_start`; installation alone starts nothing.

| Extension tool | Behavior |
| --- | --- |
| `fixlab_watch_start` | Requires repository, port, instance/job IDs and explicit `confirmed: true` consent to event-triggered model turns |
| `fixlab_watch_status` | Refreshes compact state for that same watched identity |
| `fixlab_watch_stop` | Stops notifications, not the dashboard job |

Unchanged status checks make no model calls. Only new blockers, completion or
watch termination enqueue Copilot turns, which still consume tokens. No event
approves an action or passes a validation gate. See
[installation and lifecycle limits](installation.md#change-only-copilot-notifications).

## Local dashboard command

```text
fixlab dashboard [repository] [--port <number>] [--open|--no-open] [--keep-awake-minutes <minutes>] [--stop]
```

The command starts the packaged local UI on `127.0.0.1:4317` by default without
opening the browser. Open the printed URL manually, request `open dashboard`
in chat, or explicitly supply `--open`. `--no-open` remains supported.
Onboarding and reconnecting do not automatically open browser tabs.
The dashboard does not run during installation or `fixlab init`.

### Per-run request interception

The new-job form's **Request interception for this run** selector supports
**Profile default**, **Intercept mutating requests**, and **Live read-only
(no added interception)**. The API equivalent is `testMutationMode` with an
empty value, `intercepted`, or `none`. Selecting a mode does not edit the profile
or affect other jobs. The selection is retained for that job's recovery/restart.

Intercepted validation can retain real permitted backend reads, including
semantically read-only POST searches. It is not validation of persisted backend
mutations. Live read-only requires a profile permitting non-production reads,
prohibits actual mutations and automatic draft persistence, and never disables
repository-required guards. If the journey cannot safely run without writes,
it remains blocked instead of sending them. An optional profile
`browserAutomation.testSynthesis.allowedMutationModes` array can further limit
per-run choices. Synthetic-only profiles cannot silently switch to live reads.

Neither choice authorizes Save, Submit, Approve or real writes. Those require a
separate reviewed repository workflow and explicit authorization. Conflicting
reported browser evidence fails validation; it cannot silently broaden the
selected mode. Interception is implemented by repository-owned browser automation,
not a blanket network proxy installed by the dashboard.

### Verified read-only POST searches

The default browser workflow treats a verified, approved POST query as a read,
independently of **Allow POST requests**. Use genuine returned records when the
profile permits backend reads, including when actual writes are intercepted.
Verification must cover the query implementation, request shape, exact
environment/origin/path, redirects, and the repository guard's existing allowlist.
A name such as "search" is not sufficient.

For writes, the separate **Allow POST writes for this job** checkbox is off by
default. Selecting it authorizes configured DEV/SIT/UAT endpoint/test-record
writes without repeat confirmation in a native Copilot dashboard job. Unchecked
or recovered jobs still confirm each action. Approval is job-, environment- and
revision-bound; it expires on stop, hold, completion or restart. No browser guard
is disabled and no production, API-only or explicit read-only restriction is
waived. See [POST configuration and approval](security.md#individually-confirmed-non-production-post).

With reviewed `dataSafety.post.<environment>.baseUrls`, the POST checkbox offers
**all selected-environment POST requests, including writes**, using those
API bases and the existing helper, separately for DEV, SIT, UAT or PPE.
It requires no endpoint/test-record list or repeated confirmation, but authorizes
POST only. Other methods require the separate broader write approval. Old
endpoint-scoped API clients do not inherit this wider scope.

Connected `job-start` supports these explicit POST confirmations together with
`toolApprovalMode: "allow-all"` and `allowAllConfirmed: true`. It uses the current
instance/repository/job identity rather than a browser Origin. Native permission
decisions and human authentication remain separate.

A missing allowlist entry is a policy blocker, not an unavailable backend.
Offer `fixlab setup-queries REPOSITORY --environment ENV --runtime copilot`
for a separate plan-first review of the full verified query scope. After the
user reviews the proposed files and offline tests, `--yes` authorizes the scoped
policy/adapter repair, not product changes, live API calls or business writes.
See [query setup](repository-onboarding.md) for setup boundaries.
Do not disable the guard, allow all POSTs,
use another client to bypass it, or silently substitute synthetic records.
Read-only jobs cannot edit configuration; approved changes need a fresh reviewed
context/job. Save, Submit, Approve and autosave retain their write controls.
Synthetic-only, API-only, unit-only and production restrictions are unchanged.

This is workflow guidance, not a global network permission: the repository-owned
guard still enforces the approved scope.

### Background runtime permissions

Direct `--runtime copilot` dashboard jobs display structured runtime requests
in **Copilot needs your response**. Review the command, paths, diff, URL or tool
arguments and any sandbox escalation, then choose **Allow once** or **Deny**.
For agent questions, choose an offered option or send a non-sensitive answer if
freeform input is enabled. Complete sign-in in the normal browser; never paste
passwords, tokens or MFA codes into FixLab.

When the selected current job is waiting for a freeform answer, **Message FixLab**
shows the question and **Send reply** answers that exact live request instead of
creating another job. **New conversation** explicitly starts a separate job.
Failed replies keep their text and report the error; changed questions clear
unsent replies with a notice rather than delivering them to a different request.

The request card distinguishes questions from tool permissions and shows whether
**Allow all** is active. This separately confirmed choice applies only to eligible
requests in the current executor. Ineligible requests still need an explicit
response, and questions always need the user's answer.

The same executor waits for your response, retains its repository lease, and
suspends its idle timer. No restart or generic Resume is needed. Multiple requests
are shown one at a time. When two or more approvable permission requests are
pending, expand **Review all pending permissions**, inspect every listed scope,
then choose **Allow all pending once** and confirm. This sends individual
one-time responses only for that reviewed snapshot. Questions, requests whose
approval is unavailable, and requests arriving afterward remain unanswered.
The dashboard rechecks the snapshot before sending; a stale request or delivery
failure stops the batch and reports confirmed partial progress without retrying.
Already delivered approvals cannot be rolled back. The batch itself creates no
grant for future requests or another job.
Stop/hold/shutdown cancels unanswered requests. Responses
are live-only and are not saved in dashboard history or copied to another job.
Unknown, sensitive or oversized permission details offer **Deny**, not approval.
Organization policy remains authoritative; an approval is not a passed test or
permission for unrelated production operations. The dashboard does not offer
permanent approvals; the separate Allow all choice expires with its executor.

Native filename-only discovery in canonical, non-sensitive checkout directories
and the exact `node <this-installed-fixlab.js> --help` command are built-in
read-only exceptions: they do not prompt or create a reusable grant. Discovery
does not read file contents; protected filenames may appear, but reading them
still requires their own permission check. Generic directory reads, content
search and other CLI commands are not included. Help must target the running
package's canonical CLI file, without extra arguments, shell composition,
redirects, reported external paths or URLs. Both exceptions retain managed human
approval, warning and sandbox-escalation checks.

Eligible native requests also offer **Allow repository-file reads for this job**
or **Allow this test command for this job**, each with a separate confirmation.
Dashboard intake enables **Allow routine source access and checks for this job**
by default. Submitting a fix-and-validate job grants non-sensitive source/test
editing and dashboard-owned validation gates for that job and checkout.
Validation-only modes receive read access, never source/test editing.
Uncheck the option before submission to retain individual approvals. Connected
MCP `job-start` uses the same default; `routineFileAccess: false` opts out.
Direct HTTP callers must still explicitly send `routineFileAccess: true`;
omitted or false values grant no routine access. This default does not enable Allow all tool commands,
override earlier denials, or change existing jobs.
Separately, a stopped native job's **Repository file trust** editor can review
source/test reads or source/test reads and edits for that exact job and canonical
checkout, including resumes and dashboard restart. This setting is not inherited
by another job, a fresh restart-as-new-job, a copied job or another checkout.
Change or revoke it while the executor is stopped; applying it never resumes.
Edit trust is available only in fix-and-validate mode. It allows new source/test
files under existing canonical directories, not directory creation, links,
hard-linked files, sensitive files, build/safety configuration, profile writes,
shell commands, external access or managed-policy exceptions.
The exact `.github/fixlab/repository-profile.json` is an eligible read after
bounded valid-profile and sensitive-content checks; other JSON is not added.
Configured authentication paths remain protected regardless of their names.
JavaScript/TypeScript test-source names such as `auth.spec.ts` and
`scenario.auth.test.ts` are eligible under reviewed file trust; the `auth`
test marker is not saved authentication state. Hidden files, authentication
directories and other sensitive filename markers remain excluded.
Manual permission review remains limited to 8,192 characters. Separately
reviewed source-edit trust can cover larger write requests when their complete
serialized review payload is at most 1 MiB and passes the full sensitive-content
scan. Display size never replaces the job/checkout, protected-path, source-file,
managed-approval or sandbox checks. Without reviewed edit trust, oversized writes
still cannot be approved through the dashboard.
Eligible oversized source edits offer **Review source-edit access**, including
after safe recovery denies the old request and no live approval remains.
The guided flow stops only the owned executor with confirmation, opens the
stopped job's file-trust review, then prepares a separately submitted fresh
authorization. Reviewing trust alone never resumes or replays an edit.
Only the relative filename, size and request identity are retained, not the
hidden diff. Fresh authorization remains instance/job/review-bound; full
scanning and all existing restrictions still apply. Do not truncate, split or
repackage the edit to evade the inline limit.

The active Copilot session's direct `checkpoints/*.md` regular files are
automatically readable without a repeated permission prompt. This bounded,
read-only exception excludes other sessions, links, directories, configuration,
writes, protected paths and managed/sandbox exceptions.

For a new native PPE job, **Allow all PPE API writes** defaults on only when
the repository's reviewed `dataSafety.ppeWrite` origins and authentication helper
pass configuration checks. Uncheck it to opt out. Connected MCP starts explicitly
targeting PPE use the same default; `allowPpeWrites: false`, explicit read-only or
intercepted modes, or a separately selected scoped POST option suppress it.
Invalid optional write setup is reported in readiness and does not default on.
Direct HTTP starts still require explicit write fields and confirmation.
DEV/SIT/UAT, production and existing jobs are unchanged. Each new job receives
its own revision-bound grant, which is not recovered after stop or restart.

Read trust also covers bounded, non-sensitive `stdout.log`/`stderr.log` under
this checkout's `.git/fixlab/command-evidence`, only with a canonical, regular
`job.json` receipt binding the gate to this exact job and repository. New
dashboard gate executions write that receipt. Other Git metadata, older
unowned logs, linked files and output containing detected secrets remain manual.
The review can also explicitly opt into dashboard-owned validation gates.
Only `node <this-installed-fixlab.js> gate` with this exact job, canonical
checkout and current dashboard port is matched, with four known options and
no extra arguments, shell composition or external URLs. The dashboard still
verifies gate membership, assigned checkout, profile freshness and job state.
Unknown or arbitrary shell commands remain separately reviewed.
Reads cover non-sensitive source, documentation and selected project files in
this checkout, never whole directories, hidden/sensitive files, browser state,
outside paths or symbolic links. Commands cover only the exact reviewed test
invocation in its canonical repository working directory, with the same reported
paths and package manifests. Shell composition, unknown commands, outside paths,
network permission requests, escalation and managed human approvals remain
manual. Missing command metadata means allow-once only. Tests can have side
effects: review their scripts; a command grant does not separately authorize
production/business writes. Grants are in-memory and expire whenever this
executor ends, including stop, hold, failure, restart or automatic continuation.
Ordinary **Allow once** and **Allow all pending once** never create these grants.

Agency and older text-only jobs cannot forward native prompts. When one reports
a non-interactive permission denial, FixLab stops the owned
executor and shows **Copilot permission required** in the browser. Do not use
ordinary Resume or PR approval to grant runtime access.

Inspect the raw logs first. If a specific external folder is needed, enter its
absolute path, select **Review folder access**, verify the resolved folder and
read/write scope, then select **Grant this folder and resume** and confirm.
This adds only that folder and its descendants to this job's runtime access.
It can also load trusted agent configuration from that folder. It does not
approve tools, URLs, credentials, production operations, or organization-policy
exceptions. The grant expires when the dashboard restarts and is never copied
to a new job.

If the denial's scope is unclear, leave the job paused. The runtime's text output
does not identify structured permission scopes, and a folder grant cannot fix
every permission denial. Another denial pauses the job again without repeated
automatic retries; a separate terminal is not needed for this folder review.
After owned termination is verified, **Dismiss blocked job and continue queue**
also remains available without granting permissions or enabling ordinary Resume.
If an already approved folder target changes, its grants are cleared and a new
permission review is required; a failed restart cannot restore the stale grants.

### Token controls

Native Copilot jobs in every mode use earlier context compaction, not just
Playwright-only jobs. Resumes measure retained context and compact above 24,000
conversation tokens, preserving decisions, safety restrictions, exact results
and remaining work instead of replaying discovery.

Under run options, **Input-token ceiling** defaults to `0` (unlimited). A positive
integer pauses once cumulative SDK-reported input, including cached input and
compaction, reaches it. A running model call can overshoot; it is not a hard
billing cap or dollar-cost estimate. Retries retain consumed usage. The
**Input-token budget** panel separates cached and uncached input; after verified
executor termination, explicitly update the ceiling above consumed input (or
choose `0`) and resume separately. A comment or retry cannot reset usage or bypass
an exhausted ceiling. Agency does not support positive SDK token ceilings.
Connected conversation status reports the exhausted budget and directs the user
to its separate browser review instead of suggesting an ineffective retry.

The UI starts one selected-runtime job at a time
and displays the intake, diagnosis, reproduce, fix, review, local-stack,
live-test, and pull-request stages with polled logs.

For opt-in local diagnostic ZIPs, start the Copilot dashboard with:

```text
fixlab dashboard C:\source\application --runtime copilot --diagnostics
```

Subsequent jobs capture redacted prompt/assistant excerpts, validated tool
metadata and allowlisted command lines. Use **Download diagnostics ZIP** on a
captured job to save its manifest, events and validation statuses locally.
Capture is off by default and cannot reconstruct older events. It excludes
raw tool bodies, source/code blocks, non-allowlisted command arguments, browser
state, private URLs and hidden reasoning; it does not enable native debug logs
or promise a complete transcript. Structured-data suffixes, including browser
state embedded in prose, are omitted rather than attempting to preserve their
individual fields. Unicode/hex-escaped excerpts are omitted rather than decoded.
Excerpts may be heavily reduced. Review ZIPs before sharing.

Private capture files live under the checkout-specific Git directory in
`fixlab/diagnostics`. Each job retains at most 1000 events and 256 KiB, with
dropped-event counts in its manifest. After 20 job captures, review/archive the
existing captures before starting another traced job. A restart without the
flag stops new capture but still permits export of retained captured jobs.
No job, authentication or upload is started by downloading a ZIP.

Use `--keep-awake-minutes` to prevent system sleep temporarily while the
dashboard is running:

```text
fixlab dashboard C:\source\application --keep-awake-minutes 180
```

For a standalone timer without starting the dashboard:

```text
fixlab keep-awake --minutes 180
```

The timer releases automatically when its duration ends or its FixLab process
stops. It does not change permanent power-plan settings or unlock the desktop;
interactive browser and authentication steps may still require an unlocked
screen.

Use `fixlab dashboard [repository] --stop` from another terminal to request a
graceful shutdown. FixLab stores an instance-specific local control token and
will stop only the dashboard that created that record; it does not terminate
unrelated Node.js processes. Control directories and records must be regular
local filesystem entries; FixLab rejects symbolic-link or junction
substitution instead of following it.

The user supplies only the bug or required enhancement. The agent loads
validation context from the repository profile and autonomously owns contract
generation, diagnosis or affected-surface inspection, the smallest required
change, effective-diff review, focused local validation, profile-defined
application startup and live testing, evidence, and the gated pull-request
outcome. It never hardcodes environment choices. Human interaction is reserved
for authentication, unsafe-data approval, deployment or pull-request approval,
and genuine blockers.

Attach an interactive terminal to the active dashboard job with:

```text
fixlab chat [repository] [--port <number>] [--runtime <agency|copilot>]
```

Free text is sent to the same runtime session. `/status`, `/logs`,
`/evidence`, and `/pr` inspect the current job; `/retry`, `/continue`, and
`/skip` resume it with explicit guidance; `/stop` terminates only the
FixLab-owned executor and leaves the job resumable; `/exit` closes the shell
without stopping the job. Streamed activity redraws the `fixlab>` input line
instead of overwriting partially typed text. While the input line contains
text, background activity is buffered and displayed only after the line is
submitted, preventing typed fragments from becoming duplicate comments.

If no dashboard is listening, chat uses the current directory when it contains
a ready FixLab profile. Otherwise it asks for the local repository path and
opens the interactive onboarding agent. It initializes a missing profile,
requires onboarding to finish with a ready profile, starts the loopback
dashboard in the background, and connects automatically. The optional
repository argument supports non-interactive path selection.

When a dashboard is already listening, interactive chat displays its
repository before attaching. Press Enter to keep it or enter another local
repository path. FixLab starts the alternate repository on the next available
loopback port and connects to that dashboard instead.

Common operations do not require slash syntax. Natural phrases such as
`start dashboard`, `show status`, `show logs 50`, `show pull request`,
`show evidence`, and `switch repository to C:\source\application` execute
immediately. Other free text remains guidance for the active FixLab agent and
is queued after its current turn when the job is already running.

Create a separate bug job without opening the browser:

```text
new bug Product search returns duplicate rows
add a bug: Save remains disabled after validation succeeds
```

The new bug starts immediately when FixLab is idle or enters the dashboard
queue when another job is active. Use ordinary free text without the
`new bug` prefix when the instruction belongs to the current job.

Remove a waiting job without interrupting the active job:

```text
cancel waiting job 2
remove job 253ef92a-7bdf-47bd-b944-cdb0e6297580 from the queue
/cancel-job 2
```

The removed job remains visible as cancelled in dashboard history. FixLab
deletes its queued screenshot artifacts and renumbers the remaining jobs.

Manual entry is the default intake path. The dashboard can also load a full
Azure DevOps work-item URL or use a numeric ID with this optional profile
section:

```json
{
  "azureDevOps": {
    "organization": "your-organization",
    "project": "your-project"
  }
}
```

### Tagged-ticket watcher

```powershell
fixlab watch "C:\source\application" --runtime agency --environment dev
fixlab watch "C:\source\application" --runtime copilot --model gpt-5.3-codex --environment dev
```

This prints a plan only: checkout-derived ADO organization/project/repository,
reviewed area paths, tag, target branch, environment, runtime/model and installed helper
directory. Set the profile's `pullRequests.defaultTargetBranch` and
`ticketAutomation.areaPaths` first. The default trigger is the exact `FixLab`
tag, the interval is 300 seconds, and the outcome is `draft-pr-or-discussion`.
New profiles include those defaults but no authorized areas or auto-start.

After reviewing that scope, explicitly start the session:

```powershell
fixlab watch "C:\source\application" --runtime agency --environment dev --yes --allow-all-tools
```

Before each new investigation, the watcher fetches the configured target branch
into a ticket-owned Git ref and pins an isolated, owned checkout to that exact
commit. It never pulls into the watcher checkout or refreshes an active attempt.
Authentication resumes retain their original snapshot and runtime session.
A failed fetch blocks preparation without using cached/stale code; restarting
the reviewed command can retry that not-yet-executed attempt.

Each new snapshot first receives a read-only version review. The executor
identifies the affected component's deployed commit at the incident time from
already-approved deployment metadata or telemetry. If unavailable, it retains
`deployedCommit: null` privately and continues source-grounded diagnosis and
focused existing checks against the latest pinned target. Missing deployment
metadata alone does not block this verification. Feedback reports latest-code
findings and actual check results without repeating deployment-access warnings;
source review is not a passed test, and local checks do not prove production
deployment. `main` and today's deployment are not assumed to represent the
incident. An evidence-backed existing fix produces analysis and, when the
deployed commit is known and different, a deployment-gap report instead of a
duplicate PR. Only a completed `needs-fix` review continues into the same
session's authorized fix/draft-PR phase. Existing profile/setup approvals are
retained; private credentials and browser state are not copied.

The watcher preview includes the configured frontend, backend and browser restore
commands. Before each fresh owned snapshot enters read-only review, the host runs
only those commands through `fixlab prepare --application=<frontend|backend|browser>
--yes`. Each configured application has its own ten-minute restore-command budget
by default, with bounded owned-process termination grace. Set the reviewed
`validation.dependencyRestoreTimeoutMinutes` to an integer from 1 to 60 for a
different per-application allowance; invalid values block preparation.
Adding backend or browser setup does
not shorten the frontend allowance. Each application is
attempted independently, so a failed frontend restore cannot prevent backend setup.
Application/browser startup, sign-in and onboarding are not requested.
Restore directories must remain inside the owned snapshot, and its reviewed
profile revision must match the configuration approved when the watcher started.
Changed configuration requires review and a watcher restart.
Preparation also checks untracked and Git-ignored instructions, source and
configuration before and after each restore. Only `node_modules` below declared
restore directories and `obj` below backend restore directories are permitted
dependency outputs; tracked and reviewed setup files remain protected there.
Unexpected changes are preserved and block read-only review.
Preparation is not repeated on authentication resume
or entry to the fix phase. A failed restore is a blocked prerequisite, not a passed
test; independent existing checks with available prerequisites, source analysis
and approved evidence analysis can still continue.
Direct `fixlab prepare` without `--application` retains its existing fail-fast,
all-applications behavior.

Adding `FixLab` to an active Bug, User Story, Feature or Product Backlog Item
assigned to the signed-in Azure DevOps user, in a configured area or descendant,
makes it eligible at the next poll. The query uses `[System.AssignedTo] = @Me`:
it follows the ADO identity authenticating the watcher, not Windows or GitHub
login, and does not hard-code an alias. Unassigned and other users' items are
excluded. Assignment is freshly verified on ticket loads, including before
execution/feedback and during recovery or handoff. Reassignment stops further
watcher work on that ticket; it does not erase its journal or an interrupted
ownership reservation. Existing history is preserved for audit.
The first poll includes existing eligible tagged items. Only one investigation
runs per poll. A justified fix produces a work-item-linked **draft PR** plus
Discussion feedback; otherwise the existing ticket receives diagnosis,
evidence, limitations and next steps, not an empty PR or a new story.
Meaningful ticket edits or new human Discussion comments can trigger another
investigation. FixLab's own feedback does not retrigger it.

New Discussion feedback uses a readable **Analysis summary** table: what happened,
the confirmed cause or explicitly unconfirmed assessment, supporting evidence,
code changes, actual validation and the next action. Code evidence includes
relative file/line references where available. Trace evidence has a separate
**Trace snapshot (observed)** table showing the request/downstream/log chain and
its limits. Reported incident explanations are attributed; status codes alone
do not establish request counts, exceeded limits or an oversized URL.
New attempts also embed **Rendered trace results**, a PNG grid rendered locally
from the already-returned approved rows. It shows UTC timestamps/window,
telemetry table/type, success/status/severity, row count and truncation/omissions;
private IDs, exception names, URLs, endpoints, payloads and log messages are
excluded. It is observed evidence, not an Azure Portal screenshot, root-cause
proof or application validation. Rendering needs no browser, sign-in or network
access and never triggers another trace query. Only uploading to the reviewed
ADO project uses the existing ADO authentication. Render/upload failure produces
explicit **image unavailable** feedback with the text findings intact. An
uncertain upload is not automatically repeated; an unlinked attachment may need
provider-side review. Restart reuses confirmed uploads and preserves attempted
comment receipts; older pending feedback is not retrofitted with an image.
Tables do not require screenshots. Screenshot evidence must come from actual
approved validation; missing screenshots or inaccessible incident notes are never
invented. Detailed findings, completed/proposed work and evidence remain
expandable in **Watcher jobs**. Older pending attempts retain their saved feedback
format so an update does not change delivery fingerprints or duplicate comments.
Version-reviewed attempts also include a bounded **Code version comparison**
section with the pinned target, deployed revision or explicit unknown, and evidence.
The executor reports these separately; missing evidence remains unknown.
A proposed cause is not promoted to a confirmed cause, planned work is not completed
work, and skipped or unreported checks are not passed.

A rejected final report gets at most one correction, using retained evidence
only, when the executor can enforce tool-free reporting. Native SDK correction
disables all tools and rejects tool permissions; it does not inherit broad
approval. Agency and text-only Copilot CLI executors do not currently guarantee
that restriction, so they keep the rejected outcome blocked without launching
another command, editing files or repeating publication.

#### Approve a dedicated migration

Large features and unapproved migrations remain analysis-only. A repository owner
can explicitly approve implementation for a particular ticket and existing source
directories in the repository profile:

```json
{
  "ticketAutomation": {
    "migrations": [
      { "workItemId": 42, "allowedPaths": ["frontend"] }
    ]
  }
}
```

Merge this setting with the existing tag/area configuration; do not replace the
profile. At most 20 unique work-item approvals and 1–8 repository-relative
directories per approval are accepted. Root, hidden, traversal, missing and linked
paths are rejected. The printed watcher plan discloses every migration approval.
Ticket text cannot grant this permission.

Change configuration only between attempts, let the old watcher stop normally
when its reviewed profile changes, then review and restart the watcher. The
approved migration requires an isolated worktree, compatible dependency/lockfile
updates where necessary, complete in-scope diff review, unit tests, type-checking
and a production build before draft publication. Repository instructions and
existing read-only data, authentication and publication controls still apply.
This is not blanket permission for dependency/security work or other tickets.

Adding or changing a ticket's migration approval creates a new deduplication
fingerprint only for that ticket, retaining its earlier analysis. An unchanged
approval does not repeatedly queue work. Revocation alone does not queue work;
historical approval hashes may remain for deduplication but never authorize
execution. New ticket revisions without a current approval are analysis-only.

Open **Watcher jobs** in the existing dashboard to see attempt history,
timestamps, safe activity, recorded checks, actual resolution status and
work-item/verified PR links. This does not start a watcher or grant permissions.
Finished means feedback was recorded, not that tests passed. Check/scenario
messages are agent-reported, not independent runner proof. Old attempts may
have basic history only. Detailed history retains the latest 20 attempts,
20 activity and 10 check updates per attempt; completed/reconciled evidence
also expires after 15 days. Journal saves and watcher polling remove expired
details, version comparisons and retained result payloads, not the lightweight
duplicate-prevention records, feedback receipts or recovery audit. Active,
paused and pending-feedback evidence is preserved. Raw console output is not stored.
Worker status is the last reported state, not a process health check.
Work-item links show the ADO ID and a safely bounded title. New attempts retain
their title; older missing titles are read from ADO for at most 20 recent attempts
and cached in memory for five minutes without rewriting the journal. If ADO is
unavailable, IDs remain visible with an explicit title-lookup warning.

#### Continue a completed investigation locally

Select **Continue in FixLab** on a completed attempt with retained findings.
FixLab refreshes the scoped ticket and related PRs without changing the watcher.
Review the findings, dependencies, environment and target branch, confirm the
scope, then select **Prepare local job**. Review the normal job form and submit
it separately; preparing it never starts execution.

The normal queue, workspace review, executor lease, permission prompts and
publication gates still apply. Broad tool/write grants and deferred-validation
choices are not inherited. Changed ticket/profile/helper evidence requires a
fresh review. A recorded attempt can link to only one retained local job;
continue that job instead of creating duplicates. Existing active/failed jobs
are not repurposed. Interrupted or legacy attempts require their own recovery.
Cross-layer features can use **Scoped feature / cross-team work**: implement the
approved portion, keep missing external contracts as explicit blockers and
resume the same job. Work in another repository requires separate review.
Reconcile existing PRs before publishing; do not create an empty/duplicate PR.

#### Incident evidence helpers

Configure existing reviewed repository-owned JavaScript helpers in the profile:

```json
{
  "analysis": {
    "evidenceSources": [
      { "id": "incident-records", "kind": "cosmos", "environment": "dev", "helper": "tools/read-incident.mjs" },
      { "id": "incident-traces", "kind": "traces", "environment": "sit", "helper": "tools/read-traces.mjs" }
    ]
  }
}
```

These are illustrative paths, not bundled connectors. Supply real helpers and
their repository-owned usage, approved identities and data-plane read-only
enforcement first. At most ten unique sources are allowed; helpers must be
bounded regular, unlinked repository modules, not credential/state files.
The environment must be explicitly configured and non-production.

Watcher, direct CLI and dashboard launches discover only matching sources,
including their source revision, without executing them. Dashboard continuation
rediscovers current helpers; watcher helper changes invalidate its reviewed
session. Normal runtime permissions, authentication, unit-only/API-only policies
and data-safety controls remain authoritative. Metadata is not read-only proof
or a permission grant. Use bounded IDs/time windows/fields and retain sanitized
source/correlation findings, not raw records.

Host Copilot MCP connections are not automatically inherited. Existing MCP
tools must separately be available and authorized in the executing runtime.
No Cosmos credentials, connection strings or production scope are configured
by this feature. Direct production helpers are not supported by
`analysis.evidenceSources`; the existing separately approved local-API
production-read-only exception is unchanged.
Missing access or row-level evidence remains a blocker, not proof that SAP
rejected an item or a reason to invent a code fix.

For an explicitly approved production incident, the watcher has a separate
opt-in configuration:

```json
{
  "analysis": {
    "productionReadOnlyEvidence": [{
      "id": "incident-records",
      "kind": "cosmos",
      "environment": "production",
      "readOnly": true,
      "workItemId": 42,
      "correlationId": "CR-123",
      "helper": "tools/read-production-incident.mjs",
      "helperSha256": "<64 lowercase hexadecimal characters from reviewed source>"
    }]
  }
}
```

Supply a real reviewed helper, not the illustrative path/hash. Review its
identity, fixed query/field/container scope, read-only transport, redirect and
response limits, and sanitized failures. The helper must accept and validate
`--source`, `--ticket`, `--correlation` and `--revision`, rejecting unknown
arguments, other IDs and source changes before authentication or networking.
It must not accept arbitrary SQL/KQL, endpoints or mutation operations. At most
ten unique Cosmos/trace readers are supported. Each entry binds one exact
ticket and correlation; no wildcard production grant is supported.

Review the disclosed plan, then explicitly start the watcher with
`--allow-production-evidence --yes --allow-all-tools` in addition to its normal
repository, runtime and non-production `--environment`. Without the separate
flag no production reader is exposed. Matching readers are provided only to
their bound ticket; other tickets and direct CLI/dashboard jobs inherit nothing.
Try independently approved trace readers when a Cosmos container denies access,
retaining both actual outcomes. Normal runtime permissions and human sign-in
still apply; never change roles or identity automatically.

The helper hash is checked during discovery and session revalidation. Changed
source requires review and an updated approved hash, then a watcher restart.
Newly approved reader revisions cause one re-investigation of their bound
ticket, preserving completed attempts and comments. Removing/revoking approval
does not reuse historical permission or automatically launch another attempt.
This does not change DEV write policy, permit production application testing,
or grant production through ticket comments or a parent Copilot conversation.

#### Review an interrupted attempt

Open the attempt in **Watcher jobs**, select **Review interrupted attempt**, and
inspect its ticket, retained result/checks, matching local branches, linked PRs
and ownership status. Check the review confirmation before choosing **Accept
recorded result**, **Authorize safe retry**, or **Leave blocked**.
The same review is available without the dashboard:

```powershell
fixlab watch-review "C:\source\application" --ticket 42
fixlab watch-recover "C:\source\application" --ticket 42 --decision retry --review-token "<reviewToken from watch-review>" --yes
```

Decisions are `accept`, `retry` and `leave`. Use the token from your actual fresh
review, not the placeholder. Changes to the journal, profile, ticket, linked PRs
or matching branches require another review. The previous watcher lock and
canonical executor reservation must already be absent; retained/unknown ownership
blocks recovery. Reconnect to its owner to confirm termination. Never delete
locks, leases or edit the journal to work around that check.

Acceptance requires a retained successful result for the unchanged ticket;
drafts must still pass provider verification. Analysis/check records remain
agent-reported, so review their evidence yourself. A legacy missing result
cannot be accepted. An active linked PR prevents retry: inspect and reconcile
that PR first. Local branch discovery is limited to 20 names containing the
ticket ID, not proof that no other work exists.

Every confirmed decision is saved against the original attempt (up to 20
decisions per attempt); history and artifacts are preserved. Recovery does not
post Discussion feedback, resolve work items, alter Git or start an executor.
After retry authorization, separately restart the watcher with its normal
reviewed `--yes --allow-all-tools` session. Leaving blocked retains the barrier.
Recovery does not grant tool permissions or bypass organization policy.

To opt into automatic investigation handoff, first review the plan with
`--resolve-on-completion`, then add the normal session confirmations:

```powershell
fixlab watch "C:\source\application" --runtime agency --environment dev --resolve-on-completion
fixlab watch "C:\source\application" --runtime agency --environment dev --resolve-on-completion --yes --allow-all-tools
```

The equivalent reviewed profile setting is `ticketAutomation.resolveOnCompletion: true`.
This sets `Resolved` only after a verified draft PR or an explicitly confirmed
cause with evidence and next steps, or an analysis-only story whose request and
acceptance criteria are fully answered by evidenced findings. For that story
path, the executor must return `completedStory: { finding, evidence, reason }`
with no ongoing or planned implementation. Bugs cannot use this story-only path;
the existing draft-PR and confirmed-cause rules remain available.
New watcher Discussion comments include `[Fixlab automation]`. It never resolves an access blocker,
inconclusive analysis, unverified PR or old completed attempt. Resolved means
investigation handed off for human review, not a merged/deployed or fully
live-tested fix. Unsupported workflows remain unchanged and receive an explicit
follow-up. Revision conflicts do not overwrite human edits; uncertain state
updates are checked before any further action. Existing sessions without this
opt-in retain their no-state-change behavior. Resolved items are no longer picked up.
Reopening an automatically resolved item at a newer work-item revision permits
one new attempt even if its problem text is unchanged; own feedback remains deduplicated.

Install and authenticate the selected Agency or Copilot runtime and a local Azure CLI identity
with the relevant ADO permissions. IcM enters through a tagged linked ADO
record, not a direct IcM connector. Watcher intake is text-only. It is not a
dashboard job, hosted service, webhook or boot-time task: the local command
must remain running. Ctrl+C stops it; `--once` permits at most one investigation.
On Windows the owned executor requires the runtime's actual `.exe`, not a shell
wrapper. Copilot model selection uses `--model`; Agency does not accept that flag.
The watcher uses owned CLI transport, not the dashboard's interactive native SDK.
More than 20 eligible candidates explicitly stops the scan; narrow the tag or
areas instead of silently omitting tickets.

Session approval covers tool commands/helper access and draft/comment outcomes,
plus the Resolved handoff only when explicitly selected, for the displayed scope.
It does not grant application business writes,
production access, ready/merge/deployment permission or normal dashboard jobs'
future approvals. Configuration/helper changes stop for a new review. Private
Git state deduplicates completed revisions and uncertain comment acknowledgements.
An interrupted investigation or unverified owned-process stop requires review
of its branch/PR and retained journal/lock before retrying; do not blindly remove
that state. See [the security model](security.md).

Azure DevOps loading uses the local developer's authenticated Azure CLI
identity and never exposes or stores the bearer token. It loads safe work-item
text and metadata without downloading private attachments. Both intake paths
can add up to five validated PNG/JPEG/WebP screenshots (2 MiB each, 8 MiB
total). Generated files remain outside tracked source, are sent to the agent
only as local paths, and are excluded from the durable metadata cache.

Within one job/session, the prompt requires profile/instruction-first reading,
git status and effective-diff inspection, task-relevant symbol searches, and
focused risk-scaled validation. It avoids unchanged-file rereads, repeated
diagnosis, dependency reinstalls, and unjustified broad checks. Stage summaries
are concise and the dashboard raw-log view is bounded. Git repositories use a
metadata-only cache under `.git/fixlab`, keyed by repository identity, `HEAD`,
worktree inputs, profile hash, and discovered instruction hashes. It reuses
only profile shape, prior result, fixed stage/status summaries, and gate
statuses, with 20-entry, 64-KiB, and seven-day limits. It retains no
agent-authored messages or source contents and cannot pass a gate. Current
instructions are reread; recurring lessons require review before promotion.
Non-Git repositories skip durable reuse.
