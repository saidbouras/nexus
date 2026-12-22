# Privacy

NEXUS has no server of its own and sends no telemetry. The router sends text to a classifier you configure; the HUD only reads session events locally and computes cost estimates from token counts.

## What is sent

Per classification, the router builds one message and cuts it to the first 4000 characters (`MAX_PROMPT_CHARS`). Nothing else of the conversation is attached.

- **Main loop** (when `routeMainLoop` is not `off`): the text of the user prompt. With `task` (the default), `adaptive` and `every-turn`, the classifier sees every main prompt, not only the first. `session-start` sends one prompt per session; `off` sends none. Channel hint: `claude-code main loop` (or `claude-code subagent turn` for a subagent's own turn).
- **Subagent spawn:** `[<subagent type>] <description>` followed by the prompt the model wrote for the subagent. Channel hint: `claude-code subagent spawn: <subagent type>`.

Prompts that are only an acknowledgement ("ok", "yes do it", "oui", see `continuationSkip` in [CONFIGURATION.md](CONFIGURATION.md#continuation-prompts)) are not sent to any classifier. For classification they stay on the machine. They still go to the session's own model, as any prompt does.

The router adds no file contents, tool output or earlier messages. But the text it sends is whatever the prompt or subagent prompt contains: if you paste code into your prompt, or the model quotes a file or tool output in a subagent prompt, that text is part of the message (up to 4000 characters). Pinned routes (`/route pin`) send nothing.

Besides the message, each backend gets fixed text: the list of route names and difficulty levels with short descriptions and an instruction to pick one of each. The category and the difficulty are asked in the same single request: the prompt text sent is the same, there is still one request per classification, and nothing new leaves your machine.

| Step | Destination | Exactly what is sent |
|---|---|---|
| Jev via Databricks gateway (`jevUrl` set) | Your Databricks workspace AI Gateway, which forwards to the Jev model under your workspace's terms | The message and the channel hint, plus the fixed route criteria. Authenticated with a token from `databricks auth token`; your workspace's logging and retention rules apply. |
| Jev via TypeSafe API (no `jevUrl`, API key set; see [Known limitations](CONFIGURATION.md#known-limitations)) | `api.typesafe.ai`, a third party | The message as a plain string (no channel hint), plus the fixed route criteria, with your API key. Prompt text leaves your organisation; check TypeSafe's terms first. |
| Haiku | Anthropic or your configured provider, through the session's own client (`$.model.complete`), same relationship as your normal Claude Code use | The message wrapped in `<request channel="...">`, plus a fixed system prompt. |
| Local (Ollama) | Your machine only (`localhost:11434`) | The message (no channel hint) and a fixed system prompt. Nothing leaves the machine. |

The labels (`specified`, `scope`, `evidence`, `failure`, `localization`, `language`, `project`) are asked in the same single request, derived from the same prompt text already sent to the classifier. No extra data is sent and there is no extra request. `labels` = `false` asks only for the route and the difficulty.

The delegation hint (`adaptive` and `task` modes) is generated locally and added to the prompt that goes to the session's own model. It is not sent to any classifier.

The classifier returns a route name and a confidence; the router keeps those and the chosen model for the HUD.

## Decision log

With `decisionLog` on (the default), the router records each routing outcome, from the main loop and from subagents, in the plugin store on your machine. It persists across sessions and keeps the newest 200 entries. The action is one of `switched`, `kept`, `hint`, `low-confidence`, `continuation`, `classifier-failed`, `pinned`, `unknown-context`, `vague`, `escalated`, `consulted` or `rerouted`. An entry has the time, session id, loop, action, category and difficulty, confidence, classifier step, model before and routed model, context tokens, the reason and the task labels. No prompt text is ever stored, and nothing is sent anywhere. `/route log clear` empties it; `decisionLog=false` records nothing.

In `task` mode, the escalation directive is also generated locally and added to the prompt that goes to the session's own model; it is not sent to any classifier.

## Consult tool

The `consult` tool (`mcp__nexus__consult`) sends only the brief the working model writes (`goal`, `tried`, `question`, optional `context`), nothing from the transcript, to the frontier model on your own provider, through the session's own client. The brief can contain whatever the model chose to quote. The brief is never logged. `consultMax` = `0` removes the tool. `escalation` = `false` does not affect it.

## Report and export

`/route report` and `/route log export` store and write no prompt text. The usage store (`router.usage`, token sums per session and model, newest 50 sessions) is kept in the plugin store on your machine and written only when `decisionLog` is on. The export file is written to the session's working directory (or the path you give), so keep it out of version control if the session ids matter to you. Nothing is sent anywhere.

## Consent dialog

When a configured step fails and `fallbackPolicy` is `ask`, a dialog shows a sanitized error (an HTTP status and short phrase, never a token or response body) before the message is sent to the next step. You choose to use the next step this time or for the session, use a later step once, or stay on the current model. Dismissing the dialog or running headless leaves the request unrouted, so the message goes to no further step. This stops a Databricks-only user's prompt from silently going to another provider after a failure. `never` removes the fallback; `auto` removes the question.

## Credentials

- Tokens and API keys are not written to settings or shown in the HUD, and error text has them blanked out.
- The TypeSafe key is read from the environment variable named by `jevApiKeyEnv`.
- Databricks tokens come from the Databricks CLI on demand and are kept in memory for 10 minutes.

## Local-only repositories (`localOnlyPaths`)

The settings above are global: they apply in every repository. `localOnlyPaths` makes the classifier stay on the machine in the repositories you name, and only there.

Set it to a comma list of working-directory globs, for example:

```
~/work/client-x/**, /srv/regulated-repo, **/internal-*
```

When the session's working directory is a match, or lies under one, the router uses the local step (Ollama on `localhost:11434`) and nothing else for that session:

- Jev and Haiku are never called. This overrides `chain`, `fallbackPolicy` and any "Use ... for the rest of this session" answer given earlier. The local step runs even if `chain` does not list it.
- If Ollama is not running, or the local step fails or times out, the request is not routed and stays on the session model. It is never passed on to Jev or Haiku, and no consent dialog is shown.
- As a second safeguard, the classifier steps run with network access limited to `localhost`, `127.0.0.1` and `::1`. Other HTTP requests, model completions and the Databricks token command are refused.
- The working directory is checked again for every classification, so changing into or out of a matching directory (a worktree, for example) takes effect on the next prompt.
- If the working directory cannot be read, the session counts as a match. If a `~` pattern is set and `HOME` cannot be read, it counts as a match too. When in doubt, the prompt stays on the machine.

Pattern rules: `**` spans directories, `*` and `?` match within one directory name, `~` is your home directory, a trailing `/**` changes nothing (a pattern always covers the directory's subtree), and a pattern that does not start with `/`, `~` or a drive letter matches at any depth (`ratp/core` matches `/any/where/ratp/core`). Matching ignores case, so a pattern typed in the wrong case still applies (on a case-sensitive disk it can apply to more directories than you meant, never fewer). Symlinks are not resolved: the pattern is compared with the path the session reports, so list both paths if you open a repository through a symlink. A comma cannot appear inside a pattern.

You can see when it applies:

- The HUD route line shows `egress: local only`, even before the first decision. The collapsed line shows `local only`.
- `/route status` shows `chain: local (...) (local only: jev and haiku are never called; ...)` and an `egress:` line with the pattern that matched.

Limits: `localOnlyPaths` covers the router's classifier only. The session's own model still gets your prompts as usual, and the `consult` tool still sends its brief to the frontier model through the session's own client (set `consultMax` to `0` to remove it). Empty (the default) means no enforcement, and the router behaves exactly as before.

> **Open product decision (for the maintainer):** the default is unchanged. Out of the box, `chain` is `jev,haiku,local` and nothing is enforced per repository, so a user who never sets `localOnlyPaths` gets the same egress as before this setting existed. Open question: should that stay the default for everyone, or should first-run setup or the consent flow ask the user to name any sensitive repository paths up front? Only the opt-in setting is implemented here. Nothing asks for paths yet.

## Organisations with a no-third-party policy

- Use only the Databricks gateway and/or the local step: set `chain` to `jev,local` with a `jevUrl`, or `local` alone.
- To keep prompts on the machine in some repositories only, list them in `localOnlyPaths` (see above). The rules below then apply everywhere else.
- Do not set the TypeSafe API key variable (otherwise an empty `jevUrl` makes Jev go direct to a third party).
- Set `fallbackPolicy` to `never` (strictest), or leave it at `ask`.
- Remove `haiku` from `chain` if your policy excludes sending prompt text to the model provider through the classifier.
- Set `routeMainLoop` to `session-start` for one main prompt per session, or `off` if you do not want the main prompt classified at all (subagent prompts are still classified).
- Set `consultMax` to `0` if the `consult` tool should not send briefs to the frontier model.
