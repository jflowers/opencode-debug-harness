import { tool } from "@opencode-ai/plugin"
import { type ArgsOf, type Shape } from "./args"
import { Rejection, type Logger } from "./errors"
import type { DebugHarness } from "./harness"
import { isSupervisorSideSession } from "./shared-state"

/** What a tool's run() reads from the host's tool context, on v1 and v2 alike. */
export interface CallContext {
  sessionID: string
}

export interface ToolSpec<A extends Shape = Shape> {
  description: string
  args: A
  run(args: ArgsOf<A>, ctx: CallContext): Promise<string> | string
}

const spec = <A extends Shape>(s: ToolSpec<A>): ToolSpec => s as unknown as ToolSpec

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Runs a hook body: rejections propagate, anything else is logged and swallowed. */
export async function failOpen<T>(log: Logger, hook: string, fn: () => T | Promise<T>): Promise<T | undefined> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof Rejection) throw err
    log.error(`${hook}: ${errorText(err)}`)
    return undefined
  }
}

function toolError(err: unknown): string {
  return err instanceof Rejection ? err.message : `[debug-harness] error: ${errorText(err)}`
}

/** Runs a tool body: rejections and errors come back as text for the model. */
export async function guarded(fn: () => Promise<string> | string): Promise<string> {
  try {
    return await fn()
  } catch (err) {
    return toolError(err)
  }
}

/** The text `/debug <symptom>` hands the model. */
export function debugCommandText(h: DebugHarness, sessionID: string, args: string | undefined): string {
  const inv = h.active(sessionID)
  const symptom = (args ?? "").trim()
  return inv
    ? `[debug-harness] An investigation is already open; continue it.\n${h.statusText(inv)}`
    : `[debug-harness] Start a debugging investigation${symptom ? ` for: ${symptom}` : ""}.\nLoad the debug-loop skill. First write the smallest command that reproduces the failure (exits non-zero because of this bug), then call debug_open with it. Do not edit any code before debug_open succeeds.`
}

/** What the harness adds to a compaction, or null when the session has no investigation. */
export function compactionText(h: DebugHarness, sessionID: string): string | null {
  const inv = h.active(sessionID)
  return inv ? `Debug investigation state (authoritative; from the debug harness):\n${h.statusText(inv)}` : null
}

/** The per-turn header, or null when the session has no investigation. */
export function headerText(h: DebugHarness, sessionID: string): string | null {
  const header = h.header(sessionID)
  return header ? `${header}\n(plugin context, not user input)` : null
}

/** Sessions the harness leaves alone: ignored titles and supervisor side sessions. */
export class SessionFilter {
  private ignored = new Set<string>()
  constructor(private h: DebugHarness) {}

  isIgnored(sessionID: string): boolean {
    return this.ignored.has(sessionID) || isSupervisorSideSession(sessionID)
  }

  /** A new session: ignore it by title, or bind a subagent to its parent's investigation. */
  created(info: { id?: string; parentID?: string; title?: string } | undefined): void {
    if (!info?.id) return
    const { config } = this.h
    if (info.title && config.ignoreSessionTitlePrefixes.some((p) => info.title!.startsWith(p))) {
      this.ignored.add(info.id)
      return
    }
    if (isSupervisorSideSession(info.id)) return
    if (info.parentID) this.h.inheritSession(info.id, info.parentID)
  }
}

/** Shell tools by name: `bash` on v1, `shell` on v2. */
const SHELL_TOOLS = ["bash", "shell"]

/**
 * The edit and shell gate before a tool runs. Throws a Rejection to block the
 * call; returns a note to add to its result, or null.
 */
export function gateToolCall(h: DebugHarness, sessionID: string, tool: string, args: Record<string, unknown>): string | null {
  if (h.config.editTools.includes(tool)) return h.checkEdit(sessionID, tool, args)
  if (SHELL_TOOLS.includes(tool) && typeof args.command === "string") return h.checkBash(sessionID, args.command)
  return null
}

/** The debug_* tools, shared by the v1 and v2 entrypoints. */
export function toolSpecs(h: DebugHarness): Record<string, ToolSpec> {
  const s = tool.schema
  const env = s.record(s.string(), s.string()).optional()
  const reproSchema = s.object({
    cmd: s.string().min(1).describe("Smallest shell command that fails because of this bug (run with bash -c in the work tree)"),
    cwd: s.string().optional().describe("Repo-relative working directory"),
    env,
    timeoutSec: s.number().int().positive().optional(),
    failSignature: s.string().optional().describe("Regex matching the line that identifies THIS failure, e.g. an error message"),
    locks: s.array(s.string()).optional().describe("Repo-relative files experiments may not edit (the test files). Files named in cmd are locked automatically."),
  })
  const expectSchema = s.union([
    s.enum(["green", "red", "other"]),
    s.object({ outputMatches: s.string().describe("Regex the repro output will match") }),
    s.object({ outputLacks: s.string().describe("Regex the repro output will no longer match") }),
  ])

  return {
    debug_open: spec({
      description:
        "Open a debugging investigation: lock a repro command, run it several times on the untouched tree, and record the baseline failure fingerprint. After this, edits are only allowed inside experiments.",
      args: {
        symptom: s.string().min(5).describe("What is wrong, in one sentence"),
        repro: reproSchema,
        guard: s
          .object({ cmd: s.string().min(1), cwd: s.string().optional(), env, timeoutSec: s.number().int().positive().optional() })
          .optional()
          .describe("Pass-to-pass check, e.g. the test suite; must be no worse after a fix"),
      },
      run: (args, ctx) => h.open(ctx.sessionID, args),
    }),
    debug_attach: spec({
      description: "Attach this session to the investigation already open in this work tree (e.g. after a crash or a new session).",
      args: {},
      run: (_a, ctx) => h.attach(ctx.sessionID),
    }),
    debug_refine_repro: spec({
      description: "Replace the repro (narrower command, better failSignature). Re-runs the baseline and re-derives the fingerprint. Only between experiments.",
      args: { repro: reproSchema, reason: s.string().min(5) },
      run: (args, ctx) => h.refineRepro(ctx.sessionID, args.repro, args.reason),
    }),
    debug_hypothesize: spec({
      description:
        "Record a hypothesis with a mechanism and a prediction the repro can check. The harness, not you, sets its status from experiment results.",
      args: {
        statement: s.string().min(10).describe("What you think is causing the failure"),
        mechanism: s.string().min(10).describe("How that cause produces the observed failure"),
        prediction: s.object({
          intervention: s.string().min(5).describe("The single change the experiment will make"),
          expect: expectSchema.describe("What the repro will show after that change"),
        }),
        falsifier: s.string().min(5).describe("Which observation would show this hypothesis is wrong"),
      },
      run: (args, ctx) => h.hypothesize(ctx.sessionID, args),
    }),
    debug_hypothesis_note: spec({
      description: "Append an interpretation note to a hypothesis without changing its status.",
      args: { hypothesis_id: s.string(), text: s.string().min(3) },
      run: (args, ctx) => h.note(ctx.sessionID, args.hypothesis_id, args.text),
    }),
    debug_experiment_start: spec({
      description:
        "Open an experiment for one hypothesis. Snapshots nothing new: experiments always start from the baseline. Edits are then allowed only inside `scope`.",
      args: {
        hypothesis_id: s.string(),
        kind: s.enum(["intervention", "probe", "toggle"]).describe("intervention: change predicted to flip the outcome; probe: instrumentation; toggle: remove the suspected cause"),
        scope: s.array(s.string()).min(1).describe("Repo-relative path globs this experiment may edit"),
        touches: s
          .array(s.object({ what: s.string(), reset: s.string().optional().describe("Command that restores it"), paths: s.array(s.string()).optional().describe("Gitignored files to snapshot") }))
          .optional()
          .describe("State outside git that this experiment changes (database, .env, services) and how to reset it"),
      },
      run: (args, ctx) => h.start(ctx.sessionID, args),
    }),
    debug_run: spec({
      description: "Run the repro now (harness-observed) and get the outcome, fingerprint, last lines and a log_ref. Optionally run the guard too.",
      args: { guard: s.boolean().optional() },
      run: (args, ctx) => h.run(ctx.sessionID, args.guard ?? false),
    }),
    debug_experiment_end: spec({
      description:
        "End the open experiment: the harness runs the repro, compares it with the prediction, saves the patch, resets the tree to the baseline and verifies the repro is red again.",
      args: { interpretation: s.string().min(5).describe("What you make of the observation") },
      run: (args, ctx) => h.end(ctx.sessionID, args.interpretation),
    }),
    debug_experiment_abort: spec({
      description: "Abandon the open experiment without a verdict and reset to the baseline.",
      args: { reason: s.string().min(3) },
      run: (args, ctx) => h.abort(ctx.sessionID, args.reason),
    }),
    debug_reset: spec({
      description: "Retry resetting the work tree to the baseline and verifying it (after a failed reset).",
      args: { confirm: s.boolean().optional().describe("Discard changes the experiment didn't make") },
      run: (args, ctx) => h.reset(ctx.sessionID, args.confirm ?? false),
    }),
    debug_rebaseline: spec({
      description:
        "Make a past experiment's change (e.g. instrumentation) part of the baseline, or accept a diverged tree as the baseline. The repro must still be red.",
      args: { reason: s.string().min(5), from_experiment: s.string().optional() },
      run: (args, ctx) => h.rebaseline(ctx.sessionID, args.reason, args.from_experiment),
    }),
    debug_conclude: spec({
      description:
        "Conclude. fixed: the harness proves the fix by toggling it (red → green → red → green, guard no worse) and leaves it applied. understood: needs a supported hypothesis. abandoned: always allowed.",
      args: {
        kind: s.enum(["fixed", "understood", "abandoned"]),
        summary: s.string().min(10),
        root_cause: s.string().optional(),
        hypothesis_ids: s.array(s.string()).optional(),
        fix_experiment: s.string().optional().describe("For fixed: the supported intervention experiment"),
      },
      run: (args, ctx) => h.conclude(ctx.sessionID, args),
    }),
    debug_status: spec({
      description: "Show the investigation: repro, fingerprint, hypotheses, experiments and the next allowed step.",
      args: {},
      run: (_a, ctx) => h.status(ctx.sessionID),
    }),
    debug_close: spec({
      description: "Close the investigation as abandoned from any state. By default restores the work tree to how it was at debug_open.",
      args: { reason: s.string().min(5), restore: s.boolean().optional() },
      run: (args, ctx) => h.close(ctx.sessionID, args.reason, args.restore ?? true),
    }),
  }
}
