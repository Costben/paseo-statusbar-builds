#!/usr/bin/env node
// Applies the Kimi-native daemon series to a freshly checked-out upstream tag
// (getpaseo/paseo).
//
// One series, not a list of independent fixes: the pieces depend on each other.
// The daemon tails the Kimi session's own log to learn what goal the agent is
// working on, projects it into agent state, and holds the ACP turn open while
// that goal runs; the composer pill renders it. Nothing in that chain is
// reachable from outside the daemon, so it has to be compiled into the app.
//
//   usage / plan card / compaction / goal state
//                           ACP-side wiring: map usage_update into a
//                           usage_updated agent event (upstream
//                           getpaseo/paseo#1390), tag an ExitPlanMode approval
//                           as kind "plan" with the plan text in metadata so it
//                           renders as the full-height card, accept the
//                           "_paseo.dev/session/compaction" extension
//                           notification as a compaction marker, and carry a
//                           provider-reported goal in the agent snapshot.
//   provider hooks          ACPAgentSession gains providerHooks: an
//                           out-of-band hook for notifications ACP does not
//                           model, and a turn gate so a provider can hold a turn
//                           while it works.
//   kimi session log        packages/server/src/server/agent/providers/kimi/
//                           session-log.ts — tails the session's own
//                           `agents/main/wire.jsonl` for goal.create /
//                           goal.update / goal.clear and for real token counts.
//   kimi native bridge      the same directory's native-bridge.ts — per-session
//                           wrapper over that tailer, with the settle wait the
//                           turn hold awaits.
//   kimi subagents          the same directory's subagent-log.ts plus the
//                           session log's subagent registry: the main log
//                           announces each subagent an Agent tool call spawned,
//                           and each one's own `agents/<id>/wire.jsonl` is
//                           tailed for its transcript. Both are projected into
//                           Paseo's existing provider-subagent events, so the
//                           composer's subagent pill and detail panel work for
//                           Kimi without a single client change.
//   kimi /goal              `/goal <objective>` is rewritten into a prompt that
//                           makes the agent create and pursue the goal itself,
//                           because Kimi's goal engine is driven by the model's
//                           own goal tools, not by any API a second process can
//                           reach. Bare `/goal` and `/goal status` stay
//                           out-of-band and report from the tailed log.
//   goal pill               packages/app/src/composer/goal-pill.tsx.
//   claude goal             Claude Code reports its own goal on the SDK message
//                           stream. That frame is mapped into the same goal
//                           state, so the pill covers Claude too. The frame only
//                           arrives at the first evaluation, so the command's
//                           own `goal_status` record is read from the session
//                           transcript as well: that is what puts the pill up
//                           the moment `/goal` is set, before the turn ends.
//   kimi unstreamed turns   Kimi Code streams a turn over ACP only while one
//                           of Paseo's session/prompt requests awaits its
//                           answer. Turns it runs on its own — background-task
//                           notifications, goal continuations, cron jobs, and a
//                           prompt it queued while busy (answered at once with
//                           end_turn) — exist only in its session log. The
//                           bridge renders those turns from the log
//                           (kimi/main-turn-renderer.ts): a turn that starts
//                           while Paseo is idle opens a turn of its own, and a
//                           turn the ACP stream already delivered is left to
//                           the stream. Compaction is rendered the same way, as
//                           one settled row: the timeline is append-only, so an
//                           open marker could never be closed in place.
//   kimi queued prompts     a prompt Kimi only queued holds its foreground turn
//                           until the prompt has actually run, instead of being
//                           judged empty after a fixed grace; it fails as
//                           kimi_prompt_not_accepted only if the runtime sits
//                           idle without ever starting it. A message sent
//                           during a turn Kimi started itself is steered into
//                           Kimi's own queue rather than interrupting that turn
//                           — Kimi 2.1.1 ignores session/cancel for a turn no
//                           ACP request started, so an interrupt could not stop
//                           it anyway. Stopping such a turn closes Paseo's turn
//                           as canceled and, while Kimi runs on, opens a fresh
//                           one, so the agent never shows idle while it works.
//                           A steer that arrives while a prompt of
//                           Paseo's own is still in flight is held and sent
//                           once that turn ends, as a turn of its own: the
//                           runtime answers a second concurrent prompt with an
//                           error rather than queueing it, and replacing the
//                           turn would interrupt the work it is doing. A held
//                           message that cannot be sent is reported as an error
//                           entry in the timeline. An interrupt during a held
//                           turn reports a cancellation, not an empty turn.
//   reliability             Kimi ACP capability descriptors, log instead of
//                           silently dropping session/staged events, and flag
//                           Kimi turns that complete with no assistant output.
//   composer badges         strip redundant "Thinking " prefixes from thinking
//                           option badges. Shrinking composer pills so long
//                           labels do not evict adjacent controls landed
//                           upstream in v0.21.1 as the shared <Pill>; the check
//                           below points at it so a build cannot lose it.
//   windows-hidden-console  upstream v0.21.1 already sets windowsHide at the
//                           daemon's fork/spawn call sites, so a forked worker
//                           cannot allocate a visible console window that takes
//                           the whole daemon down when closed. The checks below
//                           guard those sites; the series no longer patches them.
//   claude window           a Claude model the manifest does not know gets its
//                           context window resolved the way Claude Code does,
//                           so a fresh session's composer meter is not empty for
//                           its whole first turn.
//
// - Idempotent: re-running on an already-patched tree is a no-op.
// - Fails loudly: if upstream moved the code this series touches, exits non-zero
//   and names the file that no longer applies. A red CI run is the signal to
//   refresh the patch (or confirm the change landed upstream).
//
// Usage: node apply-desktop-patch.mjs <sourceDir> <mac|win>

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const patchDir = resolve(here, "..", "patches");

const sourceDir = resolve(process.argv[2] ?? ".");
const platform = (process.argv[3] ?? "").toLowerCase();

if (platform !== "mac" && platform !== "win") {
  console.error("[desktop-patch] ERROR: platform must be 'mac' or 'win'");
  process.exit(1);
}

// One combined patch carrying the whole Kimi-native series: ACP usage/plan/
// compaction wiring, the reliability guards, first-class goal state, the
// daemon-hosted Kimi local server sidecar, the per-session native goal bridge,
// the native goal pill, and the Windows hidden-console fix.
//
// Applied on both platforms. The Windows-specific hunks are inert on POSIX
// (windowsHide is a no-op there) and keeping one series means the marker list
// below is the single description of what a build is supposed to contain.
const PATCHES = [
  {
    name: "v0.22.0-desktop-series",
    file: "paseo-v0220-desktop-series.patch",
    platforms: ["mac", "win"],
    marker: {
      path: "plugins/antigravity-provider/server/compaction.ts",
      needle: "export function createAntigravityCompactionObserver(",
    },
  },
];

// Post-checks. `git apply` succeeding only proves the text landed; these prove
// the code that is supposed to be there is actually there.
const MARKERS = [
  {
    // Upstream owns this mapping since #4848 (it preserves currentTurnUsage and
    // tags the turnId). The patch no longer rewrites it; the check stays so a
    // build cannot silently lose the ACP context-window reading.
    label: "ACP usage_update mapping (upstream)",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: "private handleUsageUpdate(update: UsageUpdate): void {",
  },
  {
    label: "ACP usage_update event emission (upstream)",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: 'type: "usage_updated",',
  },
  {
    label: "ACP ExitPlanMode plan metadata",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: "...(planText === undefined ? {} : { planText }),",
  },
  {
    label: "ACP compaction extension method",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: 'const COMPACTION_EXTENSION_METHOD = "_paseo.dev/session/compaction";',
  },
  {
    label: "Thinking label prefix stripper",
    path: "packages/app/src/agent-controls/labels.ts",
    needle: "function stripThinkingPrefix(",
  },
  {
    // Upstream moved the composer pill styles into the shared <Pill> in v0.21.1;
    // the shrink that keeps a long label from evicting its neighbours lives there.
    label: "Composer pill shrinkable (upstream)",
    path: "packages/app/src/components/ui/pill.tsx",
    needle: "minWidth: 0,",
  },
  {
    label: "AgentManager staged events diagnostics",
    path: "packages/server/src/server/agent/agent-manager.ts",
    needle: 'reason: "staged_events_discarded"',
  },
  {
    label: "Kimi timeline missing validation",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: 'code: explained?.code ?? "kimi_timeline_missing",',
  },
  {
    label: "Kimi turns not streamed over ACP are rendered from the session log",
    path: "packages/server/src/server/agent/providers/kimi/main-turn-renderer.ts",
    needle: "export class KimiMainTurnRenderer {",
  },
  {
    label: "Session log lines reach the turn renderer",
    path: "packages/server/src/server/agent/providers/kimi/native-bridge.ts",
    needle: "onLines: (lines) => this.renderer.consume(lines),",
  },
  {
    label: "A Kimi prompt queued while busy holds its turn until it has run",
    path: "packages/server/src/server/agent/providers/kimi/native-bridge.ts",
    needle: "async waitForSubmittedPromptSettled(signal?: AbortSignal): Promise<KimiSubmissionOutcome> {",
  },
  {
    label: "A message sent during a Kimi turn is queued instead of interrupting",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: "private async sendQueuedPrompt(",
  },
  {
    label: "A steer with a prompt still in flight is held and sent after that turn",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: "this.heldQueuedPrompts.push({ prompt, options });",
  },
  {
    label: "Stopping a Kimi turn Kimi runs on keeps the agent shown at work",
    path: "packages/server/src/server/agent/providers/kimi/main-turn-renderer.ts",
    needle: "  noteInterrupted(): void {",
  },
  {
    label: "The Kimi log directory follows KIMI_CODE_HOME, as Kimi does",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "firstNonEmpty(kimiHome, process.env.KIMI_CODE_HOME, process.env.KIMI_HOME)",
  },
  {
    label: "A Kimi poll spends one shared byte budget on every log it reads",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "export function createTickBudget(): TickBudget {",
  },
  {
    label: "A queued message the provider refuses is reported, not dropped silently",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: "Queued message was not delivered:",
  },
  {
    label: "A prompt logged before a turn was noted is not taken for its submission",
    path: "packages/server/src/server/agent/providers/kimi/main-turn-renderer.ts",
    needle: "this.knownPromptTurnIds = new Set(this.prompts.keys());",
  },
  {
    label: "Kimi compaction chat notices are dropped in favour of the compaction divider",
    path: "packages/server/src/server/agent/providers/kimi-acp-agent.ts",
    needle: "shouldDropSessionUpdate: isKimiCompactionNotice,",
  },
  {
    label: "The /compact reply is dropped like the automatic notices",
    path: "packages/server/src/server/agent/providers/kimi-acp-agent.ts",
    needle: 'text.startsWith("Context compaction started")',
  },
  {
    label: "A compaction Kimi cancelled is dropped like the notices",
    path: "packages/server/src/server/agent/providers/kimi-acp-agent.ts",
    needle: 'text.startsWith("Compaction cancelled.")',
  },
  {
    label: "A compaction Kimi refused because a turn was running is dropped",
    path: "packages/server/src/server/agent/providers/kimi-acp-agent.ts",
    needle: 'text.startsWith("Compaction is blocked by the current turn")',
  },
  {
    label: "A /compact Kimi only compacted in is not reported as an unrun prompt",
    path: "packages/server/src/server/agent/providers/kimi-acp-agent.ts",
    needle: "if (bridge.compactedSinceSubmission()) {",
  },
  {
    label: "Kimi writes one settled compaction row, never an open one",
    path: "packages/server/src/server/agent/providers/kimi/main-turn-renderer.ts",
    needle: "this.compactionTrigger = record.source === \"manual\" ? \"manual\" : \"auto\";",
  },
  {
    label: "Kimi session log polls once a second when idle",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "const IDLE_POLL_INTERVAL_MS = 1_000;",
  },
  {
    label: "ACP session mismatch recovery",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: 'reason: "session_mismatch"',
  },
  {
    label: "Kimi ACP capability descriptor",
    path: "packages/server/src/server/agent/providers/kimi-acp-agent.ts",
    needle: "export const KIMI_ACP_CAPABILITIES",
  },
  {
    label: "Generic ACP client takes capability overrides",
    path: "packages/server/src/server/agent/providers/generic-acp-agent.ts",
    needle: "...options.capabilityOverrides,",
  },
  {
    label: "ACP goal extension method",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: 'const GOAL_EXTENSION_METHOD = "_paseo.dev/session/goal";',
  },
  {
    label: "Agent snapshot carries the goal",
    path: "packages/protocol/src/messages.ts",
    needle: "goal: AgentGoalPayloadSchema.nullable().optional(),",
  },
  {
    label: "Goal status includes paused",
    path: "packages/protocol/src/messages.ts",
    needle: 'z.enum(["active", "paused", "complete", "blocked", "cleared"])',
  },
  {
    label: "AgentManager goal state event",
    path: "packages/server/src/server/agent/agent-manager.ts",
    needle: 'case "goal_updated":',
  },
  {
    label: "Goal state projected into the snapshot",
    path: "packages/server/src/server/agent/agent-projections.ts",
    needle: "payload.goal = agent.goal;",
  },
  {
    label: "ACP provider hooks",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: "export interface ACPProviderHooks",
  },
  {
    label: "Kimi session log tailer",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "export class KimiSessionLog",
  },
  {
    label: "Kimi session log goal parser",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "export function parseKimiSessionLogLines(",
  },
  {
    label: "Kimi context window read from the model config",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "export async function loadKimiModelContextWindows(",
  },
  {
    label: "Kimi usage reported with used and max together",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle:
      "this.onUsage?.({ contextWindowUsedTokens: used, contextWindowMaxTokens: max });",
  },
  {
    label: "Harness reminder envelopes stay out of the timeline",
    path: "packages/server/src/server/agent/agent-messages/envelope.ts",
    needle: "<system-reminder>[\\s\\S]*<\\/system-reminder>",
  },
  {
    label: "dsh declares the subagent transcript capability",
    path: "packages/server/src/server/agent/provider-registry.ts",
    needle: '"subagent-transcript": true',
  },
  {
    label: "ACP providers can claim a subagent's session updates",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: "onSubagentUpdate?(",
  },
  {
    label: "dsh subagent stream projected onto the subagent rail",
    path: "packages/server/src/server/agent/providers/dsh/subagents.ts",
    needle: "export class DshSubagentProjector",
  },
  {
    label: "Kimi native goal bridge",
    path: "packages/server/src/server/agent/providers/kimi/native-bridge.ts",
    needle: "export class KimiNativeBridge",
  },
  {
    label: "Kimi subagent registry in the session log",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "export interface KimiSubagentRecord",
  },
  {
    label: "Kimi subagent transcript tailer",
    path: "packages/server/src/server/agent/providers/kimi/subagent-log.ts",
    needle: "export class KimiSubagentLogTailer",
  },
  {
    label: "Kimi subagent transcript mapping",
    path: "packages/server/src/server/agent/providers/kimi/subagent-log.ts",
    needle: "export function mapKimiSubagentLogLines(",
  },
  {
    label: "Kimi subagent events reach the client",
    path: "packages/server/src/server/agent/providers/kimi/native-bridge.ts",
    needle: 'type: "provider_subagent"',
  },
  {
    label: "Kimi subagent rows carry their model, thinking effort and tokens",
    path: "packages/server/src/server/agent/providers/kimi/subagent-presentation.ts",
    needle: "export function buildKimiSubagentSubtitle(",
  },
  {
    label: "Kimi provider hooks",
    path: "packages/server/src/server/agent/providers/kimi-acp-agent.ts",
    needle: "export function createKimiProviderHooks(",
  },
  {
    label: "Kimi goal command rewritten into a prompt",
    path: "packages/server/src/server/agent/providers/kimi-acp-agent.ts",
    needle: "export function transformKimiGoalPrompt(",
  },
  {
    label: "ACP provider prompt transform hook",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: "transformPrompt?(prompt: AgentPromptInput",
  },
  {
    label: "ACP turn hold is interruptible",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: "this.turnAbort?.abort();",
  },
  {
    label: "Native goal pill",
    path: "packages/app/src/composer/goal-pill.tsx",
    needle: "export function GoalPill(",
  },
  {
    label: "Goal pill mounted in the composer",
    path: "packages/app/src/composer/index.tsx",
    needle: "<GoalPill goal={agentState.goal} provider={agentState.provider} />",
  },
  {
    label: "Native background task pill",
    path: "packages/app/src/composer/background-task-pill.tsx",
    needle: "export function BackgroundTaskPill(",
  },
  {
    label: "Background task pill mounted in the composer",
    path: "packages/app/src/composer/index.tsx",
    needle: "<BackgroundTaskPill backgroundTasks={agentState.backgroundTasks} />",
  },
  {
    label: "Snapshot normalizer carries backgroundTasks",
    path: "packages/app/src/utils/agent-snapshots.ts",
    needle: "backgroundTasks: snapshot.backgroundTasks ?? null,",
  },
  {
    label: "Directory update policy carries backgroundTasks",
    path: "packages/app/src/utils/agent-directory-update-policy.ts",
    needle: "merged = { ...merged, backgroundTasks: incoming.backgroundTasks };",
  },
  {
    // Upstream sets windowsHide at the fork site itself since v0.21.1.
    label: "plugin worker fork hides its console (upstream)",
    path: "packages/server/src/server/plugins/runtime.ts",
    needle: "windowsHide: true",
  },
  {
    label: "local speech worker fork hides its console (upstream)",
    path: "packages/server/src/server/speech/providers/local/worker-client.ts",
    needle: "windowsHide: true",
  },
  {
    label: "supervisor worker spawn hides its console",
    path: "packages/server/scripts/supervisor.ts",
    needle: "child = forkProcess(workerEntry, workerArgs, {",
  },
  {
    label: "Agent resume refuses a missing workspace directory (upstream)",
    path: "packages/server/src/server/agent/agent-manager.ts",
    needle: "await assertUsableWorkingDirectory(normalized.cwd);",
  },
  {
    label: "ACP catch-all tool calls are labelled with the tool name",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: 'snapshot.kind !== "other"',
  },
  {
    label: "CamelCase tool names keep the spelling the agent sent",
    path: "packages/protocol/src/tool-call-display.ts",
    needle: "if (/[A-Z]/.test(trimmed.slice(1))) {",
  },
  {
    label: "A turn with no output waits out the late timeline grace",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: "lateTimelineGraceMs",
  },
  {
    label: "An expired question is answered as a new prompt",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: "function buildLatePermissionAnswer(",
  },
  {
    label: "Goal pill opens a detail panel",
    path: "packages/app/src/composer/goal-pill.tsx",
    needle: "composer-goal-pill-panel",
  },
  {
    label: "A cleared goal is kept with its counters",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "function clearGoal(",
  },
  {
    label: "A terminal goal is stamped with when it ended",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "next = { ...next, endedAt: time };",
  },
  {
    label: "A session log tick shares one byte budget across every log it reads",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "export const TICK_READ_BUDGET_BYTES = 128 * 1024;",
  },
  {
    label: "A long stretch of lines is parsed in chunks that yield",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "yieldToEventLoop",
  },
  {
    label: "A goal carries the input tokens its steps read",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "function stepInputUsage(",
  },
  {
    label: "Goal detail shows the input side",
    path: "packages/app/src/composer/goal-pill.tsx",
    needle: "export function formatGoalInputUsage(",
  },
  {
    label: "Terminal output is trimmed in one pass",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: "entry.outputBytes += Buffer.byteLength(chunk, \"utf8\");",
  },
  {
    label: "A custom Claude model gets its context window up front",
    path: "packages/server/src/server/agent/providers/claude/models.ts",
    needle: "export function resolveClaudeContextWindowMaxTokens(",
  },
  {
    label: "Claude settings env is read for that window",
    path: "packages/server/src/server/agent/providers/claude/models.ts",
    needle: "export function readClaudeSettingsEnvSync(",
  },
  {
    label: "A Claude session seeds the window it resolved",
    path: "packages/server/src/server/agent/providers/claude/agent.ts",
    needle: "private resolveContextWindowMaxTokens(modelId: string | null | undefined): number | undefined {",
  },
  {
    label: "Claude's own goal drives the composer pill",
    path: "packages/server/src/server/agent/providers/claude/agent.ts",
    needle: 'message.type !== "active_goal"',
  },
  {
    label: "A goal the Claude CLI set is read from the session transcript",
    path: "packages/server/src/server/agent/providers/claude/agent.ts",
    needle: "function readClaudeTranscriptGoalStatus(historyPath: string): ClaudeTranscriptGoalStatus | null {",
  },
  {
    label: "That goal is reported before the first evaluation",
    path: "packages/server/src/server/agent/providers/claude/agent.ts",
    needle: "private async appendTranscriptGoalEvents(",
  },
  {
    label: "A Claude goal set is tested to reach the pill before the turn ends",
    path: "packages/server/src/server/agent/providers/claude/agent.test.ts",
    needle: 'test("a goal the CLI set is reported before the first evaluation", async () => {',
  },
  {
    label: "A Claude goal carries the tokens its responses reported",
    path: "packages/server/src/server/agent/providers/claude/agent.ts",
    needle: "this.accumulateGoalUsage(message.message.id, message.message.usage, events);",
  },
  {
    label: "A finished Claude turn advances its goal's turn count",
    path: "packages/server/src/server/agent/providers/claude/agent.ts",
    needle: "private countGoalTurn(events: AgentStreamEvent[]): void {",
  },
  {
    label: "Every Claude goal report goes through the tally",
    path: "packages/server/src/server/agent/providers/claude/agent.ts",
    needle: "private publishGoal(goal: AgentGoal | null, events: AgentStreamEvent[]): void {",
  },
  {
    label: "A running Claude goal is tested to report what it spent",
    path: "packages/server/src/server/agent/providers/claude/agent.test.ts",
    needle: 'test("a running goal reports the tokens it has spent so far", async () => {',
  },
  {
    label: "The goal panel words its counters per provider",
    path: "packages/app/src/composer/goal-pill.tsx",
    needle:
      "export function resolveGoalUsageHints(provider: AgentProvider | null | undefined): GoalUsageHints {",
  },
  {
    label: "A Claude goal is tested not to read as a Kimi one",
    path: "packages/app/src/composer/goal-pill.browser.test.tsx",
    needle: 'it("describes a Claude goal in Claude\'s terms, not Kimi\'s", () => {',
  },
  {
    label: "A Kimi turn the runtime has not ended counts as running",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "isTurnInProgress(): boolean",
  },
  {
    label: "The agent snapshot reports whether the agent can be steered",
    path: "packages/server/src/server/agent/agent-manager.ts",
    needle: "supportsSteering: session.steerActiveTurn !== undefined,",
  },
  {
    label: "Kimi background task record",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "export interface KimiBackgroundTaskRecord {",
  },
  {
    label: "Kimi background tasks settle with the session log",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: 'updateBackgroundTask(draft.backgroundTasks, entry, "completed");',
  },
  {
    label: "Kimi background tasks are published under their own id",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "id: `background:${task.id}`,",
  },
  {
    label: "Kimi background tasks carry the 后台任务 caption",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: 'subtitle: "后台任务",',
  },
  {
    label: "A Kimi background task is not upserted a second time as a subagent",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "if (subagent.runInBackground === true) {",
  },
  {
    label: "A Kimi background task's transcript and summary land on its own row",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "function subagentRowId(",
  },
  {
    label: "A Claude goal counts each API response once",
    path: "packages/server/src/server/agent/providers/claude/agent.ts",
    needle: "function mergeGoalUsageTotals(",
  },
  {
    label: "A question that ships only options still takes a typed answer",
    path: "packages/app/src/components/question-form-card-core.ts",
    needle: "export function questionShowsTextInput(_question: QuestionFormQuestion): boolean {",
  },
  {
    label: "The session log counts the prompts the runtime accepted",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "getAcceptedPromptCount(): number {",
  },
  {
    label: "Kimi prompt receipts exclude context appends and child agents",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "function isInboundPrompt(",
  },
  {
    label: "An accepted Kimi prompt with no output gets a neutral diagnosis",
    path: "packages/server/src/server/agent/providers/kimi-acp-agent.ts",
    needle: 'error: "Kimi accepted this prompt but produced no timeline output",',
  },
  {
    label: "A prompt the runtime never accepted is named as such",
    path: "packages/server/src/server/agent/providers/kimi-acp-agent.ts",
    needle: 'code: "kimi_prompt_not_accepted"',
  },
  {
    label: "A catch-all tool call is read out of its arguments",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: "function inferToolDetailFromArguments(",
  },
  {
    label: "A dsh session projects its goal from the projection cache",
    path: "packages/server/src/server/agent/providers/dsh/goal-projection.ts",
    needle: "export function watchDshGoal(",
  },
  {
    label: "A provider can ask for the next round after a turn settles",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: "continueTurn?(ctx: ACPProviderHookContext & { sawTimeline: boolean }): string | null;",
  },
  {
    label: "dsh keeps an armed goal running instead of stalling after one round",
    path: "packages/server/src/server/agent/providers/dsh/provider-hooks.ts",
    needle: "const GOAL_CONTINUATION_PROMPT =",
  },
  {
    label: "dsh answers the catalogue for every workspace from one probe",
    path: "packages/server/src/server/agent/provider-registry.ts",
    needle: 'catalogCacheKey: "host",',
  },
  {
    label: "ACP probes reuse one warm process instead of booting per call",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: "private readonly pooledProbes = new Map<string, ACPPooledProbe>();",
  },
  {
    label: "A force-canceled turn is reaped instead of wedging the agent",
    path: "packages/server/src/server/agent/agent-manager.ts",
    needles: ["this.runs.clearAgentRun(agent.id);", "this.runs.clearAgentRun(agentId);"],
  },
  {
    label: "A newer MCP client is not locked out by the protocol header check",
    path: "packages/server/src/server/bootstrap.ts",
    needles: [
      'const MCP_COMPATIBLE_PROTOCOL_VERSIONS = ["2026-07-28"];',
      "createMcpHandler builds a fresh server per request",
    ],
  },
  {
    label: "dsh subagents are read out of the session transcript",
    path: "packages/server/src/server/agent/providers/dsh/native-bridge.ts",
    needle: "export class DshSubagentBridge {",
  },
  {
    label: "the dsh transcript reader walks concatenated zstd frames",
    path: "packages/server/src/server/agent/providers/dsh/session-store.ts",
    needle: "export function readDshSessionLog(",
  },
  {
    label: "dsh's trajectory table is built from the transcript",
    path: "packages/server/src/server/agent/providers/dsh/trajectory.ts",
    needle: "export function parseDshTrajectory(",
  },
  {
    label: "the trajectory sheet is reachable from the composer",
    path: "packages/app/src/composer/trajectory-pill.tsx",
    needle: "export function TrajectoryPill(",
  },
  {
    label: "ACP AskUserQuestion _meta.questions maps to QuestionFormCard",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: "function resolveACPQuestionAnswers(",
  },
  {
    label: "Official Antigravity provider plugin enabled",
    path: "packages/server/src/server/plugins/builtin/index.ts",
    needle: '"antigravity-provider",',
  },
  {
    label: "Official Antigravity subagents observer present",
    path: "plugins/antigravity-provider/server/subagents.ts",
    needle: "export function createAntigravitySubagentObserver(",
  },
  {
    label: "Official Antigravity update_steps todo mapping present",
    path: "plugins/antigravity-provider/server/tool-calls.ts",
    needle: "mapUpdateStepsTodo",
  },
  {
    label: "Official deferred-turn prompt.steer enabled in ACP runner",
    path: "packages/plugin/src/server/acp-internal/connection.ts",
    needle: 'supportedCapabilities.push("prompt.steer")',
  },
  {
    label: "Antigravity elicitation/create maps to QuestionFormCard",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: "export function parseACPElicitationRequest(",
  },
  {
    label: "Antigravity usage source reads antigravity-oauth-token file",
    path: "plugins/antigravity-provider/server/usage.ts",
    needle: "antigravity-oauth-token",
  },
  {
    label: "Antigravity usage source compares file and keyring freshness",
    path: "plugins/antigravity-provider/server/usage.ts",
    needle: "pickFresherCredentials",
  },
  {
    label: "Antigravity usage source uses automatic refresh",
    path: "plugins/antigravity-provider/server/usage.ts",
    needle: 'refresh: "automatic"',
  },
  {
    label: "Antigravity compaction divider observer present",
    path: "plugins/antigravity-provider/server/compaction.ts",
    needle: "export function createAntigravityCompactionObserver(",
  },
  {
    label: "Antigravity compaction observer composed in provider",
    path: "plugins/antigravity-provider/server/provider.ts",
    needle: "createAntigravityCompactionObserver(context)",
  },
  {
    label: "Antigravity OAuth 401 auto-retry wired in provider",
    path: "plugins/antigravity-provider/server/provider.ts",
    needle: "retryOnTransientAuth:",
  },
  {
    label: "ACP runner supports opt-in transient auth retry",
    path: "packages/plugin/src/server/acp-internal/connection.ts",
    needle: "retryOnTransientAuth",
  },
  {
    label: "Legacy Antigravity ACP persistence handles decode as plugin sessions",
    path: "packages/server/src/server/agent/plugin-provider.ts",
    needle: "COMPAT(antigravityProvider)",
  },
  {
    label: "Antigravity idle notice regex accepts agy 1.6.0+ response summary suffix",
    path: "plugins/antigravity-provider/server/subagent-transcript.ts",
    needle: "has gone idle(?:\\.(?:\\s+[\\s\\S]*)?)?$",
  },
  {
    label: "A Kimi turn named only by its prompt receipt is counted",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "function noteTurnStart(",
  },
  {
    label: "A Kimi log tail that has not caught up is not read as idle",
    path: "packages/server/src/server/agent/providers/kimi/native-bridge.ts",
    needle: "this.log.hasUnreadBacklog()",
  },
  {
    label: "A Kimi turn that failed is shown on the timeline",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: "private emitTurnFailureNotice(",
  },
  {
    label: "ACP queued prompt serialization counter",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: "pendingQueuedPrompts",
  },
  {
    label: "ACP 90s stale foreground turn force-close log",
    path: "packages/server/src/server/agent/providers/acp-agent.ts",
    needle: "stale_foreground_turn_force_closed",
  },
  {
    label: "Windows update installs silently on an explicit restart",
    path: "packages/desktop/src/features/app-update-service.ts",
    needle: "the explicit restart must stay click-free",
  },
  {
    label: "No-push-token in-app attention fanout flag",
    path: "packages/server/src/server/agent-attention-policy.ts",
    needle: "notifyAllConnected",
  },
  {
    label: "A finish a wake-up turn follows waits out the settle window",
    path: "packages/server/src/server/agent/agent-manager.ts",
    needle: "backgroundWorkSettledRecently(agent.id)",
  },
  {
    label: "Deferred finished attention while background work runs",
    path: "packages/server/src/server/agent/agent-manager.ts",
    needle: "agent.manager.attention.deferred_for_background_work",
  },
  {
    label: "macOS Electron Notification osascript fallback",
    path: "packages/desktop/src/features/notifications.ts",
    needle: "sendDarwinOsascriptNotification",
  },
  {
    label: "Background work rendered in bottom-right voice slot pill",
    path: "packages/app/src/composer/index.tsx",
    needle: "<BackgroundWorkVoicePill",
  },
  {
    label: "Background work helper exported from presentation module",
    path: "packages/app/src/background-work/presentation.ts",
    needle: "export function resolveBackgroundWorkDisplay(",
  },
  {
    label: "Quiet daemon items excluded from runningCount",
    path: "packages/server/src/server/agent/background-work/index.ts",
    needle: "if (item.countsAsRunning !== false) runningCount++;",
  },
  {
    label: "Kimi background tasks classify daemons as quiet monitors",
    path: "packages/server/src/server/agent/providers/kimi/session-log.ts",
    needle: "export function isKimiDaemonTaskRecord(",
  },
  {
    label: "Sidebar renders muted badge for quiet workspace monitors",
    path: "packages/app/src/components/sidebar/sidebar-workspace-row-content.tsx",
    needle: "<WorkspaceQuietMonitorCount",
  },
];

function fail(message) {
  console.error(`[desktop-patch] ERROR: ${message}`);
  process.exit(1);
}

function git(args, { allowFailure = false } = {}) {
  try {
    return execFileSync("git", args, {
      cwd: sourceDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    if (allowFailure) {
      return null;
    }
    const stderr = error.stderr?.toString?.() ?? String(error);
    fail(`git ${args.join(" ")} failed:\n${stderr.trim()}`);
  }
}

function checkApplies(patchPath, { reverse }) {
  const args = ["apply", "--check"];
  if (reverse) {
    args.push("--reverse");
  }
  args.push(patchPath);
  return git(args, { allowFailure: true }) !== null;
}

if (!existsSync(join(sourceDir, ".git"))) {
  fail(`${sourceDir} is not a git checkout`);
}

let applied = 0;
let skipped = 0;

for (const patch of PATCHES) {
  if (!patch.platforms.includes(platform)) {
    console.log(`[desktop-patch] skip ${patch.name} (not used on ${platform})`);
    continue;
  }

  const patchPath = join(patchDir, patch.file);
  if (!existsSync(patchPath)) {
    fail(`patch file is missing: ${patchPath}`);
  }

  // Already applied? Then leave the tree alone. This is what makes a re-run safe.
  const hasMarker =
    Boolean(patch.marker) &&
    existsSync(join(sourceDir, patch.marker.path)) &&
    readFileSync(join(sourceDir, patch.marker.path), "utf8").includes(patch.marker.needle);

  if (checkApplies(patchPath, { reverse: true }) || hasMarker) {
    console.log(`[desktop-patch] ${patch.name} already applied`);
    skipped += 1;
    continue;
  }

  if (!checkApplies(patchPath, { reverse: false })) {
    fail(
      `${patch.name} does not apply to this upstream tag. ` +
        `Upstream moved the code it targets — refresh patches/${patch.file} ` +
        `against the new tag, or confirm the change landed upstream and drop the patch.`,
    );
  }

  git(["apply", patchPath]);
  console.log(`[desktop-patch] applied ${patch.name}`);
  applied += 1;
}

for (const marker of MARKERS) {
  const target = join(sourceDir, marker.path);
  if (!existsSync(target)) {
    fail(`post-check failed: ${marker.path} is missing`);
  }
  const contents = readFileSync(target, "utf8");
  const needles = marker.needles ?? [marker.needle];
  if (!needles.some((needle) => contents.includes(needle))) {
    fail(`post-check failed: ${marker.label} — ${marker.path} lacks: ${needles.join(" or ")}`);
  }
  console.log(`[desktop-patch] verified ${marker.label}`);
}

// A leftover conflict marker means a patch landed half-applied. Never build that.
const dirty = git(["diff", "--check"], { allowFailure: true });
if (dirty && dirty.trim().length > 0) {
  fail(`whitespace/conflict problems in the patched tree:\n${dirty.trim()}`);
}

console.log(`[desktop-patch] done for ${platform}: ${applied} applied, ${skipped} already present`);