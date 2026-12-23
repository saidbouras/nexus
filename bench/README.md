# Benchmarks

## Track 1: classifier accuracy

Measures how well the router's classifier steps (`jev`, `haiku`, `local`) put a prompt in the right cell of the route matrix, against a hand-labeled corpus. It is offline in the sense that nothing grades the answers: the labels are in the corpus and the runner compares them. Only the classifier calls are live, one per prompt and backend.

| File | What it is |
|---|---|
| `corpus/classify.jsonl` | 234 labeled prompts, one JSON object per line |
| `run-classify.ts` | The runner (Bun): runs each backend over the corpus, prints a summary, writes `results/classify-<date>.json` |
| `lib/` | Corpus parsing, the run loop, scoring, a real `Io` and a stub `Io` |
| `classify.test.ts` | Unit tests, run by `claude plugin test .` with the plugin's other tests |
| `results/` | Result files; `classify-2026-12-22.json` is the first baseline |

### The corpus

- **Core: 204 prompts**, 17 in each of the 12 cells (`fast`, `general`, `coding`, `reasoning` × `low`, `medium`, `high`). Labels follow the definitions in `hooks/router/classify.ts` (`LABEL_DESCRIPTIONS`, `DIFFICULTY_DESCRIPTIONS`) and the examples in [docs/CONFIGURATION.md](../docs/CONFIGURATION.md#how-the-model-is-chosen). Each core prompt states its goal and target, so it should read as `specified=clear`.
- **Edge cases: 30 prompts**, marked by `edge_case` and scored apart from the core:
  - `continuation` (10): acknowledgements. `expect_skip` says whether `skip.ts` catches the prompt before any classifier call ("ok", "oui vas-y", the typo "contniue"). Prompts it lets through ("oui vaz-y", "yes do it now") should come back `specified=vague`, so `task` mode commits nothing (`isClearPrompt` in `register.ts`). They have no category or difficulty.
  - `vague` (6): no goal or no target ("fix it", "can you make it better"). These should also come back `specified=vague`.
  - `context` (8): follow-ups that only make sense with the conversation ("now do the same for the other file"). Each is labeled with the answer the full context gives, and `notes` describes that context. The classifier sees one prompt, so these measure the gap that causes.
  - `truncation` (6): prompts longer than `MAX_PROMPT_CHARS` (4,000), with a large pasted file, log or diff. `signal` is the phrase that carries the label. `survives` says whether that phrase is inside the 4,000 characters the classifier receives: 2 put the ask first (it survives), 4 put it after the paste (it is cut). The corpus check fails if `survives` disagrees with the actual cut.

Line format:

```json
{"id": "coding-high-03", "prompt": "...", "category": "coding", "difficulty": "high", "notes": "why this label"}
{"id": "edge-cont-07", "prompt": "oui vaz-y", "category": null, "difficulty": null, "edge_case": "continuation", "expect_skip": false, "notes": "..."}
{"id": "edge-trunc-03", "prompt": "...", "category": "fast", "difficulty": "low", "edge_case": "truncation", "signal": "What does the ECONNRESET near the top mean?", "survives": false, "notes": "..."}
```

### What it measures

For each backend that is configured:

- **Accuracy** of the category, the difficulty and the cell, on the core corpus. It is reported twice: on the classifier's raw answer, and on the routed cell after the confidence rule (`minConfidence` 0.6 turns a low-confidence category into `general` and a low-confidence difficulty into `medium`). The routed cell is what the router actually uses.
- **Confusion matrices** for the category (4×4) and the difficulty (3×3), on routed cells. Rows are labels and columns are predictions.
- **Cost-relevant error rate**, routed cell against labeled cell, compared through the default `anthropic` matrix: model tier first (Haiku < Sonnet < Opus), then effort.
  - *cheaper*: routed to a cheaper cell. The risk is a hard task without enough model. The count on a lighter model, not only a lower effort, is reported separately.
  - *pricier*: routed to a more expensive cell. The risk is wasted cost.
  - *same-cost miss*: a wrong cell that costs the same, for example `fast/medium` and `general/low`, which are both Haiku at medium effort.
- **Latency**: p50, p90, mean and max per call, failures included. Calls run one after another, not under load.
- **Failures**: timeouts and HTTP errors, counted by summary. The router would leave these requests unrouted.
- **Vague detection**: the share of `continuation` (not skipped) and `vague` edge cases read as vague, and the share of core prompts wrongly read as vague.
- **Context gap**: cell accuracy on the `context` follow-ups, next to the core accuracy.
- **Truncation**: cell accuracy when the signal survives the cut and when it does not.
- **Skip check**: whether `skip.ts` catches each `continuation` edge case as `expect_skip` says, and catches no core prompt. This uses no backend.

The runner calls each step the way `runChain` (`hooks/router/consent.ts`) does: the step's own request and parsing (`runStep` in `backends.ts`), then `applyConfidence` and the matrix. It calls `runStep` directly, not `runChain`, so a failure keeps its reason and the raw answer is kept next to the routed cell. The prompt goes out with the main-loop channel, and `labels` is on.

### Running it

You need [Bun](https://bun.sh) 1.4.5 (the runner imports the router's TypeScript files directly; Node 20 cannot). With mise:

```sh
mise exec bun@1.4.5 -- bun bench/run-classify.ts --check            # validate the corpus, no calls
mise exec bun@1.4.5 -- bun bench/run-classify.ts --backends stub    # the harness self-check, no calls
mise exec bun@1.4.5 -- bun bench/run-classify.ts                    # every configured backend
mise exec bun@1.4.5 -- bun bench/run-classify.ts --backends jev --limit 20
```

Options: `--backends auto|stub|jev,haiku,local` (default `auto`, every configured step; when none is configured it runs the stub), `--profile anthropic|databricks` (the matrix used for the cost comparison; default `anthropic`), `--timeout-ms N` (default: the router's own timeouts, 2.5 s for jev and 4 s for haiku and local), `--limit N`, `--out PATH`.

The summary is printed to stdout and the full result, including every prompt's outcome, is written as JSON. The JSON holds model ids and error summaries, never a URL, a token or a profile name; URLs are removed from error text.

`stub` runs the real haiku request and parsing code against a scripted model that answers each prompt's own label. It must score 100% with no failure, and the runner exits 1 otherwise. `classify.test.ts` does the same for all three steps and checks the scoring on known wrong answers.

### Backends and credentials

A backend whose settings are missing is reported `not configured` and skipped. Set these in the environment:

| Backend | Settings |
|---|---|
| `jev`, Databricks gateway | `NEXUS_BENCH_JEV_URL` (the SystemOne URL, `https://<workspace>/ai-gateway/typesafe/v1/systemone`), plus either `NEXUS_BENCH_DATABRICKS_PROFILE=<profile>` (uses `databricks auth token -p <profile>`, as the router does) or `DATABRICKS_TOKEN` (a token, used as is). Optional `NEXUS_BENCH_JEV_MODEL`. |
| `jev`, TypeSafe API direct | `TYPESAFE_API_KEY`. This route is unverified in the router itself. |
| `haiku` | `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN` as a bearer token), optional `ANTHROPIC_BASE_URL` and `NEXUS_BENCH_HAIKU_MODEL`. Outside Claude Code there is no `$.model.complete`, so the runner calls the Messages API itself. It needs a full model id, not the `haiku` alias: the default is `claude-haiku-5-5` (with `--profile databricks`, `system.ai.claude-haiku-5-5`, which only a gateway serving that id accepts). |
| `local` | Ollama on `localhost:11434` with the model pulled. `NEXUS_BENCH_LOCAL_MODEL` overrides the router's default `qwen3.6:35b-a3b`. |

Validated end to end when this was written (2026-12-22):

- `jev` through a Databricks gateway, with a `databricks auth token` profile: full corpus, live.
- `local` with Ollama and `qwen3.6:35b-mlx`: full corpus, live.
- `haiku`: only through the stub. No Anthropic API key was available, so the Messages API transport in `lib/io.ts` has not made a live call yet. Run `--backends haiku --limit 5` first.
- `jev` direct (TypeSafe API): not run.
- `DATABRICKS_TOKEN` in place of the CLI login: covered by the code path only, not run live.

### First baseline (2026-12-22)

From `results/classify-2026-12-22.json`, router default timeouts, `anthropic` matrix for the cost comparison:

| | jev (gateway) | local (`qwen3.6:35b-mlx`) |
|---|---|---|
| Routed cell accuracy, core | 59.3% | 42.1% |
| Category / difficulty, routed | 78.9% / 78.9% | 63.4% / 72.3% |
| Routed cheaper than the label | 25.0% (34 on a lighter model) | 37.1% (39) |
| Routed pricier than the label | 15.2% (10 on a heavier model) | 17.3% (19) |
| Latency p50 / p90 | 232 / 329 ms | 3,235 / 3,471 ms |
| Failures | 0 | 8 timeouts at 4 s, all 6 truncation prompts among them |
| Edge cases read as vague | 10/10 | 10/10 |
| Core prompts read as vague | 2.5% | 29.2% |
| Context follow-ups, cell | 12.5% | 0% |

What it shows: the costly error (cheaper than the label) is more frequent than the wasteful one for both backends. For jev, the largest groups are `high` routed as `medium` (15), `medium` as `low` (14) and `reasoning` as `general` (13). The confidence rule contributes: over all 228 answers, 18 categories fell back to `general` and 30 difficulties to `medium`. The context follow-ups are close to unclassifiable without the conversation. The local model is too slow for the 4 s timeout on long prompts.

### Cost and safety

A live run makes one classifier call per prompt and backend: 228 calls (the 6 continuations `skip.ts` catches are never sent). A haiku call sends the router's system prompt (about 2,900 characters) and the prompt (250 characters on average, 4,000 at most), so about 900 input tokens and up to 256 output tokens. A full haiku run is roughly 200k input tokens. Jev is billed by its gateway. Ollama is free but slow on a large model: about 2.7 s per call warm on the model above, close to the router's 4 s timeout. Use `--limit` for a first look.

The corpus prompts are synthetic and hold no private data. Prompts and answers stay on your machine except for the calls themselves.

### CI

`.github/workflows/bench-classify.yml` runs weekly (Mondays 05:17 UTC), on a manual run (`backends` and `limit` inputs), and on pull requests that touch `bench/` or `hooks/router/`. Every run validates the corpus and runs the stub self-check. The scheduled and manual runs also call the backends whose secrets are set:

| Secret or variable | For |
|---|---|
| `NEXUS_BENCH_JEV_URL` and `NEXUS_BENCH_DATABRICKS_TOKEN` (secrets) | `jev` through the gateway. Both are needed; one alone skips jev. |
| `TYPESAFE_API_KEY` (secret) | `jev` direct |
| `ANTHROPIC_API_KEY` (secret), `NEXUS_BENCH_HAIKU_MODEL` (variable, optional) | `haiku` |

`local` cannot run on a GitHub runner. With no secret set, the live step runs the stub and passes. The summary goes to the job summary and the JSON to the `bench-classify-results` artifact. Accuracy never fails the job, only an invalid corpus, a skip mismatch or a failed self-check does.

### Known limitations

- The labels are one person's reading of the category and difficulty definitions. Some prompts sit on a boundary (a large rename could be `general/high` or `coding/high`), and those cases cap any classifier's score.
- The classifier sees one prompt. The `context` edge cases show what that costs, but the core corpus is self-contained on purpose, so the core accuracy is an upper bound for real sessions.
- Latency is measured from this machine and depends on the network, the gateway's load and, for Ollama, whether the model is warm.
- The cost comparison uses the default matrix. A custom `routes` setting changes which errors cost more.
