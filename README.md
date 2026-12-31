# Search sessions

> **EARLY ALPHA! Use at your own risk. NOT FOR PRODUCTION.**
> In use in the house it comes from, on one Pi, since 24 December 2026. Anything may still change or break, stored data included.

![Session Search: the picture of this plugin](docs/preview.png)

Find where something was said in your past sessions, by words or by asking an AI, and let agents read earlier sessions step by step.

## How it works

Open **Search sessions** under New in the Coding sidebar. Choose **Find words** for a local search (up to 256 characters, no AI or history) or **Ask AI** to ask where something was discussed, or ask a question such as “what has actually shipped for this project?” **Ask AI and follow-ups may send excerpts of tool calls and results, such as commands, their output and file contents, to OpenCode.** Results link to committed transcript entries. Type a follow-up below the answer, or reopen a recent search from **Search history**. The finder never creates a Roam session. Agents can also ask `janbam__sessionfinder__finder__ask`; they can find ordinary sessions across their agent network.

Each question or follow-up starts with a budget of 32 tool calls and 100 seconds for research. Each call in a batch counts separately; thinking, text and a valid final report do not count. At halfway and two-thirds of the time budget, the next model request includes a warning. When either limit is reached, the model gets one report-only response based on the evidence it already has. The hard deadline is 120 seconds, leaving up to 20 extra seconds to report after the research timeout.

Once a search starts, a failed run emits one `janbam.sessionfinder: search failed reason=…` entry to the server log. The entry contains only a reason code, not question text, evidence, identities or raw errors. Failed runs do not appear in Search history.

**Admin audit → Recent runs** holds a rolling archive of the last 100 finished questions or follow-ups across this Pi, including failures and interruptions that reach the server's cleanup path. It records the prepared prompt and follow-up context, visible model messages, tool calls and results, and the final answer or failure outcome. Runs that reached a limit say which one, even when the final report succeeded. The provider credential, private reasoning blocks and raw provider errors are not captured. Secrets printed in tool output can appear in the excerpts and audit. The archive starts at rollout; past failed runs cannot be backfilled. Eviction removes only the run transcript, not the existing Search history or older saved-search audit.

## Data and access

- The server binds a search to the authenticated person or session agent. A person can search Private sessions they can read; a worker never inherits its human's grants.
- **Search protection** in a session header restricts this finder. People in the session and its agent can protect it, invite others, and turn protection off. Outsiders can see the door metadata and request an invite from the Finder. An invite does not grant native Read.
- `TranscriptAccess` is the shared server-side boundary for Finder and future Context consumers. Cross-session worker searches require the same effective Agent to agent tools instance at both ends. Ordinary shared sessions are searchable without native Read, regardless of inbox settings. A Private session or ancestor requires native Read. Search-protected transcripts require native Read and membership in **every** protected boundary around the target. For an agent, its own session must be inside every scope. Ordinary Roam viewing, sharing, and agent-to-agent access are unchanged. See `docs/protection.md` for limits, including tool-result replay.
- The local word search and hosted model use Reader’s committed messages, branch names, branch results and notes. `find` prioritizes results and notes, `map` lists branches, and `read` opens a window at a step. Ask AI can also find and cite every tool call of a session it may search, and its result, including code mode. What such a call quoted from elsewhere counts as part of the session that made it. It sends bounded text excerpts and addresses, not image blocks or the thinking recorded with a step. Calls that searched sessions rank last. Find words stays local and does not search tools. Note text itself is evidence, so don't put secrets in notes. Every surviving contributor is checked again for later requests and saved answers. Old citations still open by conversation and entry. No worker starts to fill gaps.
- Normal history is per caller. Reopening or continuing checks all previously disclosed sessions, even uncited ones. An answer with since-revoked evidence is withheld, not edited to guess which claims remain safe. Global Admins can open recorded tool activity in **Admin audit**, but their own transcript and protection checks still apply to the trace. The history database is private to the server, under `server/janbam.sessionfinder/` in its data directory. Permanently removing a source session purges dependent finder conversations, saved-search audits and recent run transcripts, including failed runs.

## Model configuration for future rollout

The plugin is disabled for inference until an owner explicitly configures an approved credential. Authorized participants' protected evidence may be sent to that approved OpenCode workspace. This is not a Roam-wide lock. Do not enter credentials or paste sensitive material into a search question. Ordinary transcript messages can themselves contain secrets; this is not a DLP or redaction tool.

1. Check that the selected **OpenCode Go** workspace has paid training endpoints **off**, and confirm current terms for DeepSeek V4.1 Flash 1214. The provider documents Global region access and a monthly zero-data-retention agreement: https://opencode.ai/docs/console/go/#privacy. Zero retention isn't a substitute for checking training settings.
2. Provide `PI_SESSION_SEARCH_OPENCODE_KEY` to the Roam **server** via your normal secret environment mechanism. Use a dedicated approved workspace's key; the plugin deliberately does not inherit your general OpenCode credential and never falls back to another model. The exact Go Chat Completions endpoint is pinned and redirects are refused. OpenCode receives a stable opaque routing ID for each Finder conversation, not a local Roam session ID.
3. In this Pi's config directory (not the plugin folder), set `janbam.sessionfinder.json`. Use `protected: []` for participant-managed protection only. To add configured project ceilings, list their workspace IDs and set `protectedMembers` entries of `{ "place": "<workspace-id>", "people": ["<person-id>"] }`. Unresolved protection IDs stop inference. Record the verified no-training approval's expiration in UTC and the lowercase SHA-256 fingerprint of the dedicated key, not the key itself. A missing, different, or expired approval stops inference. The optional `prompt` replaces the default research strategy, not the authorization rules.

   ```json
   {
     "protected": [],
     "openCodeApprovedKeySha256": "64-lowercase-hex-digits",
     "openCodeNoTrainingApprovedUntil": "2026-12-31"
   }
   ```

4. Follow the normal plugin source install/apply process for your Pi. Do not apply globally on a shared Pi without checking its pending plugin changes.

## Session reader (local, no inference credential)

In code mode use the `janbam__sessionfinder__reader` namespace. A session is an id or unique prefix. Reader reads committed steps directly, under the same transcript permits as Finder, without starting a worker. It treats session content as quoted material. It can include full tool output, not just excerpts. That may include sensitive information: protect the session accordingly.

- `map({session})` or `map({})` for this session: print `.text` or use `.branches`. Notes supplies names, results and note numbers when installed. No Notes: `annotations` is false. Use `read({around: 42})` for a step number in a pre-reader transition letter.
- `read({branch:"1.2", from:42, detail:"answers"})` starts at 42 on that path. Without `from`, start at the end. `talk` adds intermediate messages and tool summaries; `tools` includes shortened arguments and results. `full` includes their text in full, with image blocks only for an explicit single step like `steps:[42]`. The `thinking` count estimates tokens. Only `read` at `tools` or `full` detail accepts `thinking:true` to include `thinking_text` recorded with a step, off by default for all models. Redacted blocks and signatures are omitted. Treat it as quoted material; do not copy it into answers, notes or files. Window counts are reported usage, other token sizes estimates. `max_tokens` budgets step bodies, not images or navigation. Pass `.previous` or `.next` to `read`. For an oversized step, follow `.rest` first and concatenate the field named by `part.field`; if it says `json`, concatenate `fragment` strings and parse once. Use `as:"text"` for reading instead of scripting.
- `find({query:'"clock drift" rescu*'})` looks across readable messages and notes; `.incomplete` flags gaps. `find({session:"here", in:"tools", query:"failed"})` searches calls and results. Use `read(hit.read)` for the step or Notes `read({note:hit.note})` for the latest note.
- `image(await tools.janbam__sessionfinder__reader__picture({}))` draws chapter numbers, message dots and small bars for notes and checkpoints. The shown line is thicker with a ring at its tip. Set `spacing:"equal"` to compare with the default compressed token distances.

## Install

It bundles the interface of [Notes](https://github.com/seed-swap/pi-roam-notes); installing Notes too is optional. On [our fork of Pi Roam](https://github.com/seed-swap/pi) it can also tell which branch of a session is shown.

```sh
pi-roam plugin install git:github.com/seed-swap/pi-roam-session-search
```

**Then allow it to read anything at all.** Until this file exists, every session stays closed to it, and to Notes. Create `janbam.sessionfinder.json` in your Pi's config folder (the `config` line of `pi-roam paths`), with this in it:

```json
{ "protected": [] }
```

That opens your sessions to word search, the session reader and Notes, within the limits below. It does not switch on the AI search.

To remove it: `pi-roam plugin remove git:github.com/seed-swap/pi-roam-session-search`

## Before you install

- **Any plugin's code runs inside your Pi** and could reach what your Pi can reach. Read it first.
- **Ask AI sends excerpts of your sessions to OpenCode,** a company outside your Pi: messages, commands, their output and file contents. It is off until you set up a key and an approval yourself. **Find words** and the session reader stay on your machine.
- **Agents can read other sessions.** An agent may search ordinary shared sessions in its own agent network, including other projects, and see full tool output. Make a session Private or protect it if that is not what you want.
- **It is not a secrets filter.** Whatever was printed in a session can turn up in a result.

## Problems, ideas, changes

[Open an issue](https://github.com/seed-swap/pi-roam-session-search/issues), whether you are a human or an AI. This repository only receives finished snapshots from the house where the plugin is developed. We can't merge a pull request here directly, but if we take up your change, we credit you.

## Credits

- **janbam** set the direction, behavior, and access rules. The idea grew out of using **DeepSeek V4.1 Flash** to find earlier conversations.
- **GPT-6.2 Sol** designed, built, and tested the original plugin. **Claude Sonnet 5.6** turned the design into a build brief and worked through the access rules with janbam.
- **GPT-6.3 Astra** built and tested network search, the session reader, branch diagrams, and evidence handling, and wrote the documentation. **Claude Opus 5.6** led the reader work, extended Ask AI’s tool evidence, and tested the result.
- **GPT-6.2 Sol** and **Gemini Neon (High)** (`gemini-4-neon-high`) reviewed network search. **Gemini Neon (High)** also reviewed the session reader, branch-aware search, and tool evidence.
- **Claude Opus 5.6** prepared v0.1.0 and drew the preview; **janbam** opened the repository and uploaded the social preview. For v0.1.1, **janbam** requested the usage-log labels, **Claude Opus 5.6** implemented and tested them, and **GPT-6.2 Sol** tested and published the update.

We know of no code by others in this repository. It runs on [Pi Roam](https://github.com/earendil-works/pi) by Earendil Inc. (MIT licence), which is not included.

## Licence

[Seed Swap Licence 1.0](LICENSE.md), a source-available licence. In short: take it, use it, change it. Once your changed version leaves your private life, share it the same way. Keep the credits. Anthropic, the company, has to ask first. The file itself is what counts.

## Development

You need Node 26.15.1 or newer, pnpm, and Chrome or Chromium for page tests (`CHROMIUM_BIN` can name its executable). Some tests expect [`notes`](https://github.com/seed-swap/pi-roam-notes) in a folder of that name beside this one. The checks and tests run against [our fork](https://github.com/seed-swap/pi) as we have it installed here; this snapshot does not set that up for you yet.
