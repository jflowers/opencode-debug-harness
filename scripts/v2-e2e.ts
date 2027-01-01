// End-to-end check of the published package under a real OpenCode v2 binary.
//
//   bun scripts/v2-e2e.ts <opencode-v2-binary> <package-tarball>
//
// Installs the tarball (what npm would publish) into a fresh directory and
// runs `opencode run` in an isolated HOME/XDG world, in a git repo with an
// off-by-one bug, against a scripted OpenAI-compatible mock model. The model
// drives one whole investigation through v2's own tools and the plugin's:
//
//   1. before debug_open the plugin is inert: a write goes through, the shell
//      gets no harness variables and no request carries the header;
//   2. debug_open locks the repro; v2's write is then blocked, and so is a
//      `git reset` through v2's shell tool;
//   3. inside an experiment the write is allowed, the shell sees the
//      investigation and experiment ids, and debug_experiment_end resets;
//   4. debug_conclude fixed runs the toggle proof and leaves the fix applied.
//
// It also checks that v2 offers the debug_* tools directly, lists the bundled
// debug-loop skill, runs the bundled debugger agent's prompt under a user's
// partial `debugger` entry, and puts the per-turn header in each request only
// while the investigation is open. (`opencode run` doesn't dispatch slash
// commands, so /debug is covered by the unit tests.)
// Exits non-zero, naming what failed, on any mismatch.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const [binArg, tarballArg] = process.argv.slice(2)
if (!binArg || !tarballArg) {
  console.error("usage: bun scripts/v2-e2e.ts <opencode-v2-binary> <package-tarball>")
  process.exit(2)
}
const bin = resolve(binArg)
const tarball = resolve(tarballArg)

const TOOLS = [
  "debug_open",
  "debug_attach",
  "debug_refine_repro",
  "debug_hypothesize",
  "debug_hypothesis_note",
  "debug_experiment_start",
  "debug_run",
  "debug_experiment_end",
  "debug_experiment_abort",
  "debug_reset",
  "debug_rebaseline",
  "debug_conclude",
  "debug_status",
  "debug_close",
]

const BUGGY = `export function total(items: number[]): number {
  let sum = 0
  for (let i = 1; i < items.length; i++) sum += items[i]!
  return sum
}
`
const FIXED = BUGGY.replace("let i = 1", "let i = 0")
const CHECK = `import { total } from "./src/total"
const got = total([1, 2, 3])
if (got !== 6) {
  console.error(\`AssertionError: total([1,2,3]) expected 6, got \${got}\`)
  process.exit(1)
}
console.log("ok")
`

const failures: string[] = []
function check(ok: unknown, what: string) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`)
  if (!ok) failures.push(what)
}

async function run(cmd: string[], opts: { cwd: string; env: Record<string, string>; timeoutMs: number }) {
  const proc = Bun.spawn(cmd, { cwd: opts.cwd, env: opts.env, stdout: "pipe", stderr: "pipe" })
  const timer = setTimeout(() => proc.kill("SIGKILL"), opts.timeoutMs)
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  clearTimeout(timer)
  return { code, out: out + err }
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "debug-harness-v2-e2e-")))
const home = join(root, "home")
const work = join(root, "work")
const install = join(root, "install")
for (const d of [home, work, install]) mkdirSync(d, { recursive: true })
const env: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: home,
  XDG_CONFIG_HOME: join(home, ".config"),
  XDG_DATA_HOME: join(home, ".local", "share"),
  XDG_CACHE_HOME: join(home, ".cache"),
  XDG_STATE_HOME: join(home, ".local", "state"),
  GIT_AUTHOR_NAME: "e2e",
  GIT_AUTHOR_EMAIL: "e2e@example.invalid",
  GIT_COMMITTER_NAME: "e2e",
  GIT_COMMITTER_EMAIL: "e2e@example.invalid",
}

/** One scripted model turn: the tool call to make, and what to check in its result. */
type Step = { tool: string; args: object; expect: (result: string, total: string) => void }

const HEADER = "[debug-harness] Investigation"

try {
  // The package as npm would install it, with its own dependencies.
  writeFileSync(join(install, "package.json"), JSON.stringify({ name: "e2e-install", private: true }))
  const npm = await run(["npm", "install", "--ignore-scripts", "--no-audit", "--no-fund", tarball], {
    cwd: install,
    env: { ...env, HOME: process.env.HOME ?? home },
    timeoutMs: 300_000,
  })
  if (npm.code !== 0) throw new Error(`npm install failed:\n${npm.out}`)
  const pkgDir = join(install, "node_modules", "opencode-debug-harness")

  const mod = (await import(join(pkgDir, "src", "index.ts"))).default
  check(
    typeof mod.server === "function" && typeof mod.setup === "function" && mod.id === "debug-harness",
    "the installed package exports id, setup() and server()",
  )

  // The repo under investigation.
  mkdirSync(join(work, "src"))
  writeFileSync(join(work, "src", "total.ts"), BUGGY)
  writeFileSync(join(work, "check.ts"), CHECK)
  writeFileSync(join(work, ".gitignore"), "opencode.json\nnotes.txt\n")
  await run(["git", "init", "-q", "-b", "main"], { cwd: work, env, timeoutMs: 30_000 })
  await run(["git", "add", "-A"], { cwd: work, env, timeoutMs: 30_000 })
  await run(["git", "commit", "-q", "-m", "init"], { cwd: work, env, timeoutMs: 30_000 })

  const steps: Step[] = [
    {
      tool: "write",
      args: { path: "notes.txt", content: "before the investigation\n" },
      expect: (r) => check(/success/i.test(r) && readFileSync(join(work, "notes.txt"), "utf8").includes("before"), "before debug_open, v2's write goes through"),
    },
    {
      tool: "shell",
      args: { command: 'echo "inv=[$DEBUG_HARNESS_INVESTIGATION]"' },
      expect: (r) => check(r.includes("inv=[]"), "before debug_open, the shell gets no harness variables"),
    },
    {
      tool: "debug_open",
      args: { symptom: "total() drops the first item", repro: { cmd: "bun check.ts", failSignature: "AssertionError" } },
      expect: (r) => check(r.includes("Opened"), "debug_open opens an investigation under v2"),
    },
    {
      tool: "write",
      args: { path: "src/total.ts", content: FIXED },
      expect: (r, total) => {
        check(r.includes("Edits are blocked"), "after debug_open, v2's write is blocked with the harness's reason")
        check(total === BUGGY, "the blocked write left the file alone")
      },
    },
    {
      tool: "shell",
      args: { command: "git reset --hard" },
      expect: (r) => check(r.includes("git history"), "a git reset through v2's shell tool is blocked"),
    },
    {
      tool: "debug_hypothesize",
      args: {
        statement: "the loop starts at index 1",
        mechanism: "the first item is never added to the sum",
        prediction: { intervention: "start the loop at 0", expect: "green" },
        falsifier: "starting at 0 stays red",
      },
      expect: (r) => check(r.includes("Recorded h1"), "debug_hypothesize records h1"),
    },
    {
      tool: "debug_experiment_start",
      args: { hypothesis_id: "h1", kind: "intervention", scope: ["src/total.ts"] },
      expect: (r) => check(r.includes("Experiment e1 open"), "debug_experiment_start opens e1"),
    },
    {
      tool: "write",
      args: { path: "src/total.ts", content: FIXED },
      expect: (_r, total) => check(total === FIXED, "inside the experiment, v2's write goes through"),
    },
    {
      tool: "shell",
      args: { command: 'echo "inv=[$DEBUG_HARNESS_INVESTIGATION] exp=[$DEBUG_HARNESS_EXPERIMENT]"' },
      expect: (r) => check(/inv=\[\S+\] exp=\[e1\]/.test(r), "inside the experiment, the shell gets the investigation and experiment ids"),
    },
    {
      tool: "debug_experiment_end",
      args: { interpretation: "starting at 0 made the repro pass" },
      expect: (r, total) => {
        check(/SUPPORTED/.test(r) && r.includes("Reset verified"), "debug_experiment_end records the verdict and verifies the reset")
        check(total === BUGGY, "debug_experiment_end reset the tree to the baseline")
      },
    },
    {
      tool: "debug_conclude",
      args: { kind: "fixed", summary: "the loop skipped the first item", root_cause: "loop starts at 1", hypothesis_ids: ["h1"], fix_experiment: "e1" },
      expect: (r, total) => {
        check(r.includes("FIXED") && r.includes("| 4 fix reapplied | green | green | ✓ |"), "debug_conclude fixed runs the toggle proof")
        check(total === FIXED, "the fix is left applied")
      },
    },
  ]

  // The scripted model. Title requests carry no tools; agent requests do.
  const requests: any[] = []
  // src/total.ts as it was when each agent request came in.
  const totals: string[] = []
  const sse = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({ id: "chatcmpl-mock", object: "chat.completion.chunk", created: 0, model: "mock-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const toolCall = (id: string, name: string, args: object) =>
    sse({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, null) +
    sse({}, "tool_calls")
  const text = (content: string) => sse({ role: "assistant", content }, null) + sse({}, "stop")
  const lastToolResult = (r: any): string => {
    const m = (r?.messages ?? []).filter((m: any) => m.role === "tool").at(-1)
    return m ? (typeof m.content === "string" ? m.content : JSON.stringify(m.content)) : ""
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.json().catch(() => ({}))
      let out: string
      if (!Array.isArray(body.tools) || body.tools.length === 0) out = text("e2e session")
      else {
        requests.push(body)
        totals.push(readFileSync(join(work, "src", "total.ts"), "utf8"))
        const step = steps[requests.length - 1]
        out = step ? toolCall(`call_${requests.length}`, step.tool, step.args) : text("done")
      }
      return new Response(out + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
    },
  })

  writeFileSync(
    join(work, "opencode.json"),
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        plugins: [pkgDir],
        providers: {
          mock: {
            name: "Mock",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: "mock-key" },
            models: { "mock-model": { name: "Mock Model" } },
          },
        },
        agent: {
          build: { name: "Build", description: "e2e", mode: "primary", model: "mock/mock-model", system: "You are a build agent." },
          debugger: { model: "mock/mock-model" },
        },
      },
      null,
      2,
    ),
  )

  const version = await run([bin, "--version"], { cwd: work, env, timeoutMs: 30_000 })
  console.log(`opencode ${version.out.trim()}`)
  check(/^opencode v?2\./.test(version.out.trim()), "the binary is OpenCode v2")

  // The bundled agent, under the user's own partial `debugger` entry.
  const result = await run([bin, "run", "--standalone", "--auto", "--agent", "debugger", "total() is wrong; find out why."], {
    cwd: work,
    env,
    timeoutMs: 300_000,
  })
  server.stop(true)
  check(result.code === 0, `opencode run exited 0 (got ${result.code})`)
  if (result.code !== 0) console.log(result.out)

  check(requests.length === steps.length + 1, `the model got ${steps.length + 1} agent requests (got ${requests.length})`)
  const first = requests[0] ?? {}
  const toolNames = (first.tools ?? []).map((t: any) => t.function?.name)
  for (const name of TOOLS) check(toolNames.includes(name), `v2 offers ${name} as a direct tool`)
  const system = JSON.stringify((first.messages ?? []).filter((m: any) => m.role === "system"))
  check(system.includes("You are a debugger."), "the run used the bundled debugger agent's prompt")
  check(system.includes("debug-loop"), "v2 lists the bundled debug-loop skill")

  // Inert until debug_open: no header in the requests before it returned,
  // the header in every request while the investigation is open, and none
  // once debug_conclude has closed it.
  const openAt = steps.findIndex((s) => s.tool === "debug_open")
  const hasHeader = (i: number) => JSON.stringify(requests[i]?.messages ?? []).includes(HEADER)
  for (let i = 0; i <= openAt; i++) check(!hasHeader(i), `request ${i + 1} (before debug_open returned) carries no harness header`)
  for (let i = openAt + 1; i < steps.length; i++) check(hasHeader(i), `request ${i + 1} (investigation open) carries the harness header`)
  check(!hasHeader(steps.length), `request ${steps.length + 1} (after debug_conclude) carries no harness header`)

  // Each step's result, as the model saw it in the next request.
  steps.forEach((step, i) => {
    const r = lastToolResult(requests[i + 1])
    try {
      step.expect(r, totals[i + 1] ?? "")
    } catch (err) {
      check(false, `step ${i + 1} (${step.tool}): ${String(err)}`)
    }
  })

  if (failures.length > 0) steps.forEach((s, i) => console.log(`--- ${i + 1} ${s.tool}:\n${lastToolResult(requests[i + 1]).slice(0, 1500)}`))
} catch (err) {
  check(false, `e2e run: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
} finally {
  if (!process.env.KEEP_E2E_ROOT) rmSync(root, { recursive: true, force: true })
  else console.log(`kept ${root}`)
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log("\nall v2 checks passed")
