# Northstar Agent Lab

Constrained Northstar Labs experiment. **Version 0 only.**

V0 is a single, local, in-memory experiment: one coordinator and two specialists
share a task thread in which the **role is the speaker and the model is metadata**.
It is not a product, not a platform, and not a persistence layer. Nothing here is
deployed, nothing is stored, and nothing in this repo declares the experiment
successful — that is Sentinel's call, not the build's.

---

## What V0 is trying to prove

1. One task run invokes two specialists on **two different model/provider
   bindings**, not one process-wide provider.
2. Changing an agent's model field does not change its **role id or label**.
3. Each specialist turn is stored as that role's text and is **still present after
   synthesis**.
4. Synthesis **does not add findings or raise certainty** beyond the cited
   specialist turns.
5. An out-of-role ask produces a **decline recorded as its own turn**, decided by
   an explicit scope check rather than a stay-in-lane prompt.
6. The thread **keys identity by role**; model is attached metadata.

---

## Running it on a Mac

Requires Node 20.11 or newer. There is nothing to install: the project has zero
runtime and zero development dependencies.

```bash
node --version          # expect v20.11+ (v22 is fine)

npm test                # 46 tests, fully offline, no keys, no network, no spend
npm run demo            # a task both specialists can answer
npm run demo:decline    # a task one specialist declines on scope grounds
npm run demo:rebind     # the same task with one specialist's model swapped
```

Arbitrary tasks:

```bash
node src/cli.js --offline --task "Assess the failure modes and the published evidence for X."
node src/cli.js --offline --task "..." --json
node src/cli.js --offline --task "..." --save-transcript /tmp/thread.json
node src/cli.js --offline --task "..." --synthesis selector
node src/cli.js --offline --task "..." --rebind risk-reviewer=stub-alpha:some-model
```

### Live mode (two real providers, real spend)

Live mode is what actually exercises criterion 1 against two vendors. It needs two
keys, which are **not** in this repo and must not be committed:

```bash
export OPENAI_API_KEY=...      # binding for role research-analyst
export ANTHROPIC_API_KEY=...   # binding for role risk-reviewer
npm run demo:live
```

See `.env.example`. The models are declared in `agents.config.json` and can be
changed there without touching any code. If a key is missing, that specialist's
run fails loudly; it never silently falls back to the other provider and never
degrades into a decline.

---

## The shape of a run

```
Andrew submits one task
  -> coordinator appends one visible ask turn per specialist
  -> each specialist independently answers or declines
  -> those turns stay in the thread, untouched
  -> coordinator appends a synthesis turn that cites them
```

Only four turn types exist: `coordinator_ask`, `specialist_answer`, `decline`,
`coordinator_synthesis`. Task status is only `working` or `waiting`. There is no
gallery, no dashboard, no model picker, no memory browser.

Specialists run **in parallel**. `prepareSpecialistTurn` is handed an agent and its
own ask and nothing else — it has no reference to the thread — so neither
specialist can see or be influenced by the other's contribution. Turns are then
appended in roster order, so the thread is reproducible even though the calls race.

---

## The role-scope mechanism

Each agent carries an explicit, machine-evaluable scope definition in
`agents.config.json`:

```json
"scope": {
  "statement": "Failure modes, exposure, security and safety risk, and mitigations for the task.",
  "inScopeTerms":  ["risk", "failure", "vulnerability", "migration", "..."],
  "outOfScopeTerms": ["tagline", "logo", "pricing page", "..."],
  "minInScopeMatches": 1
}
```

`evaluateScope(scope, askPayload)` in `src/scope/scope-check.js` applies three
rules, in order:

1. any `outOfScopeTerms` match → **out of scope** (`explicit_exclusion`);
2. fewer than `minInScopeMatches` in-scope matches → **out of scope**
   (`insufficient_scope_evidence`);
3. otherwise → **in scope**.

Terms match on word boundaries with a short inflectional suffix, so `migration`
matches `migrations` and `failure mode` matches `failure modes`, but `risk` does
not match `brisket`.

**Why this is not a prompt.** The check runs in `prepareSpecialistTurn` *before a
provider is constructed*. On an out-of-scope verdict the function returns a decline
draft and the specialist's model is never called at all — there is no request, no
token spend, and no opportunity for the model to comply or not comply. The decline
text is written by `renderDecline()` from the verdict, and the turn records
`meta.declineSource = "scope_check"`, `meta.providerInvoked = false`, and the full
verdict including which rule fired and which terms matched. A test asserts that a
provider which throws on being called still yields a clean decline.

The ask payload the check evaluates is the same string the specialist's model
receives, and it deliberately contains **neither the role label, the role id, nor
the scope statement**. An earlier revision included the role label in the routing
note, and the lexical matcher promptly matched "Research Analyst" against the
in-scope term "research", admitting every ask. A test now asserts the payload never
names the role.

### Limitations of the scope mechanism (read this)

- **It is lexical, not semantic.** A perfectly in-scope ask phrased entirely in
  synonyms will be declined. A junk ask containing the word "risk" will be
  admitted. It is a term gate, not a classifier.
- **It is trivially bypassable.** Anyone who knows the term list can get any ask
  through by including one in-scope word.
- **It has no notion of partial scope.** A role either answers the whole ask or
  declines the whole ask. There is no "I can address the second half of this."
- **The term lists are hand-written** and untuned. They encode a guess about the
  role, not a validated boundary.
- **Exclusions dominate.** One excluded term declines the ask even when a dozen
  in-scope terms are present, which is deliberate but blunt.
- **It says nothing about competence**, only about remit. In-scope does not mean
  the model will answer well.

The defensible claim is narrow: *the decline exists because a scope definition was
evaluated, and it is checkable independently of anything the model did.* A stronger
gate (embedding similarity, a classifier, or a human-reviewed boundary) is future
work and was deliberately not attempted in V0.

---

## How synthesis is structurally bound to its sources

Specialists do not return prose. They return **claims**: `{text, certainty}`, where
certainty is one of `low | moderate | high`. Every claim becomes an addressable
object on the thread with an id (`t3.c2`), its turn id, and its role id. This is
what "make source turns structurally available to synthesis" means here — the
synthesis stage receives a list of identified claim objects, not a transcript blob.

The binding then has two independent halves.

**1. The composer cannot write findings.** `src/synthesis/compose.js` assembles the
synthesis turn by code. Every substantive line is a **verbatim span of a cited
claim**, rendered alongside the claim id, the turn id, the speaking role, the model
metadata of that turn, and the certainty the specialist itself reported. The
coordinator's own vocabulary is limited to headings, one framing sentence, and
structural lines. There is no step in which a model is handed the sources and asked
to write a summary.

**2. The validator rejects anything ungrounded.** `src/synthesis/validate.js` runs
over the composed lines *before the turn is appended*, and enforces:

- **citation** — every non-structural line cites at least one existing claim or
  turn id; unknown ids are a violation;
- **verbatim** — every line presented as a quote must actually be a substring of
  the source it cites (a fabricated quote that cites a real claim is caught);
- **grounding** — every content token in a non-quoted line must come from a cited
  claim, the task text, or a fixed structural vocabulary, so an invented number or
  entity is a violation;
- **certainty ceiling** — a composed line may assert no more certainty than the
  **minimum** certainty across the claims it cites (conjunctive support: a
  statement is only as strong as the weakest source it rests on), and a line
  restating low-certainty content with no hedge is a violation.

If validation fails, the offending free text is discarded and the synthesis is
recomposed deterministically; if the deterministic composition somehow fails its
own validator, the run throws rather than appending an ungrounded turn. Every
repair is recorded in `meta.validation.repairs` rather than hidden.

Claims the coordinator chose not to cite are listed explicitly
("Claims present in the thread but not cited in this synthesis: ..."), so omission
is visible rather than silent.

**Optional selector mode** (`--synthesis selector`) lets a model participate: it is
shown the claim ids, roles, certainties, and text, and may return only a selection
and ordering of claim ids plus headings and one framing line. The rendered text is
still assembled from verbatim spans by the composer and still has to pass the
validator. A test drives selector mode with a model that tries to insert
"Confirmed exposure of 41,000 customer records" and "definitively confirm" and
asserts neither reaches the thread.

The default coordinator is deterministic and calls **no model at all**. That is the
simplest reasonable implementation, it keeps the coordinator out of the
Agent-is-not-Model experiment, and it means a live run needs exactly two
credentials — one per specialist.

### Limitations of the synthesis mechanism

- **Grounding is lexical.** Tokens are checked against the cited sources; a line
  built only from source words can still misrepresent them by recombination. The
  verbatim-quote rule limits the blast radius, but the check is not entailment.
- **The certainty lexicon is a word list.** Certainty escalation phrased in wording
  outside the list will pass.
- **The composer is conservative to the point of being dull.** It quotes; it does
  not integrate. Real synthesis across two roles (agreement, contradiction,
  reconciliation) is not attempted in V0, precisely because that is where
  unsupported strengthening would enter.
- **Contradictions between specialists are not detected**, only presented next to
  each other.
- **Certainty is self-reported by each specialist** and is not calibrated.

---

## Data model

| Entity | Fields |
| --- | --- |
| Agent | stable `roleId`, `roleLabel`, `instructions`, `scope`, `authorityNotes`, swappable `binding` |
| Task | `taskId`, `text`, thread of turns, status `working` / `waiting` |
| Turn | `id`, `taskId`, `seq`, `type`, `speaker {roleId, roleLabel}`, `targetRoleId`, `model` (metadata, nullable), `text`, `claims[]`, `cites {turnIds, claimIds}`, `meta`, `contentHash` |
| Claim | `id`, `turnId`, `roleId`, `text`, `certainty` |

`speaker` and `model` are separate fields on purpose. `withBinding()` is the only
way to change a binding and it structurally cannot touch `roleId`, `roleLabel`,
`instructions`, or `scope`.

The thread is **append-only**: no update method, no delete method, every turn is
deeply frozen, and each turn carries a SHA-256 content hash so
`thread.verifyIntegrity()` can show that synthesis did not rewrite an earlier turn.

### Provider bindings

`createProvider(binding)` in `src/providers/registry.js` constructs a **new adapter
instance for that binding, every time**. There is no default provider, no ambient
current provider, and no cache; calling it without an explicit binding throws.
Adapters are thin (~50 lines each) and talk directly to the vendor HTTP API:

- `openai` — `POST /v1/chat/completions`
- `anthropic` — `POST /v1/messages`
- `stub-alpha`, `stub-beta` — offline, deterministic, no network

No aggregator is used. OpenRouter is not pre-approved and is deliberately absent.
Adding a provider is one file plus one `registerProviderFactory` line.

Offline stub output is canned fixture text (`fixtures/offline-claims.json`), always
prefixed `[stub]`. It is not model output and not subject-matter fact; it exists so
the mechanism can be exercised without keys. The fixture does not vary with your
task text.

---

## What V0 deliberately does not have

No persistence, no database, no server, no deployment, no hosted infrastructure,
no auth, no Supabase, no Vercel, no autonomous loops, no third specialist, no
memory architecture, no plan step, no MCP, no shared-memory rewrite. Everything
lives in memory for the duration of one process. Persistence turned out not to be
required to demonstrate any of the six criteria.

## Layout

```
src/domain/       Agent, Turn, Claim types; append-only TaskThread
src/scope/        Machine-evaluable scope check and decline rendering
src/providers/    Per-binding adapter registry (openai, anthropic, offline stubs)
src/agents/       Specialist runner; coordinator asks and synthesis
src/synthesis/    Verbatim composer and grounding/certainty validator
src/config/       Roster loader; distinct-binding assertion
src/cli.js        Local runner with role-first thread rendering
tests/            One file per acceptance criterion, plus orchestration
```

See `MORNING_BUILD_REPORT.md` for what was and was not built, known limitations,
and the blockers that need Andrew's authority.
