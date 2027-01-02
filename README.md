# run-dmcp

**An MCP server for LLM-run interactive fiction where the server owns what is true — including when
it was true.**

> The model classifies and narrates. The server resolves, remembers, and can say what the world
> looked like at any point in its history. The narrator may be as florid as it likes about *the how*;
> it can never lie about *the what*, or about *the when*.

Both halves of that are deliberate reversals of the design this project continues, in which the model
holds full adjudication discretion over a world that only ever stores *now*.

## Status

**0.3.0.** The base is the predecessor's engine plus four pieces of generic mechanism that were built
for it and offered back to it:

- **Atomicity** — `withTransaction()` wired into the multi-write operations that were running
  non-atomically.
- **Declarative constraints** — resources can be declared `bounded` or `monotonic`, and the store
  enforces it rather than trusting every caller. `resolve_only` — every direct write rejected, so a
  value can move only through an adjudicating call — joined them alongside the resolve protocol, and
  is enforced by a trigger rather than by a checker anyone has to remember to call; see
  [docs/DESIGN.md](docs/DESIGN.md) §5.2a.
- **Conserved resource sets** — a set of resources can be declared conserved, with an atomic transfer
  that never silently clamps.
- **On-expiry consequences** — scheduled events and timers can carry a consequence that actually
  lands when they expire, rather than expiring into nothing.

0.1.1 added the packaging half of that: importing the library starts nothing, the database resolves
to the consuming application rather than into `node_modules`, and a consumer can bring up its own
tables through the migration hook below. 0.3.0 adds the consuming half — the entity/property spine is
exported as library functions, so a consumer that deletes its own vendored copy has something to
import rather than a server to make tool calls into.

The timeline that gives this project its reason to exist — interval-versioned facts, `replay(t)`,
irreversibility, timeline export, `changes_within` — is built, and every write of world state appends
to it in the same transaction, through generated triggers rather than edited write sites.

Three library additions (2026-12-20) serve callers whose units have duration, none of them a decision
the engine makes: `factIntervalsOpenedBy({ gameId, eventId })` says which fact intervals an event
opened, as they stand now; a resolution may name an `audience` (entity ids the caller chose, recorded
with the event and interpreted by nobody) and `changesWithin({ gameId, t0, t1, audienceIncludes })`
may be scoped to the events whose audience includes one entity; and `ratedWrites({ gameId, elapsed,
unit, decimals, resources })` is a helper inside a mechanic's `adjudicate` that moves numbers at the
caller's rates, clamped to their declared bounds. See DESIGN.md §5.6 and §8.

Positions within a location (2026-12-20, DESIGN.md §5.7): `createSpot({ gameId, locationId,
anchorItemId?, capacity?, way? })` (or a `create` leg with `entityKind: "spot"`); a character stands on
one through `characters.spot_id` with the ordinary `set`; `spotsAt({ gameId, t, locationId?,
anchorItemId? })` and `occupantsAlongWay({ gameId, t, spotId })` return rows (spots with their
occupants; the spots one passes over to reach one, ordered by step, the target last) and never say
blocked or full; and `returnHeldItems({ gameId, t, holderId, locationId, keep })` returns the `set`
changes that put a holder's things down at a location.

Sizes (2026-12-21, DESIGN.md §5.8): `createExtent({ gameId, subjectId, width, depth, height?, onId?, x?,
y?, topHeight? })` (or a `create` leg with `entityKind: "extent"`) registers what a location, item, spot
or character measures: a footprint, a height, where it stands on what it is on (`onId`, `x`, `y`), and
the height of the surface its top offers. `extentsOn({ gameId, t, onId })` lists what stands on
something at `t`; `fitsOn({ gameId, t, regionId, width, depth, height?, x?, y?, except? })` says whether
a box of that size fits there among what is already standing, where it would go, and what it would
touch. Axis-aligned boxes on a plane, no rotation; nothing is refused for not fitting.

Saving a world and putting it back (2026-12-21): `saveDatabase()` returns the bytes of everything the
engine holds (every table, the timeline, the clock), and `loadDatabase(bytes)` makes the engine hold
exactly that, replacing what it had and bringing the schema up to date, so a world restored and then run
gives what the original would have. For a caller whose units follow one another across processes
(a day after a day, with the database in memory). The bytes are a copy; the caller keeps them.

Turns decided outside the engine (2027-01-01, DESIGN.md §5.9): when a world's rules run somewhere
else, as a function from a saved state and an input to a new state and some text, the engine can own
what happened without holding the rules. `openExternalRecord`, `commitExternalTurn` (one resolve per
position: the same turn id again returns the first result, another is refused),
`attachToExternalEntry`, `recordExternalImprovised`, `takeBackExternalTurn`, `externalHead`,
`externalEntries`, `externalCheckpointBytes` and `replayExternalRecord` (give it your resolver; it
returns the rows where it differed). Checkpoints are opaque bytes that nothing here reads. Each is
also a tool, except replay, which needs your resolver.

```ts
const head = externalHead(gameId);
const saved = externalCheckpointBytes({ gameId, checkpoint: head.checkpoint });
const result = myResolver(saved, command); // yours, and unknown to the engine
commitExternalTurn({ gameId, turnId, after: head.entryId, from: head.checkpoint,
  input, command, to: result.checkpoint, text: result.text });
```

**There is one versioning substrate, and it is the timeline.** A resource's value is a constrained
numeric fact: declared constraints (`bounded`, `monotonic`, conserved sets, `irreversible`) are
checked at a single choke point, and "what did this value used to be" is answered by the fact
intervals rather than by a history table beside them. The former `resource_history` and
`relationship_history` tables no longer accept writes. See [docs/DESIGN.md](docs/DESIGN.md), which is
the authority, §5.4 for that decision and §11 for the order the rest lands in.

For a map of how the pieces fit — system context, containers and components, and the test that
enforces each boundary — see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Running it, and depending on it

These are two different things, and the package keeps them apart.

**As an application** — `run-dmcp` (or `node dist/bin/run-dmcp.js`) serves MCP over stdio and the web
UI alongside it. `DMCP_HTTP_PORT` moves the web UI; `DMCP_NO_HTTP=1` turns it off entirely, which is
what a host that spawns this as a subprocess wants: a referee has no use for an admin page, and a
server it cannot close squats a port.

**As a dependency** — importing the package starts nothing. No listener, no database file, no work at
all: the entry point is exports, and the application lives behind `bin`. A consumer decides when the
schema comes up, where the database lives, and whether anything listens.

**The package root is the core, and the tabletop surface is a layer above it.** Dice, combat,
abilities, status effects, random tables and quests are genuinely game-shaped — an optional
dependency, not part of the engine (see [docs/DESIGN.md](docs/DESIGN.md) §8).

**Mechanism and assembly are separate entries, and importing one never loads the other** (since
0.4.0). Four specifiers, two layers by two kinds:

| | mechanism — functions, constants, types | assembly — builds a server |
|---|---|---|
| **core** | `run-dmcp` | `run-dmcp/server` → `createCoreMcpServer` |
| **+ tabletop** | `run-dmcp/rpg` | `run-dmcp/rpg/server` → `createMcpServer` |

Assembling a server means loading the MCP SDK, twenty-three register modules (thirty-one with the
tabletop layer) and, for the full assembly, the web UI. Wanting `createGame` or `LIMITS` does not,
and until 0.4.0 both entries charged for it anyway: the core entry cost 97.4ms per process cold and costs 47.0ms now, which is
below the MCP SDK's own 55.0ms, because without the assembly it no longer loads the SDK at all.

A consumer that *does* build a server loads the SDK regardless, so it saves less than that
difference suggests — measured with the SDK warm, importing both entries, 67.4ms → 38.0ms, about
29ms per process. The functions did not change; their specifiers did.

```ts
import { initializeSchema, type SchemaMigration } from "run-dmcp";
import { createMcpServer } from "run-dmcp/rpg/server";

const migrations: SchemaMigration[] = [
  {
    name: "my-tables",
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS my_table (id TEXT PRIMARY KEY)`);
      try {
        db.exec(`ALTER TABLE my_table ADD COLUMN added_later TEXT`);
      } catch {
        // Already added -- migrations run on every startup, so they must be idempotent.
      }
    },
  },
];

initializeSchema({ migrations });   // engine tables first, then yours, one pass, one database
const server = createMcpServer();   // built, not started -- connect it to a transport yourself
```

The hook is a parameter rather than a global `register()` because a parameter cannot be registered
too late to run. There is no framework behind it: no version table, no record of what already ran, no
down-migrations. Every migration runs on every startup, exactly like the engine's own DDL — which is
what forces them to be idempotent, and it is tested against an existing database, not just a fresh
one.

The database lands in the consuming application: `DMCP_DB_PATH` if set, else an existing
`~/.local/share/dmcp`, else `./data/games.db` relative to the working directory. Never inside the
installed package.

**The spine is importable, not only callable over a transport.** Games, locations, characters,
factions, relationships, resources, secrets, items, notes, tags, time and timers are library
functions first and MCP tools second, so a consumer reads and writes its own world directly and only
serves the tools it actually wants an LLM to reach. That includes the constrained-write choke point:
a number that moves through `updateResourceValue` is checked against its declared constraints and its
history is `facts`, queryable with `valueHistory`.

```ts
import { createGame, createResource, updateResourceValue, valueHistory } from "run-dmcp";

const game = createGame({ name: "The Granary", setting: "…", style: "…" });
const grain = createResource({ gameId: game.id, ownerType: "game", name: "grain", value: 100 });

updateResourceValue({ resourceId: grain.id, mode: "delta", value: -30, reason: "the winter ration" });
valueHistory(grain.id, "value"); // → the transitions, with the reason each one carried
```

The annotations, input limits, error envelope and logger the engine's own tools are built from are
exported too (`ANNOTATIONS`, `LIMITS`, `errors`, `createLogger`), so a consumer's own tools can
refuse and bound the way these do instead of re-implementing it.

## Provenance

This continues [DMCP](https://github.com/shawnrushefsky/dmcp) by Shawn Rushefsky (MIT), whose last
commit was 2026-01-06. This repository carries its full history rather than a squashed root: the
first commit here is his, from 2025-12-30.

It is **not** a GitHub fork, deliberately — a repository inside another's fork network is discoverable
only as "a fork of" and cannot own its issue tracker. The four offers listed above were opened as pull
requests against the original ([#6](https://github.com/shawnrushefsky/dmcp/pull/6)–[#9](https://github.com/shawnrushefsky/dmcp/pull/9))
and withdrawn on 2026-08-18 after seven months without a maintainer response; they are merged here
instead. Their diffs remain readable upstream at `refs/pull/6..9/head`.

MIT, and his copyright notice travels with the code. See [LICENSE](LICENSE).

## The one rule that shapes everything else

This engine serves more than one piece of interactive fiction. Two consumers were in the room when it
was designed, chosen to be unlike each other: one whose world advances a turn at a time and has a
player making uncertain decisions, and one with no player at all, whose units have *duration* and are
entirely known in advance.

Neither may become the reason the engine exists. That intention does not survive as a rule people
remember, so it is a test: `src/__tests__/engineVocabulary.test.ts` fails CI when a specific
consumer's language appears anywhere in the engine. Fixtures use grain, treasury and population — a
throwaway vocabulary for exercising mechanism, never a starter set.

**Core membership is "generic, with at least one real caller"** — not "needed by every consumer", and
not "sounds general". Nothing enters the core against an imagined client.

## Development

```bash
npm ci
cd client && npm ci && cd ..

npm run lint          # eslint
npm run typecheck     # tsc --noEmit
npm run test:run      # vitest, one shot
npm run build         # tsc + client build

npm run dev           # tsx src/bin/run-dmcp.ts
```

CI runs lint, typecheck, tests and build on every push, for both the server and the client.

Local MCP inspection: `npx @modelcontextprotocol/inspector node dist/bin/run-dmcp.js`

## License

MIT — see [LICENSE](LICENSE).
