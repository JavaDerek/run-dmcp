import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ANNOTATIONS } from "../utils/tool-annotations.js";
import { validatedSchemas } from "../utils/validation.js";
import { createLogger } from "../utils/logger.js";
import { errors, formatErrorResponse } from "../utils/errors.js";
import { ConstraintViolationError } from "../timeline/registry.js";
import { ResolveProtocolError, type Resolver } from "../timeline/resolve.js";

const log = createLogger("resolve");

/**
 * The MCP surface for the resolve protocol (design §5.2a, issue #10) --
 * `resolve` and `list_mechanics`. Registered ONLY when a caller supplies a
 * non-empty `mechanics` array to `createCoreMcpServer` (src/mcp-server.ts): an
 * engine with no mechanics has no resolve surface, and that is the correct
 * shape rather than a resolve tool that could only ever answer
 * "unknown-mechanic" and a list_mechanics that could only ever answer `[]`.
 * This keeps injection at construction -- there is still no global resolver
 * anywhere in this codebase, only the one `Resolver` instance a caller built
 * and handed in, closed over by the two tool handlers below.
 */
export function registerResolveTools(server: McpServer, resolver: Resolver) {
  server.registerTool(
    "resolve",
    {
      description:
        "Propose a resolution to a registered mechanic and get back its outcome. The engine enforces the " +
        "PROTOCOL -- resolution happens before narration, writes go through the audited path, declared " +
        "expectations are checked before dispatch -- without knowing what the mechanic itself means. " +
        "Refuses (no window opens, nothing is written) for an unknown mechanic, a game with no timeline " +
        "clock, or a declared expectation that does not hold at the game's current t -- the last of these " +
        "carries one hop of causality per contradicted expectation, so a caller can tell whether the fact " +
        "is wrong or the claim is. A constraint violated mid-adjudication (bounded, monotonic, conserved, " +
        "resolve_only, improvisable, irreversible) rolls back every change in the resolution and records no event; " +
        "the refusal names its constraintKind, and an improvisable refusal its rule (not-improvisable, " +
        "undeclared-tier, over-cap, confirmation-required).",
      inputSchema: {
        gameId: z.string().max(100).describe("The game ID"),
        mechanic: z.string().min(1).max(200).describe("The name of a mechanic registered with this resolver"),
        parameters: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Opaque to the engine -- handed to the mechanic verbatim, never inspected here"),
        expects: z
          .array(
            z.object({
              entityId: z.string().max(100).describe("The entity this expectation is about"),
              key: z.string().max(200).describe("The fact key this expectation is about"),
              value: z
                .union([validatedSchemas.token, z.number()])
                .describe("The value this proposal declares it depends on"),
            })
          )
          .optional()
          .describe(
            "Facts this proposal declares it depends on, verified BEFORE the mechanic is dispatched. A caller's " +
              "own declared precondition -- the engine only reports whether it holds, never why it should."
          ),
        actor: z
          .string()
          .max(100)
          .optional()
          .describe(
            "The entity proposing. If the game has declared a turn order, a proposal from anyone not due at the " +
              "current t is refused (out-of-turn) before the mechanic runs. Omit for the world's own mechanics."
          ),
        audience: z
          .array(z.string().max(100))
          .max(10000)
          .optional()
          .describe(
            "Entity ids of this game that YOU choose as the audience of this resolution's event -- recorded with it, " +
              "never interpreted: the engine holds no rule for who perceives what. Refused if any id is not an entity " +
              "of this game. Omit to record none; an empty list records 'nobody'."
          ),
      },
      annotations: ANNOTATIONS.UPDATE,
    },
    async ({ gameId, mechanic, parameters, expects, actor, audience }) => {
      try {
        const outcome = resolver.resolve({ gameId, mechanic, parameters, expects, actor, audience });
        return { content: [{ type: "text", text: JSON.stringify(outcome, null, 2) }] };
      } catch (error) {
        if (error instanceof ResolveProtocolError) {
          log.error("resolve refused", { gameId, mechanic, reason: error.reason, error: error.message });
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    error: error.message,
                    reason: error.reason,
                    contradictions: error.contradictions ?? undefined,
                  },
                  null,
                  2
                ),
              },
            ],
            isError: true,
          };
        }
        if (error instanceof ConstraintViolationError) {
          log.error("resolve rolled back", {
            gameId,
            mechanic,
            constraintKind: error.constraintKind,
            error: error.message,
          });
          // Which member of the family refused, and -- for 'improvisable' --
          // which of its rules and the numbers it compared, as data beside the
          // sentence, so a client switches on a token instead of reading prose
          // back (hard rule 4).
          const refusal = {
            ...errors.constraintViolation(error.resourceId, error.message),
            constraintKind: error.constraintKind,
            ...(error.improvisation ? { improvisation: error.improvisation } : {}),
          };
          return formatErrorResponse(refusal);
        }
        log.error("resolve failed", { gameId, mechanic, error: (error as Error).message });
        return {
          content: [{ type: "text", text: JSON.stringify({ error: (error as Error).message }) }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "list_mechanics",
    {
      description:
        "List every mechanic name registered with this resolver. The engine holds these names; it never " +
        "reads meaning into them -- they are exactly what a caller handed to createCoreMcpServer's mechanics option.",
      inputSchema: {},
      annotations: ANNOTATIONS.READ_ONLY,
    },
    async () => {
      try {
        return { content: [{ type: "text", text: JSON.stringify(resolver.mechanics(), null, 2) }] };
      } catch (error) {
        log.error("list_mechanics failed", { error: (error as Error).message });
        return {
          content: [{ type: "text", text: JSON.stringify({ error: (error as Error).message }) }],
          isError: true,
        };
      }
    }
  );
}
