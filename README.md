# dsh-tool-guards

A DeepSeek Harness plugin with two tool-call guards for agent habits that waste steps and break builds.

**EIP-55 guard.** Agents frequently write Ethereum addresses with wrong casing (all lowercase, or a broken checksum). After a successful `write`, `edit`, `apply_patch`, or `str_replace_editor` call on a configured file extension (default `.sol`), every address whose casing is not the EIP-55 checksummed form is rewritten in place, and the model receives a notice listing each `from -> to` pair so its next edit uses the checksummed form. A `deny` mode is available for strict audit: the call is refused before dispatch with the corrections in the reason. Bash commands whose write target is a checked file (redirect destination, `tee` argument, or `sed -i` file) are denied in both modes when they carry a non-canonical address, since they bypass the fs tools; reads that merely mention a checked file — compiling `Token.sol 2>/dev/null`, piping to `jq` — and addresses that only appear as path segments are left alone.

**Sleep guard.** Agents prefix bash commands with `sleep N;` even when nothing needs waiting, mostly by imitating their own earlier calls. The guard removes a leading sleep and runs the rest immediately — converting the wait into a real background-job wait when the session has running jobs — and posts a reminder right after the tool result: the command ran without sleep and succeeded, this is sleep-prefixed command #N in this session, do not copy the prefix. From the third offense the call is denied instead, so sleep stops appearing in history as a successful example. Sleeps inside polling loops are never touched. A system-prompt guidance section states the rule persistently.

## Install

In DSH web: **Plugins -> Add plugin**, paste this repository's GitHub URL, **Install**, then **Enable now**. No build step: the plugin ships plain JavaScript.

## Configuration

Defaults work out of the box. Override in the profile patch:

```yaml
- set:
    - id: tool-guards
      config:
        eip55:
          mode: repair        # repair | deny | off
          notify: true        # false makes repair silent (A/B checks)
          extensions: ['.sol']
          bashHeuristic: true
        sleep:
          mode: strip         # strip | deny | off
          maxStripSeconds: 30
          denyFromCount: 3
          convertToJobWait: true
          guidance: true
```

| Option | Default | Meaning |
|---|---|---|
| `eip55.mode` | `repair` | `repair`: fix after the write lands and notify. `deny`: refuse before dispatch with corrections. `off`: disable. |
| `eip55.notify` | `true` | Tell the model which addresses were repaired. `false` makes repair silent; it exists for A/B verification. |
| `eip55.extensions` | `['.sol']` | File extensions whose writes are checked. |
| `eip55.bashHeuristic` | `true` | Deny bash commands that write a checked-extension file with a non-canonical address. |
| `sleep.mode` | `strip` | `strip`: remove, run, remind, escalate to deny. `deny`: refuse sleep-prefixed commands. `off`: disable. |
| `sleep.maxStripSeconds` | `30` | Leading sleeps longer than this are denied instead of stripped. |
| `sleep.denyFromCount` | `3` | Offense number in a session from which commands are denied instead of stripped. |
| `sleep.convertToJobWait` | `true` | When background jobs are running, wait for them (bounded by the sleep duration) instead of sleeping. |
| `sleep.guidance` | `true` | Register the system-prompt guidance section. |

## Behavior notes

- Repair changes casing only; the address value never changes. Address detection is bounded so a 32-byte hash is never clipped into a false address.
- Repair writes go through the fs service with a version guard, under the same sandbox policy the calling tool's mutation ran with (the session's standing mode, including Full Access, plus any approved escalation), and record the new file version as the calling execution's observation, so later edits do not hit stale-version errors.
- If a write ran on a non-local execution host, the plugin cannot rewrite that host's files; it reports the corrections for a follow-up edit instead.
- `sleep N || cmd` is denied, never stripped: the remainder runs only when sleep fails, so stripping would change semantics. A sleep-only command runs as a no-op.
- A command that fails after stripping is never retried automatically (non-idempotent commands must not run twice); the reminder tells the model to re-run with an explicit wait if one is genuinely needed.
- The strip swaps the dispatched arguments inside a `tools/execute` wrapper. The logged call still shows the original command in the UI; the reminder after the tool result keeps the model-visible history honest about what ran.

## Verification

- `node --test test/*.spec.mjs` — unit tests: Keccak-256 vectors, EIP-55 spec vectors (cross-checked against viem), address detection bounds, sleep parsing and classification, eval log parser.
- Integration tests run against a real DSH 0.3.0-rc.2 composition (real agent loop, fs, bash, and jobs tools with a scripted model): repair + notify, silent repair, notified-vs-silent edit-from-memory divergence, deny mode, repair under the fs sandbox (session Full Access and session-rooted workspace-write), the bash write heuristic (compile-style reads and address-named directories allowed, heredoc writes denied), strip + escalation, `||` and large-sleep denial, job-wait conversion, polling-loop exemption, and a Loader composition test proving profile config drives behavior.
- Recurrence pilot with a simulated imitating model (six sequential bash steps): guard off 6/6 sleep-prefixed; strip 1/6 with no wasted steps; deny 1/7 with one wasted step. The simulation uses an explicit imitation policy; measure your real route with the live eval:

```bash
node eval/recurrence-eval.mjs --label strip --runs 3
node eval/recurrence-eval.mjs --label off --runs 3   # after disabling the sleep guard
```

## License

MIT
