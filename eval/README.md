# Live eval

`recurrence-eval.mjs` measures dsh-tool-guards against a real DSH route (your installed profile and model), complementing the deterministic tests in the repo root.

It runs headless one-shot sessions (`dsh --profile n "<task>"`) in a temp workspace and parses the newest session log under the DSH home:

- **sleep task** — six sequential bash steps. Metrics: bash calls, sleep-prefixed calls, sleep-prefixed per 10 bash calls, tool errors, guard notices.
- **eip55 task** — create `Token.sol` with a lowercase owner address, add an owner-only mint function, report the owner address. Metrics: final file checksummed, mint present, tool errors, whether the final answer uses the checksummed form.

The mode under test is whatever your profile config says. To compare modes, change the plugin config between runs:

```bash
node eval/recurrence-eval.mjs --label strip --runs 5
# set sleep.mode: off in the profile, restart DSH, then:
node eval/recurrence-eval.mjs --label off --runs 5
# set sleep.mode: deny, restart, then:
node eval/recurrence-eval.mjs --label deny --runs 5
# for the EIP-55 notification A/B, toggle eip55.notify and run --task eip55
```

Options: `--dsh <cmd>`, `--profile <p>` (default `n`), `--runs <n>`, `--task sleep|eip55|both`, `--label <s>`, `--dsh-home <dir>` (default `$DSH_HOME` or `~/.dsh`), `--keep` (keep temp workspaces).

Notes: the one-shot runner needs a working provider route in the chosen profile. Session logs are found by modification time under the DSH home, so avoid running other DSH sessions concurrently during the eval.

## Deterministic integration specs

`integration/` holds the vitest specs used to verify the plugin against a DSH 0.3.0-rc.2 checkout (real agent loop, fs, bash, and jobs tools with a scripted model; a Loader composition test; and the simulated-imitation recurrence pilot). They import the plugin from a scratch copy inside the checkout so workspace module resolution applies; copy `src/` there as `tool-guards-scratch/src/` (renamed to `.ts`) with a tsconfig extending the repo base, place the specs under a package `tests/` directory, and run vitest on them.
