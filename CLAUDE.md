# run-dmcp — Claude Context

## What this is

**An MCP server for LLM-run interactive fiction where the server owns what is true — including when
it was true.**

> The model classifies and narrates. The server resolves, remembers, and can say what the world
> looked like at any point in its history. The narrator may be as florid as it likes about *the how*;
> it can never lie about *the what*, or about *the when*.

Both halves reverse the premise of [DMCP](https://github.com/shawnrushefsky/dmcp), which this project
continues: there, the model holds full adjudication discretion over a world that only stores *now*.

**[docs/DESIGN.md](docs/DESIGN.md) is the authority.** It was negotiated across three rounds between
two consumers and is signed by both. Read it before making design decisions; section numbers below
refer to it. Open work is in GitHub issues, grouped by the phases in §11.

**[docs/AUTHORING-GUIDE.md](docs/AUTHORING-GUIDE.md) is not the spec** — it's a growing, working
catalogue of how to describe objects, characters and motivations so a world built on this engine
holds together the first time, plus sample `CLAUDE.md` entries a consumer can copy. If you learn a
world-authoring lesson while working on any consumer, generalise it into that file (this engine's own
neutral vocabulary only — no consumer's words, per "This engine has two consumers and belongs to
neither" below) rather than losing it in one repo. Its newest lesson (2026-12-27): a description of a character a model speaks as carries no line for it to deliver -- say how the character thinks and carries themselves, never what they ask for, demand or habitually say (a clause saying a leader asks for names, places and dates was delivered as a line in half of all answers), and a line the character's own record already holds twice is repeated after the description is fixed. The one before it (2026-11-08): a character is handed only what the character would know, said as the character would say it -- everything in a role prompt is something the character may say, so a commitment is rendered for a speaking character without the engine's note on how it will be checked, and verification scopes, status fields and schema names stay in the referee's and the staff's surfaces. The two before it (2026-11-06): a ruling must be able to say what an act costs, so an improvised act may carry a consequence the other way (and read an object's description before blaming it); and a character's values and its readiness to act are separate sentences, each out of the other's lane, and readiness to act shows only where acting is an intervention, never a free rescue at the character's feet. The one before them (2026-11-05): a fight needs a reason on both sides, each with an aim code can score, and giving up is an offer the other hears and decides on. The one before it (2026-11-04): when two bodies fight, the referee rules what an act is, and code settles the rest -- a die for whether it lands, a declared ceiling by what is in the hand, and a closed question for what leaves the hand; measure on rooms nothing was tuned on. The one before it (2026-11-03): a part of a person's own body is never a loose item -- how the body feels is a property of the person, a part that can be harmed or detached is declared per character from what the text says (never invented from a name or gender), and only the parts the problem touches are named. The one before it (2026-10-19, night): a goal that names how two things are joined uses the join the problem's own words name (pressed or stuck together is attached; set on is on), never one chosen because it looks tidy. The one before it (2026-10-19, afternoon): write an authoring rule by what a thing is, never by how the actor might use it -- every sheet, pad or pliable thing declares that it bends and how long it is. The one before it (2026-10-19): any state an act could change is a condition -- hot, inflated, playing, unused, not only defects -- a substance the actor might pour or apply is an object of its own, and a value that can grow is rendered with how far it can go. The one before it (2026-10-18): a condition an act could
change is an `improvisable` value on the thing, on every thing that has one, never words in a name or a
description; and a lesson about prose needs a reader of its own -- a model auditing every world against every
checklist line, three times with a majority, each fail quoting the world verbatim -- whose literal reading makes
the checklist wording itself load-bearing. The one before it (2026-10-17): a goal is an aim,
declared once, that the world's own changes can reach — declare each thing once, state the aim and not a
method (and never a goal that already holds at load), make every clause reachable by a listed mechanic or an
`improvisable` value, keep the obstacle the actor works on changeable, and give one aim one judged value
with a threshold below its maximum; and a correction to an authored world becomes a ledger lesson the next
world is authored under, never a one-off note. The one before it (2026-10-16): unlisted is not
impossible — a world that sends every act its mechanics do not list to refusal turns an open world
into a closed one; the act happens, and either touches nothing (it is remembered) or receives a
bounded improvised ruling (`improvisedRulingMechanic`) on a value the author declared `improvisable`,
and only an act the fiction cannot hold is refused, its attempt still narrated. The two before that
(2026-09-27): what one principal perceives of another's act describes the attempt, never an outcome
that may not have happened — the object's own described state carries the outcome, and no sentence
composed before the resolution doubles as an outcome record; and a property a mind works on over
several acts should read differently as it moves (reading bands, ascending, silent above the first,
seen by everyone who perceives the object).

**[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) is the map, not the territory** — C4 levels 1 to 3
(context, containers, components) of the built tree, ending in a table of which test enforces each
boundary it draws. Its counts are pinned to tests; when a pinned count changes, change it there in
the same commit.

## This engine has two consumers and belongs to neither

One consumer's world advances a turn at a time and has a player making uncertain decisions. The
other has no player at all: its units have **duration** and everything is known in advance. They were
chosen to be unlike each other, and **neither may become the reason the engine exists.**

That is not a sentiment. It is `src/__tests__/engineVocabulary.test.ts`, which fails CI when a
specific consumer's language appears anywhere in the tracked tree. One file is excluded —
`docs/DESIGN.md`, whose job is to explain where the boundary falls and which cannot do that without
naming what is on either side of it. A test asserts that the exclusion list has exactly one entry, so
routing around the rule means editing the assertion that says you may not.

Fixtures use **grain, treasury, population** — a throwaway vocabulary for exercising mechanism, never
a starter set.

## Hard rules — violations are bugs, not style opinions

1. **Core membership is "generic, with at least one real caller."** Not "needed by both consumers" —
   the resolve protocol has one caller and belongs here. Not "sounds general" either: nothing enters
   the core against an imagined client. Fog of war is deferred for exactly this reason (§8).
2. **The engine records decisions; it does not make them.** `changes_within(t0, t1)` returns
   transitions, never a verdict — no `is_clean`, no severity. One consumer reads those rows to *fail*
   a unit, another reads them to *build* a summary. The moment a query returns a judgement it has
   baked the first caller's policy into the engine (§5.5).
3. **Say what is, never what is absent.** Rendered state is positive concrete nouns, enforced **at
   construction** — the renderer emits from a caller-injected vocabulary and has no way to express
   absence. Downstream models render the nouns they are given and cannot subtract: a clause reading
   `avoid = [..., "harnesses or safety gear"]` put a harness and carabiners onto a character in a
   single-variable A/B at identical seed (§7).
4. **Never pattern-match meaning.** No state is ever derived by matching words, phrases or regexes
   against natural language — not a player's input, not a model's output, not prose this codebase
   produced itself. In particular **never scan generated text for negation** to enforce rule 3; make
   negation unconstructable instead. This failure has four recorded instances across two codebases,
   and one of them arrived *while its author was writing the argument against it*. A literal check
   for a token **we** defined in output **we** generated is fine; understanding English is not.
5. **Prohibitions are derived and structural, never authored and lexical.** If fact F holds at `t`,
   any assertion contradicting F is prohibited; if F is `irreversible`, prohibited thereafter. Never
   add a list of forbidden phrases — that is rule 4 wearing a costume (§5.2b).
6. **`t` is the axis that stays invariant when a caller re-segments its own units.** A timestamp or a
   turn counter qualifies; an index into re-cuttable units does not. Choosing wrong raises no error —
   it silently attaches one unit's content to another's (§5.1, §14).
7. **One versioning substrate, one choke point.** A constrained numeric value changes through
   `writeConstrainedValue` / `transferConstrainedValue` (`src/timeline/constrained.ts`) and nowhere
   else, and all five row-based constraint kinds are evaluated there (`improvisable` only for a write
   tagged as an improvised ruling) — `irreversible` is enforced by its trigger on `facts` and
   *translated* on the failure path, never re-checked in JS. "What did this
   value used to be" is answered by fact intervals: `resource_history` and `relationship_history` are
   frozen by `BEFORE INSERT` triggers so a second history is unconstructable rather than merely
   discouraged. Never add a table that versions something `facts` already versions (§5.4, option C).

## Testing

DMCP arrived with **3 test files for 66 source files**. There is no upstream safety net; we are it.

- **TDD is mandatory.** Write the failing test first, verify it fails for the right reason, then
  implement.
- Cover the happy path, every rejection path, boundaries, re-entrancy, and partial-failure/rollback.
- A test that cannot fail is worse than no test. When adding a guard, **plant a violation and watch
  it go red** before trusting it — that is how the vocabulary test was validated.
- Use the existing in-memory database fixture; do not build a second one.

## Inherited gotchas — learned downstream, do not rediscover them

- **`withTransaction()` was dead code** until it was wired. Anything touching several tables must be
  atomic or it can half-land.
- **Expiry is passive.** `scheduled_events`, `timers` and `status_effects.duration` are three
  uncoordinated systems that never call each other, and `status_effects.expires_at` is written but
  never read. On-expiry consequences are net-new (and now present).
- **Per-entity visibility is not enforced.** `get_secret`'s own description reads *"DM view - shows
  all info"*. Fog of war is net-new, not inherited.
- **`resources.owner_type` allows only `game|character`.** Other owners need a migration.
- **Migrations: no framework.** `initializeSchema()` runs at every startup; changes to existing
  tables are idempotent `try { db.exec("ALTER TABLE ...") } catch {}` blocks near the relevant
  `CREATE TABLE`. No down-migrations. **Test against an existing database, not just a fresh one.**
- **Style:** the source uses double quotes despite the formatter config, and CI does not run the
  formatter. Match the surrounding code.

## Development

```bash
npm ci && (cd client && npm ci)

npm run lint          # eslint      (CI runs this)
npm run typecheck     # tsc --noEmit (CI runs this)
npm run test:run      # vitest, one shot (CI runs this)
npm run build         # tsc + client build (CI runs this)
npm run dev           # tsx src/bin/run-dmcp.ts
```

Local MCP inspection: `npx @modelcontextprotocol/inspector node dist/bin/run-dmcp.js`

**Library and application, and the difference is load-bearing.** The library entries are exports and
nothing else, and importing one must never start, open or create anything. `src/bin/run-dmcp.ts` is
the application, and is the only place that brings up the schema, binds a port or connects a
transport. `src/__tests__/entrypoints.test.ts` enforces both halves by running them in child
processes — the library one must be able to *exit*, so no enumeration of forbidden side effects has
to be kept up to date.

**Four library entries: mechanism and assembly, per layer, and importing one must not load the
other.** `src/index.ts` (`run-dmcp`) and `src/rpg/index.ts` (`run-dmcp/rpg`) are mechanism —
functions, constants, types. `src/server.ts` (`run-dmcp/server`) and `src/rpg/server.ts`
(`run-dmcp/rpg/server`) are assembly, and they are the only ones that may reach `src/mcp-server.ts`
or `src/http/`. Assembly costs the MCP SDK, twenty-three register modules (thirty-one with the
tabletop layer) and express; mechanism does not, and 0.3.0 charged for both on every import —
97.4ms per process against 47.0ms cold, and 67.4ms against 38.0ms for a consumer that already has
the SDK warm and imports both entries. Quote the second pair when the question is what a consumer
saves; the first is this package's entry cost. `src/__tests__/assemblyBoundary.test.ts` walks
the *runtime* import graph (type-only imports excluded, since they are erased) and fails naming the
chain. Re-welding them is one convenient re-export, which is why it is a test and not a note.

**What we declare is what we mean.** Every string parameter in a tool's published
`input_schema` carries a `maxLength`, and no published schema carries a `$ref`.
`src/__tests__/schemaBounds.test.ts` holds both by connecting a real client over an in-memory
transport and walking what `tools/list` hands back -- the bytes a consumer parses, not the source a
grep reads. The bounds are the tiers on `validatedSchemas` (`src/utils/validation.ts`), whose
properties are **getters that hand back a fresh instance per access**: the JSON Schema converter
de-duplicates by object identity, so a shared instance used twice inside one tool is published the
second time as a pointer into a sibling property. Bounding is a ceiling and nothing else -- never add
a `.min()` while you are there -- and it applies to input only, because a `maxLength` on an
`outputSchema` is a promise about content the engine generates that a validating client would
enforce against us.

**The timeline writes itself.** Dual-write is generated triggers, built at each startup from a live
`pragma_table_info` read over `PROJECTED_TABLES` (`src/timeline/projection.ts`) — never hand-edit
the write sites to append events, and never write `facts`/`events` directly from a tool. Consumer
migrations run **before** trigger generation, deliberately and under test: a column a consumer adds
to a projected table is projected and backfilled with no code change on either side. The core/RPG
boundary is enforced the same structural way — `src/index.ts` exports core only, the RPG surface
lives in `src/rpg/`, and `src/__tests__/layerBoundary.test.ts` goes red naming the import chain if
core ever reaches up into it.

## Provenance

Continues DMCP by Shawn Rushefsky, MIT. This repository carries its **full history** — the first
commit is his, from 2025-12-30 — and is deliberately **not** a GitHub fork, so it owns its own issue
tracker. His copyright notice travels with the code and is in `LICENSE` above ours; that is MIT's one
real obligation and it is also just correct.

Four pieces of generic mechanism here were offered back upstream as pull requests against
`shawnrushefsky/dmcp` (#6 atomicity, #7 constraints, #8 conserved sets, #9 expiry consequences).
They were never reviewed and we closed all four on 2026-08-18: that repository has not moved since
2026-01-06, and nothing was refused — nobody was there. The offers are retired and the fork that
carried their branches is gone, so generic mechanism now lands here rather than upstream. The code
is MIT and he remains welcome to any of it.
