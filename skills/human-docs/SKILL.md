---
name: human-docs
description: Use when writing or rewriting a README, a docs page, a how-to or runbook, an ADR or decision record, CONTRIBUTING, a CHANGELOG, or explanatory code and config comments in a repository that humans will review or use; when existing docs read like an AI research log (task codes, inline decision numbers, verified/unverified tags, raw ids); and before reporting documentation work as done. Writes for the reader who has to act, keeps one authoritative place per rule, and checks every claim against the code.
---

# Human docs

You are writing for a person who will install, configure, debug or review the project, not for the session that produced the text. They need to know what a thing does and what to do with it. How the text came about (the tasks, the agents, the checks you ran) goes in your report to the user, never in the file.

If the repository has its own style rules (CONTRIBUTING, a docs README, a pull request template), they win over this skill. The examples below come from NEXUS's own docs.

## 1. Before you write

- Read the code the page describes. Document what the code does, not what the plan said.
- Find the page that owns the subject (step 4) and edit it.
- Read two or three existing pages and match them: heading style, how settings and commands are formatted, what examples look like, the name used for each part.

## 2. Write for the reader who has to act

- Open with what it does and when to use it, in one sentence. Then how. Then the details.
- Short declarative sentences, addressed to "you". Plain words.
- One name per thing, used every time. If the plugin is NEXUS and its parts are the router, the HUD and the orchestrator, do not also call the HUD "the dashboard layer".
- Commands, setting names, values and paths in code formatting, exactly as the reader types them.
- Troubleshooting is symptom, cause, fix: the heading is what the reader sees, the cause says why, the fix says what to run.
- Doubts go in one "Known limitations" section at the end of the page, not in the middle of a sentence.

## 3. Remove the research-log smells

Each of these tells the reader about your process instead of the product. Rewrite or delete.

- **Task or step codes.** "Task 2, Step 6: added the context guard." becomes "A switch is never decided on an unknown context."
- **Inline decision numbers.** "Per D7 the default is `task`." becomes "The default is `task`, because a model switch drops the prompt cache." Link the ADR if there is one.
- **Verified, unverified, confirmed, confidence scores.** "The local timeout is 4000 ms (verified, high confidence)." becomes "The local timeout is 4000 ms." What was not checked is said once, in Known limitations: "This route has not been tested against the live service."
- **Raw ids and hashes in prose.** "Fixed in a3f9c21 (session 2d6a...)." becomes a sentence about the fix. Link the commit or issue only if the reader needs it.
- **Agent names and the conversation.** "The Explore agent found...", "as requested", "Note that I have updated..." become the fact itself. The reader never saw the request.
- **Emoji as section markers** (a rocket before "Install", a check mark before each feature): use plain headings.
- **Bold everywhere.** Bold labels a list item or a step ("**Commit.** The first clear prompt picks a model."). It is not emphasis inside sentences.
- **A table where a sentence is clearer.** A two-row "Option | Note" table is a sentence. Tables are for lookups the reader scans: settings with defaults, commands, a matrix.

## 4. One authoritative place per rule

- Each rule lives on one page. Other pages give one line and a link to the heading: "See [Continuation prompts](CONFIGURATION.md#continuation-prompts)."
- Usual owners: the configuration reference owns every setting, its default and its exact behaviour; usage owns workflows and examples; troubleshooting owns symptoms; architecture owns how the code is built; the README owns the pitch, the install and a short summary that links down; the changelog owns history.
- A new rule goes on the page that owns its subject, under the heading that fits. Add a heading only when none fits, and a page only when no page owns the subject (then link it from the README's docs list).
- A summary, such as a README settings table, repeats only what the reader needs at a glance. When the rule changes, change both.

## 5. Precision that earns its place

- Exact names, defaults and units: "`switchMaxContext` (default `50000`, in tokens)", "`timeoutMs`: per-step timeout in milliseconds; `0` uses each step's default".
- For a setting, say what the default does and when to change it: "Use `60` when the provider caches for an hour."
- Every number comes from the code, a config file or a source you can link. If you cannot find it, leave it out or say what it depends on. Do not turn a guess into a fact.
- Label an estimate once, with its source: "Estimates from the plugin's default price table (USD per 1M tokens; not bills)."

## 6. Examples over adjectives

- "Fast", "robust" and "seamless" say nothing. Show a command and its output, a config snippet, the line the tool prints.
- Anything with a threshold or a trade-off gets a worked example with real numbers: the input, the rule that applies, the outcome, what the reader sees. "With 150k tokens of context, a `reasoning/high` prompt is above `switchMaxContext` (50,000), so the session stays on Sonnet and the escalation directive is added. The HUD shows `escalated → opus 5.5`."
- Use placeholders for anything private (`<workspace>`, `<profile>`), never a real hostname, token or account.

## 7. Other kinds of docs

- **How-to or runbook.** The goal in one line, prerequisites, numbered steps with commands to copy, how to check it worked, how to undo it.
- **ADR.** Status, context, decision, consequences (including what gets worse). When a decision changes, write a new record that supersedes the old one.
- **Code and config comments.** Why, in one line, next to the code. Not what the next line does, not who changed it, not the ticket history.
- **CONTRIBUTING.** How to run the project from a clone, what to run before a pull request, the code and commit conventions.

## 8. CHANGELOG discipline

- Keep the file's format (usually Keep a Changelog). New entries go under `[Unreleased]`.
- **Added**: something the reader can now do or set, with its setting name and default. **Changed**: behaviour or a default that is different now, and how to get the old one back. **Fixed**: a bug, described by what the reader saw. Reuse other sections the file already has (Documentation, Limits); do not invent new ones.
- Write from the reader's side. "After a resume, a 173k-token conversation could switch to a model with a 200k window. A switch is now never decided on an unknown context." Not "Refactored context handling in `router.ts`." Say "No behaviour change" when that is the point.
- Released entries are history. When behaviour changes later, add a new entry; do not rewrite the old one.

## 9. What not to do

- Do not create a page when an existing one owns the subject.
- Do not document plans or future work as if they shipped.
- Do not pad: no "In this section we will...", no restating the heading, no closing summary of what the page just said.

## 10. Before reporting done

- Check every claim (setting name, default, unit, command, output, path) against the code or config, not against your notes.
- Grep the whole tree for every old value or name you changed, in each spelling (`50000` and `50,000`), and fix every hit.
- Check that every link and anchor resolves.
- Read the pages that summarise or link to what you changed: nothing may contradict the page that owns the rule.
- Grep for leftover smells from step 3 ("Task ", "Step ", "verified", "as requested", hashes).
- Run the project's checks if docs are part of them.
- In your report, say what changed and what you could not verify. The report, not the docs, is where the process goes.
