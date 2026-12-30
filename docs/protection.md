# Search protection

**Private** is native Roam sharing. **Search protection** is an additional Finder and Context boundary. It is not a Pi-wide lock. Native transcript viewing, ordinary agent-to-agent calls, existing copies, and server/root access are unchanged. Context can consume the shared `TranscriptAccess` server contract; there is no installed Context integration in this repository.

## Agent searches

Finder lets a worker search ordinary shared sessions in its own agent network, including other projects. The nearest visible Agent to agent tools instance defines that network. The caller must have Use on it, and at least one of send, answer or stop must be enabled. Overriding it separates the two sides; disabling inheritance without a replacement leaves no network. Closing a messaging inbox does not opt out of search. To exclude a session from ordinary network searches, use Search protection or make it Private.

This permission covers Reader transcripts, notes and branches but does not grant native Read. Reader can open tool results. Local Find words excludes tools; Ask AI may send excerpts of any tool call and its result, including code mode, to OpenCode. Hosted evidence excludes the thinking recorded with a step. Access to a session includes what it has seen: a result that quotes a protected session is evidence of the session that made the call, for everyone who may read that one. Protect such a session too. A Private target or ancestor still requires native Read. A protected target or ancestor additionally requires membership. The network check applies even to an agent with explicit Read at another session. Own-session searches and people still use native Read and any applicable protection checks.

## Session rooms

From a session header, any person who is currently present and has native Read can turn protection on. The mark enrolls the people present at that point and the session's own agent. Its own agent can also mark the room. Ordinary role changes do not enroll anyone, including a global Admin. For future reads, native Read and Finder membership are both required. Current participants (people or the session's own agent) can invite or turn off protection. Turning it off clears the room's Finder membership and outstanding requests.

The Finder's **Protected sessions** directory publishes only each marked live session's project name (if any), session name and ID to signed-in callers. A knock is a one-way request. It does not create a Roam turn, grant access, or let its sender inspect the inbox. Participants open the inbox explicitly and see the supplied message as untrusted outsider text alongside its authenticated account ID. They can dismiss requests without granting access. An approved person invitation grants Finder membership only; native Share/Read must already exist or be granted separately. An outside worker's own session cannot be enrolled in a protected session's transcript boundary. It may knock, but the reply cannot carry the protected transcript into that other session.

## Project ceilings and inference

An operator can configure an additional protected project scope. Workers located within it still need native Read. People must be explicitly enrolled in the configured scope. A Room invitation cannot override a protected ancestor; the room inbox is for session rooms, not project configuration. The operator's configuration remains separate from the participant's ability to mark their session.

Hosted research uses live authorization for every dependency (including uncited evidence), an unexpired no-training approval tied to the dedicated OpenCode key, and a pinned endpoint. Protected sources may go to that model for a caller who already belongs in every scope. For agents, their own session must also sit inside every scope for protected evidence to be returned. Agent results are normal Roam tool results: the plugin does not police the calling session's provider settings, future moves, storage, replay, or ordinary readers. Do not treat this as end-to-end containment.
