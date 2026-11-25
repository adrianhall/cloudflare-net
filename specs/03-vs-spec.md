# Visual Studio 2026 Extension — Post-POC Capability Spec

| | |
| --- | --- |
| **Status** | Draft v0.2 — **Post-POC follow-up; not part of the POC** |
| **Date** | 2026-11-25 |
| **Owners** | TBD |
| **Related docs** | [00-project-brief.md](00-project-brief.md) · [01-requirements.md](01-requirements.md) · [02-specification.md](02-specification.md) |

## Table of contents

1. [Purpose and relationship to the POC](#1-purpose-and-relationship-to-the-poc)
2. [Prerequisites](#2-prerequisites)
3. [Stories](#3-stories)
4. [Design](#4-design)
5. [Spike S4 — Visual Studio 2026 extension](#5-spike-s4--visual-studio-2026-extension)
6. [Testing](#6-testing)
7. [Documentation additions](#7-documentation-additions)
8. [Risks and open questions](#8-risks-and-open-questions)
9. [Traceability](#9-traceability)
10. [Changes in v0.2](#10-changes-in-v02)

---

## 1. Purpose and relationship to the POC

The user's original requirement was a **Visual Studio** experience: *File → New Project → "Cloudflare Workers"*, then *Add → Worker Function / Durable Object / Workflow*. The POC is developed on **macOS with VS Code and the `dotnet new` CLI** (02 DEC-54, DEC-55): there is no Visual Studio 2026 and no Windows machine with agentic tooling available, so everything VS-specific — the VSIX deliverable (brief **D6**), the VS-only stories, spike **S4**, the VSIX test layer and the VS rows of the compatibility matrix — is **extracted into this document and deferred**. Nothing was deleted; IDs are unchanged. The copies in 00–02 are one-line pointers to the sections below.

**What this follow-up builds on (and does not change):**

- the POC's **`dotnet new` template pack** (`Cloudflare.Workers.Templates`: project template `cfworker`; item templates `cfworker-handler`, `cfdurableobject`, `cfworkflow`, `cfmigration`, `cfbinding`, `cfenv`, 02 §9.5). The VSIX wraps these templates; it does not fork them;
- the **generators, analyzers, runtime and `Cloudflare.Workers.Sdk` unchanged** (02 §7, §9.1–§9.4). The VSIX only adds IDE commands, dialogs and launch/publish profiles on top of the files the templates already create;
- the POC's `cf` flows (02 §10): *Publish to Cloudflare* simply invokes `cf deploy`.

The VSIX is therefore a thin convenience layer. If the follow-up never happens, the VS Code + CLI flow remains complete.

## 2. Prerequisites

| Requirement | Notes |
| ------------- | ------- |
| Windows machine | VS 2026 is Windows-only. |
| **Visual Studio 2026** (latest update) | VS 2022 is **not** supported (DEC-44, US-DX-10 Won't). |
| Visual Studio extension workload | VisualStudio.Extensibility SDK (and VSSDK if the in-proc fallback is needed). |
| Agentic tooling on that machine | Needed to run the build/test loop for the spike and the VSIX tests. |
| The POC deliverables | Local NuGet feed with `Cloudflare.Workers.*` and the templates `.nupkg`; Node.js LTS; `cf`. |
| Distribution | Side-loaded local `.vsix`: **no publisher, no Marketplace; signing optional** ([signing](https://learn.microsoft.com/en-us/visualstudio/extensibility/signing-vsix-packages)). Marketplace publishing and signing remain post-POC. |

## 3. Stories

Original IDs and ratings are kept; ratings apply to the **follow-up release**. Stories that mixed CLI and VS criteria were **split**: the CLI part stays in 01 under a new ID (given in the right-hand column) and the VS part is here under the original ID (or with a `-VS` suffix).

| ID | Title | Rating (follow-up) | CLI counterpart kept in 01 |
| ---- | ------- | -------------------- | ---------------------------- |
| US-DX-01 | New Project in Visual Studio | Must | US-DX-02 (`dotnet new cfworker`) |
| US-DX-03 | Add → Worker Handler (was "Worker Function" before v0.2) | Must | US-DX-13 (`dotnet new cfworker-handler`) |
| US-DX-04 | Add → Durable Object | Must | US-DX-14 (`dotnet new cfdurableobject`) |
| US-DX-05 | Add → Workflow | Must | US-DX-15 (`dotnet new cfworkflow`) |
| US-DX-06 | Add → D1 Migration | Should | US-DX-16 (`dotnet new cfmigration`) |
| US-DX-07 | Add → Binding… | Should | US-DX-17 (`dotnet new cfbinding`) |
| US-DX-08 | F5 runs the Worker locally | Should | US-DX-09 (VS Code `tasks.json`/`launch.json`) |
| US-DX-10 | Visual Studio 2022 support | Won't | — |
| US-DX-11 | "Publish to Cloudflare" profile | Could | US-DEP-01 (`cf deploy`) |
| US-SDK-07-VS | VS Test Explorer and VS test debugging for the template solution (VS part of US-SDK-07) | Should | US-SDK-07 |
| US-SEC-03-VS | VSIX sends no telemetry (VS part of US-SEC-03) | Must | US-SEC-03 |
| US-DOC-01-VS | VS variant (tab and screenshots) of the Quick start (VS part of US-DOC-01) | Should | US-DOC-01 |

Counts for 03: **5 Must** (DX-01, DX-03, DX-04, DX-05, SEC-03-VS), **5 Should** (DX-06, DX-07, DX-08, SDK-07-VS, DOC-01-VS), **1 Could** (DX-11), **1 Won't** (DX-10) = 12.

### US-DX-01 — New Project in Visual Studio · **Must**

As **Sam**, I want *File → New Project → "Cloudflare Workers"* so that I get a working solution without reading docs first.

- The template appears in VS 2026 *Create a new project* with language C# and project type "Cloud" (after installing the VSIX and/or `dotnet new install` from the local feed; no Marketplace).
- The generated solution has a Worker project and a test project, and builds with no edits.
- It contains `cloudflare.config.ts`, `package.json` (with `cf` and Wrangler), `.dev.vars.example`, `Migrations/`, README (the same output as `dotnet new cfworker`, US-DX-02).

### US-DX-03 — Add → Worker Handler · **Must**

As **Sam**, I want *Add → Worker Handler* (HTTP route / Cron / Queue consumer) so that I add `[CloudflareWorker]` handlers without remembering attributes. (Renamed from "Worker Function" with the Cloudflare API identity, 02 DEC-58.)

- The command is on the project/folder context menu in VS 2026 and generates a compiling file.
- It asks for name and trigger type and uses the project namespace.
- Generated code produces no analyzer warnings.

### US-DX-04 — Add → Durable Object · **Must**

As **Sam**, I want *Add → Durable Object* so that stateful objects are one step away.

- Generates a `[DurableObject] partial class` with an RPC method sample.
- Adds the binding to the `Env` class (after confirmation) and the migration entry required for the class.
- Declined edits leave the project compiling.

### US-DX-05 — Add → Workflow · **Must**

As **Sam**, I want *Add → Workflow* so that I can create a durable multi-step process.

- Generates a `[Workflow] partial class` with typed input/output and one example `step.DoAsync`.
- Adds the Workflow binding to `Env` and the export entry via the generator.
- Offers a "also add client call sample" checkbox (off by default).

### US-DX-06 — Add → D1 Migration · **Should**

As **Sam**, I want a numbered `.sql` file created in `Migrations/` so that schema changes follow D1 conventions.

- File name follows `NNNN_name.sql` with the next sequence number (computed by the VSIX; the CLI takes `--seq`).
- File is marked *Copy to output: never* and excluded from the bundle.
- Uses the `cfmigration` item template (US-DX-16).

### US-DX-07 — Add → Binding… · **Should**

As **Sam**, I want a dialog that adds a D1/KV/R2/Queue/Secret/Var binding so that I do not hand-write attributes.

- Dialog validates the C# property name and the binding name.
- Adds a partial property to `Env` and updates nothing else by hand.
- Duplicate binding names are rejected with a message.

### US-DX-08 — F5 runs the Worker locally · **Should**

As **Sam**, I want F5 to publish and start `cf dev` so that I can try the Worker immediately.

- Launch profile "Cloudflare (cf dev)" runs publish then `cf dev`, opens the browser at the local URL.
- Output of `cf dev` is shown in the VS Output pane.
- Stopping debugging stops the process tree.

### US-DX-10 — Visual Studio 2022 support · **Won't**

Only the latest Visual Studio (VS 2026) is supported; VS 2022 users use the CLI templates (`dotnet new`). Decision: DEC-44 (user decision, OQ-10).

### US-DX-11 — "Publish to Cloudflare" profile · **Could**

As **Sam**, I want a Publish profile that runs `cf deploy` so that I can deploy from the VS Publish dialog.

- Profile runs publish then `cf deploy`, streams output.
- Surfaces size report and deployed URL.
- Fails with an actionable message if `cf` is not installed or not logged in.

### US-SDK-07-VS — VS test discovery and debugging · **Should**

As **Sam**, I want my unit tests to be discovered and debuggable in VS Test Explorer so that the template feels native in Visual Studio.

- The template solution opened in VS 2026 builds and `dotnet test`/Test Explorer both discover and run the tests with no RID workarounds.
- Debugging a unit test hits breakpoints in the Worker project's code.

### US-SEC-03-VS — VSIX telemetry · **Must**

As **Dana**, I want the VSIX to send no telemetry unless I opt in.

- No analytics in the VSIX; no network calls on install or command use.
- If ever added: opt-in, documented, honours VS telemetry settings.

### US-DOC-01-VS — Visual Studio Quick start · **Should**

As **Sam**, I want a Visual Studio tab in the Quick start so that I can follow it from the IDE.

- Steps and screenshots for installing the VSIX, *File → New Project*, F5, *Publish to Cloudflare*.
- Screenshots reviewed manually each release.

## 4. Design

### 4.1 Scope and distribution (DEC-44)

Visual Studio 2026 only (the latest VS); VS 2022 is not supported. The VSIX is **side-loaded** from a local `.vsix` (no publisher or Marketplace; signing optional). Marketplace publishing and signing are post-POC.

> **DEC-44** (moved from 02, ID kept): **VS 2026 only** (latest Visual Studio). VS 2022 support is dropped (US-DX-10 → Won't). No Marketplace publisher: the VSIX is side-loaded from a local `.vsix`; signing is optional for the POC. *Rationale: OQ-10. Settled.*
>
> **DEC-57** (new, recorded in 02 §2 as a pointer): **VisualStudio.Extensibility (out-of-process) is the primary technology**; an in-proc VSSDK package is the fallback for anything Extensibility cannot do (project-template registration, solution-explorer context menus). Decided in S4. *Provisional; S4.*

### 4.2 VSIX architecture

- **Technology:** VisualStudio.Extensibility (out-of-process) can place commands on the project context menu (VSCT parent 518) and create files (`project.CreateFile` via the Project Query API, possibly experimental) ([VSExtensibility](https://github.com/microsoft/VSExtensibility)). Gaps are handled by an in-proc VSSDK package if needed. The placement ID of the *Add* submenu is **unconfirmed**, and the stability of file creation through the Project Query API is **unknown** — both proven in **S4**.
- **Template facts** ([custom templates](https://learn.microsoft.com/en-us/dotnet/core/tools/custom-templates)): `dotnet new` **project** templates appear in *Create a new project* after `dotnet new install`; **item** templates do **not** appear in *Add New Item* (docs, 2026); shipping `dotnet new` templates inside a VSIX is unverified (S4). This is why the *Add* commands need a VSIX.
- **Reuse:** every command shells `dotnet new <item>` with `--output` against the POC template pack and then opens the file; SDK-style globbing includes it. No generator or SDK change.
- **Prerequisite check:** on project open, check Node.js and `cf` on PATH; show an info bar with install instructions if missing.

### 4.3 New Project entry

Template registration is decided by S4: (a) the VSIX installs/surfaces the `Cloudflare.Workers.Templates` pack so VS lists `cfworker` under "Cloudflare Workers" (preferred: single source of truth), or (b) a `.vstemplate` wrapper generated at build time from `template.json` (fallback; with `ide.host.json` and icons for the VS new-project dialog). **Decision rule:** choose (a) if S4 shows VS surfaces templates from the VSIX; otherwise (b); if neither works, document `dotnet new install` from the local feed (the project template then appears in *Create a new project*).

### 4.4 Add → Cloudflare commands

Solution Explorer: project/folder → *Add* → *Cloudflare*: *Worker Handler…*, *Durable Object…*, *Workflow…*, *D1 Migration*, *Binding…*.

- Each shows a small dialog (name, options: trigger type, input/output types, resource name) and runs the matching `dotnet new` item template.
- The project's root namespace is passed automatically (the CLI needs `--namespace`).
- *Binding…* and the Durable Object/Workflow dialogs offer to add the `Env` binding; the VSIX inserts a partial property into `Env` using the Roslyn workspace (the CLI flow uses `cfbinding`, which writes a separate partial file instead).
- *D1 Migration* computes the next `NNNN` sequence number (the CLI takes `--seq`).
- Cancel and undo leave the project compiling.

### 4.5 Launch profile (F5) and publish profile

- **Launch profile:** `launchSettings.json` profile `Cloudflare (cf dev)`: `commandName: Executable`, `executablePath: cf`, `commandLineArgs: dev`, with a pre-launch build target running `CloudflareFastPublish` (02 §9.1). The Output pane shows `cf dev` logs; stopping debugging stops the process tree. (VS Code equivalent in the POC: `.vscode/tasks.json`.)
- **Publish profile:** "Cloudflare" invokes `cf deploy` after packaging (Could, US-DX-11).
- **Publish-path caveat (moved from S3/DEC-14):** `_IsPublishing` may not be set by a VS Publish profile; the profile passes `-p:CloudflarePublish=true` (fallback A′, 02 DEC-14). See follow-up check FC-1.

### 4.6 Accessibility (moved from 02 §11.5)

All dialogs keyboard-operable, tab order, UIA `AutomationProperties.Name`, no colour-only signalling, theme-aware (VS colours), high-contrast verified, screen-reader pass (Narrator) per release; Accessibility Insights automated scan in VSIX CI.

### 4.7 Telemetry

None (US-SEC-03-VS). Respects VS telemetry settings if ever added, opt-in only.

## 5. Spike S4 — Visual Studio 2026 extension

The ID **S4 is kept** (reserved in 02 §12). It is a **post-POC** spike, needing the environment in §2. It was removed from the POC's P0 list (02 DEC-54).

### 5.1 What the spike will build

`spikes/S4/` (spike code is kept in the codebase; shared deploy harness in `spikes/shared/`; the result is recorded in `specs/spike-s4-result.md`, 02 DEC-62): a VisualStudio.Extensibility VSIX (out-of-proc) with one command under the project context menu; a template-pack delivery experiment (VSIX-deployed `dotnet new` pack vs `.vstemplate` wrapper); a file-creation experiment using `project.CreateFile` (Project Query API); side-load on a clean VS 2026.

### 5.2 What the spike will show us

The **Add-submenu placement** that works (the ID is unconfirmed); whether the Project Query file-creation API is stable enough; whether a VSIX can install or surface the `dotnet new` template pack so *Create a new project* lists "Cloudflare Workers"; the side-load experience without a publisher. Finalises §4.2–§4.5 and DEC-44/DEC-57 details.

### 5.3 Why we need this spike

These behaviours are only observable inside VS; docs state that item templates don't appear in *Add New Item* but say nothing authoritative about VSIX-delivered template packs or the *Add* submenu (R5, TR-8). Unblocks US-DX-01, US-DX-03…05.

### 5.4 Exit criteria

"Cloudflare Workers" appears in *Create a new project*; at least one *Add → Cloudflare → …* command creates a file from a template; no admin rights needed; side-load from a local `.vsix` works.

### 5.5 Fallback

`.vstemplate` wrapper for the project template; VSSDK in-proc commands for items; as a last resort, document `dotnet new install` from the local feed and the CLI item templates (which is exactly the POC flow).

### 5.6 Time-box and phase

1.5 weeks; **post-POC follow-up** (not P0).

### 5.7 Research facts already recorded (from 02 §12.0.1)

- VisualStudio.Extensibility (out-of-proc) can place commands on the project context menu (VSCT parent 518) and create files (Project Query API, possibly experimental).
- The *Add* submenu placement ID is unconfirmed.
- `dotnet new` item templates are not shown in *Add New Item*; project templates appear after `dotnet new install`.
- Shipping `dotnet new` templates inside a VSIX is unverified.
- Side-loading a `.vsix` needs no publisher; signing is optional.
- Sources: [VSExtensibility](https://github.com/microsoft/VSExtensibility), [custom templates](https://learn.microsoft.com/en-us/dotnet/core/tools/custom-templates), [signing](https://learn.microsoft.com/en-us/visualstudio/extensibility/signing-vsix-packages).

### 5.8 Follow-up check FC-1 — VS Publish path and VS test discovery (moved from S3 / DEC-14)

The POC's S3 tests only `dotnet publish` and `dotnet msbuild -t:Publish` (macOS has no standalone `msbuild`). The remaining check runs on Windows with VS 2026: does a **VS Publish profile** set `_IsPublishing=true` so the wrapper SDK sets `RuntimeIdentifier=browser-wasm`? If not, the profile passes `-p:CloudflarePublish=true` (fallback A′). Also: VS Test Explorer discovery/debugging of the template solution (US-SDK-07-VS) under whichever S3 candidate (A or B) the POC chose. **Exit:** both work with no extra user steps, or the profile passes the property.

## 6. Testing

### 6.1 VSIX tests (moved from 02 §14.11)

| Suite | Scope |
| ------- | ------- |
| VT-NEWPROJ | New Project entry appears and creates a building solution (VS integration test via `Microsoft.VisualStudio.Extensibility.Testing` / IntegrationTestService, VS 2026 on a Windows runner) |
| VT-ADD | Add → Worker Handler/Durable Object/Workflow/D1 Migration create compiling files; undo/cancel safe |
| VT-BINDING | Binding dialog validation, duplicate rejection, Roslyn edit result |
| VT-LAUNCH | Launch profile starts/stops `cf dev` (requires Node; nightly) |
| VT-PUBLISH | Publish profile runs `cf deploy`; passes `-p:CloudflarePublish=true`; FC-1 outcomes asserted |
| VT-TESTEXPLORER | Template tests discovered and debuggable in Test Explorer (US-SDK-07-VS) |
| VT-A11Y | Accessibility Insights automated scan; Narrator/keyboard manual checklist per release |
| VT-TELEMETRY | No network calls on install/command use (US-SEC-03-VS) |
| Manual checklist | Visual theme check (light/dark/high contrast); side-load of the local `.vsix` on a clean VS 2026 |

### 6.2 CI stage

**CI-5 VSIX** (stage ID kept; moved from 02 §14.15): VT-* on a Windows runner with VS 2026 — blocks merge for VSIX changes and blocks the follow-up release. Build agents: a self-hosted Windows runner with VS 2026.

### 6.3 Compatibility matrix rows (moved from 02 §14.12)

| Dimension       | Values                               |
| --------------- | ------------------------------------ |
| IDE             | VS 2026 current update only (DEC-44) |
| Dev OS for VSIX | Windows 11                           |

### 6.4 Build-time dependencies (moved from 02 §5.4)

`Microsoft.VisualStudio.SDK` / VisualStudio.Extensibility SDK, `VSSDK.TestFramework`/IntegrationTestService: Accept (build/test only; never in a Worker bundle).

## 7. Documentation additions

- **Quick start — Visual Studio tab** (US-DOC-01-VS): install the VSIX (local side-load), *File → New Project → Cloudflare Workers*, F5 (`cf dev`), *Publish to Cloudflare*; screenshots in `docs/quickstart/vs/` (the Quick start page itself is CLI + VS Code in the POC, 02 §13.2).
- **Beginner tutorial variants:** B1–B5 get a "Visual Studio" note showing the *Add → Cloudflare …* command next to the `dotnet new` command (02 §13.3).
- **VS guide:** installing and updating the VSIX, troubleshooting (extension not loading, submenu missing), accessibility notes.
- Screenshot review is manual each release (checklist in §6.1).

## 8. Risks and open questions

| ID | Risk | Mitigation | Spike |
| ---- | ------ | ------------ | ------- |
| TR-8 | VS extension API churn | Extensibility (out-of-proc) preferred; VS 2026 current update only (DEC-44) | S4 |
| R5 | VS "Add" item commands cannot come from `dotnet new` item templates alone | Ship a VSIX (S4); templates still usable from CLI | S4 |
| TR-16 | A VS Publish profile or `msbuild -t:Publish` may not set `_IsPublishing`, so the browser-wasm RID would not be applied | `-p:CloudflarePublish=true` fallback A′ (02 DEC-14); FC-1 | S4 / FC-1 |
| TR-17 | VSIX-delivered template packs may not be supported, leaving the New Project entry to a `.vstemplate` wrapper | Decision rule §4.3; CLI install remains | S4 |

**Open questions:**

| # | Question | Needed by |
| --- | ---------- | ----------- |
| OQ-17 | *Add*-submenu placement ID, Project Query file-creation stability, VSIX-delivered templates (S4) | S4 |
| OQ-20 | Which Windows environment and agentic tooling will run S4 and the VT-* suites | follow-up start |
| OQ-21 | Whether Marketplace publishing and signing are wanted for the follow-up (post-POC) | follow-up planning |

## 9. Traceability

| Story | Design | Test |
| ------- | -------- | ------ |
| US-DX-01 | §4.3 | VT-NEWPROJ, TT-PROJECT (02) |
| US-DX-03 | §4.4 | VT-ADD, TT-ITEMS (02) |
| US-DX-04 | §4.4 | VT-ADD, TT-ITEMS, GT-DO (02) |
| US-DX-05 | §4.4 | VT-ADD, TT-ITEMS, GT-WF (02) |
| US-DX-06 | §4.4 | VT-ADD, TT-ITEMS |
| US-DX-07 | §4.4 | VT-BINDING |
| US-DX-08 | §4.5 | VT-LAUNCH |
| US-DX-10 | §4.1 | — (Won't) |
| US-DX-11 | §4.5 | VT-PUBLISH, ET-DEPLOY (02) |
| US-SDK-07-VS | §5.8 | VT-TESTEXPLORER |
| US-SEC-03-VS | §4.7 | VT-TELEMETRY |
| US-DOC-01-VS | §7 | Manual screenshot review |

## 10. Changes in v0.2

Based on `9dfc6af..HEAD`.

| Change | Detail |
| -------- | -------- |
| Rename (02 DEC-58, DEC-61) | "Add → Worker Function" is now **"Add → Worker Handler"** (US-DX-03 title, command name, VT-ADD); the CLI counterpart template is `cfworker-handler` (was `cffunction`); handlers use `[CloudflareWorker]`, `[HttpRoute]`, `[CronTrigger]`, `[QueueConsumer]` |
| Spike S4 path and results (02 DEC-62) | Spike code in `spikes/S4/` (kept in the codebase, shared harness `spikes/shared/`); result in `specs/spike-s4-result.md`; any test-account deploy also creates a Cloudflare Access application and policy (02 DEC-63) |
| Windows | Windows remains a prerequisite of this follow-up (§2); 02 now labels Windows legs of the POC CI as post-POC |
