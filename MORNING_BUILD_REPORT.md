# Morning Build Report — Northstar Labs V0

**Scope:** Version 0 only, in `northstar-agent-lab`, on branch
`cursor/feat-v0-workspace-d3d7`. Not merged. Not deployed. No infrastructure
created. Nothing outside this repo was touched.

**This report does not declare the experiment successful.** It describes what was
built and what is ready for Sentinel to look at.

---

## 1. What was implemented

**A role-first task thread.** One coordinator plus two specialists share an
append-only, in-memory thread. Only the four permitted turn types exist
(`coordinator_ask`, `specialist_answer`, `decline`, `coordinator_synthesis`), and
task status is only `working` or `waiting`. Every turn is spoken by a
`speaker {roleId, roleLabel}`; the model binding is a separate, nullable metadata
field on the turn. Coordinator asks and deterministic synthesis turns carry no
model at all, which would be impossible if the thread were keyed by model.

**Per-binding provider construction.** `createProvider(binding)` returns a new
adapter instance for that binding on every call. There is no default provider, no
ambient provider, and no cache; calling it without an explicit binding throws.
Adapters are thin and hit vendor HTTP directly: `openai` (chat completions),
`anthropic` (messages), and two offline stubs (`stub-alpha`, `stub-beta`) that let
the whole mechanism run with no keys, no network, and no spend. The roster loader
asserts the two specialists do not share a binding.

**An evaluable role-scope gate.** Each agent carries `inScopeTerms`,
`outOfScopeTerms`, and `minInScopeMatches` in `agents.config.json`. The check runs
in ordinary code *before a provider is constructed*. On an out-of-scope verdict the
runtime emits a decline turn and the specialist's model is never called — no
request, no spend. The turn records the rule that fired, the terms that matched,
`declineSource: "scope_check"`, and `providerInvoked: false`.

**Structured specialist output.** Specialists return claims (`{text, certainty}`
with certainty `low | moderate | high`), each of which becomes an addressable
object on the thread with a claim id, turn id, and role id. This is what makes the
source turns structurally available to synthesis rather than a transcript blob. A
response that will not parse is preserved whole as a single low-certainty claim
rather than dropped.

**Synthesis bound to its sources by construction, then checked.** The composer
assembles the synthesis turn in code: every substantive line is a verbatim span of
a cited claim, rendered with its claim id, turn id, role, model metadata, and the
specialist's own reported certainty. An independent validator then runs over the
composed lines *before the turn is appended* and enforces citation, verbatim
quoting, token grounding, and a certainty ceiling set at the **minimum** certainty
across cited claims. Failures cause the offending free text to be discarded and the
synthesis recomposed deterministically, with the repair recorded. Uncited claims
are disclosed in the output rather than dropped silently.

**Optional selector mode.** A model may participate in synthesis by choosing and
ordering claim ids (plus headings and one framing sentence). Everything it returns
still passes through the composer and validator. The default coordinator calls no
model at all, which keeps live runs to exactly two credentials.

**A local CLI** with role-first rendering, `--offline`, `--rebind`, `--synthesis`,
`--json`, and `--save-transcript`, plus `npm run demo`, `demo:decline`,
`demo:rebind`, and `demo:live`.

Zero runtime and zero development dependencies. Node 20.11+. Nothing to install.

---

## 2. What was deliberately not implemented

- **No persistence of any kind.** No database, no file-backed store, no server.
  Persistence turned out not to be required for any of the six criteria, so it was
  not added and is not being recorded as a blocker. `--save-transcript` writes a
  JSON dump on request; it is an inspection artifact, not a store, and nothing
  reads it back.
- **No hosted infrastructure.** No Vercel, no Supabase, no auth, no multi-user
  anything, no deployment.
- **No aggregator.** OpenRouter is not used anywhere. Two direct vendor adapters.
- **No third agent, no autonomous loop, no memory architecture, no plan step, no
  MCP, no trader, no shared-memory rewrite, no crew abstraction.**
- **No agent gallery, model picker, dashboard, activity wall, or memory browser.**
- **No cross-role integration in synthesis.** The coordinator quotes and attributes;
  it does not reconcile, weigh, or resolve contradictions between specialists. That
  is exactly where unsupported strengthening would enter, so V0 does not attempt it.
- **No semantic scope classifier.** The lexical gate is the smallest mechanism that
  is actually evaluable; a stronger one implies another model call and probably
  another binding.

---

## 3. Tests and results

`npm test` — **46 tests, all passing, fully offline** (no keys, no network, no
spend). One file per criterion:

| File | Tests | Covers |
| --- | --- | --- |
| `criterion1-two-bindings.test.js` | 6 | two providers constructed per run, distinct instances, no default provider, no memoisation, live adapters hit their own vendor endpoint with their own credential (fake `fetch`), missing key fails loudly |
| `criterion2-role-identity.test.js` | 4 | rebinding preserves every identity field; the thread's identity spine is byte-identical across two differently-bound runs while model metadata differs |
| `criterion3-turn-integrity.test.js` | 5 | turn text, claims, and hashes unchanged after synthesis; claims quoted verbatim and attributed; frozen turns; no update/delete path; tampering detected |
| `criterion4-synthesis-grounding.test.js` | 11 | validator catches invented facts, certainty escalation, over-confident annotations, fabricated quotes, uncited lines, unknown citations, missing hedges; end-to-end synthesis adds nothing once verbatim spans are removed; selector mode strips smuggled free text; uncited claims disclosed |
| `criterion5-decline.test.js` | 8 | decline is its own turn before synthesis; no provider constructed or called for the declining role; a provider that fails on call still yields a clean decline; the verdict moves with the scope definition; explicit-exclusion path; ask payload never names the role |
| `criterion6-role-keyed-thread.test.js` | 5 | every turn spoken by a role; model absent from the speaker record; grouping by role stable across rebinding; declines keyed by role; unknown turn types and statuses rejected |
| `orchestration.test.js` | 7 | ask → independent answers → one synthesis; specialists cannot see each other; parallel execution with deterministic append order; provider failure surfaces as an error and is never laundered into a decline; unparseable responses preserved |

Two bugs were caught by the system's own validator during the build and fixed:
the composer's structural vocabulary was too narrow, and the empty-claims path
failed the citation rule. Both are now covered by tests.

One design bug is worth flagging because it is the kind of thing that would make a
scope gate look real while doing nothing: the coordinator's routing note originally
named the target role ("...falls to Research Analyst"), and the lexical matcher
matched that against the in-scope term "research", admitting every ask. The ask
payload now contains neither role label, role id, nor scope statement, and a test
asserts it.

**Not tested:** any live vendor call. No request has been made to OpenAI or
Anthropic from this build. Live adapters are covered only by fake-`fetch` tests
that assert URL, credential header, and model id.

---

## 4. Known limitations

**Scope gate**
- Lexical, not semantic: synonym-only phrasing is declined; junk containing one
  in-scope word is admitted.
- Trivially bypassable by anyone who knows the term list.
- All-or-nothing: no partial scope, no "I can answer half of this".
- Term lists are hand-written and untuned; exclusions dominate inclusions.
- Says nothing about competence, only remit.

**Synthesis binding**
- Grounding is lexical token containment, not entailment. A line built only from
  source words could still misrepresent them by recombination; the verbatim-quote
  rule limits, but does not eliminate, this.
- The certainty lexicon is a fixed word list; escalation phrased outside it passes.
- Certainty is self-reported per claim and uncalibrated.
- The composer quotes rather than integrates, so the output is dull by design.
- Contradictions between specialists are presented adjacently, not detected.

**General**
- Offline stub text is canned fixture content, always prefixed `[stub]`, and does
  not vary with the task. Offline runs demonstrate mechanism only.
- Single process, single user, one task at a time, no concurrency control.
- The claim parser depends on the model returning JSON; a prose response degrades
  to one low-certainty claim carrying the whole reply.
- Two specialists is hard-coded as a floor in the orchestrator.

---

## 5. Which of Sentinel's six criteria appear ready for verification

Stated as readiness for inspection, not as verdicts.

| # | Criterion | Ready? | Where to look |
| --- | --- | --- | --- |
| 1 | Two specialists, two bindings, not one process-wide provider | **Ready offline; live run outstanding** | `src/providers/registry.js`, `tests/criterion1-two-bindings.test.js`, `npm run demo`. Exercised end-to-end against two distinct offline provider ids; the live OpenAI/Anthropic path is covered only by fake-`fetch` tests. Needs a keyed run — see blockers. |
| 2 | Model change does not change role id or label | **Ready** | `withBinding()` in `src/domain/types.js`, `tests/criterion2-role-identity.test.js`, `npm run demo:rebind`. |
| 3 | Specialist turns stored as that role's text and present after synthesis | **Ready** | `src/domain/thread.js` (append-only, frozen, hashed), `tests/criterion3-turn-integrity.test.js`. |
| 4 | Synthesis adds no findings and raises no certainty | **Ready for inspection, with the mechanism's limits stated** | `src/synthesis/compose.js` + `validate.js`, `tests/criterion4-synthesis-grounding.test.js`. The guarantee is structural (verbatim spans, code-assembled) plus a lexical validator; it is not an entailment checker. |
| 5 | Out-of-role ask produces a decline as its own turn, from an explicit scope check | **Ready** | `src/scope/scope-check.js`, `prepareSpecialistTurn()`, `tests/criterion5-decline.test.js`, `npm run demo:decline`. The model is provably not consulted. |
| 6 | Thread keys identity by role; model is metadata | **Ready** | `src/domain/thread.js`, `tests/criterion6-role-keyed-thread.test.js`. |

The honest summary: five criteria can be inspected today with no keys and no spend.
Criterion 1 is demonstrated end-to-end only across two offline provider bindings;
whether that satisfies "two different model/provider bindings" or whether a live
two-vendor run is required is Sentinel's and Andrew's call, not the build's.

---

## 6. Could not be completed within V0

- **A live two-vendor run.** No API keys are available to this build and none were
  added to the repo. Everything is in place; it needs credentials and permission
  to spend.
- **A semantically robust scope gate.** Deliberately out of scope for V0 and it
  would require another model binding.
- **Real cross-role synthesis** (agreement, disagreement, reconciliation) without
  violating the no-strengthening rule. Not attempted.

---

## 7. Blockers that need Andrew's authority

None of these were worked around by expanding scope.

1. **Approval of the two live providers, and keys.** V0 binds `research-analyst`
   to OpenAI and `risk-reviewer` to Anthropic, direct vendor APIs, no aggregator.
   OpenRouter was not pre-approved and was not used. A live run needs Andrew to
   approve those two vendors, provide `OPENAI_API_KEY` and `ANTHROPIC_API_KEY`
   locally, and accept the (small) per-run API cost. Keys must stay out of the
   repo; `.env` is gitignored and `.env.example` documents the variables.
2. **Confirmation of the specific model ids.** `gpt-4o-mini` and
   `claude-3-5-sonnet-latest` are placeholders chosen for availability, not by
   requirement. They live in `agents.config.json` and can be changed without
   touching code, but the choice is Andrew's.
3. **Whether criterion 1 must be verified live.** If two distinct offline provider
   bindings do not count as proof, item 1 becomes a hard prerequisite for
   verification.
4. **Whether the lexical scope gate is an acceptable V0 mechanism.** It is the
   smallest thing that is genuinely evaluable rather than prompt-only, and its
   limitations are documented. Anything stronger implies a classifier or embedding
   call, which means another binding and another provider decision.
5. **Branch name.** The task suggested `feat/v0-workspace`; the branch is
   `cursor/feat-v0-workspace-d3d7` to satisfy this environment's required branch
   prefix. Say the word and it can be renamed.

**Explicitly not a blocker:** persistence. It was not needed for any of the six
criteria, so V0 stayed in memory as instructed.
