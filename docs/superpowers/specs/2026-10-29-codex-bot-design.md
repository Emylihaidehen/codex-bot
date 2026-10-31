# Codex-BOT Design Specification

**Date:** 2026-10-29  
**Status:** Approved by user; implementation plan prepared
**Upstream reference:** `upstream/DS-Bot` (`ds-bot` 0.2.3, Apache-2.0)

**Implementation plan:** `docs/superpowers/plans/2026-10-29-codex-bot.md`

## Goal

Build a local Codex plugin that provides a small team of named Bots with separate persistent Codex conversations, bot-to-bot messaging, group chats, and durable memory. The plugin runs in Codex and uses the local Codex App Server for each Bot's agent loop.

## Scope

The first release includes:

- A default Main Bot named Chief.
- Bot creation, profile updates, archiving, and roster listing.
- One durable private Codex thread per Bot.
- Bot-to-Bot messages routed through the plugin.
- Group creation and listing, `@Name` routing, admin-first or all-members reply modes, and a maximum of six Bot replies per group post.
- One durable group thread per member per group. A group's transcript is supplied to each member's group thread; a Bot's private thread is never included.
- Explicit memory tools with one team memory and one Markdown file per Bot.
- Workspace selection per Bot. New Bots default to a private directory under the Codex-BOT data folder; users can set a project path when they want a Bot to work in a repository.
- A Codex Skill that guides setup, tool order, group routing, and memory behavior.
- A local Codex plugin marketplace entry so the user can install the plugin from this repository.

The first release does not include a custom sidebar UI, avatars or themes, scheduled tasks, browser partitions, secret storage, usage analytics, automatic memory review, or cross-machine sync.

## Architecture

The Git repository lives at `M:\Codex-bot`. The upstream DS-Bot 0.2.3 repository snapshot stays under `upstream/DS-Bot` as read-only reference material, with its `LICENSE` and `NOTICE` retained. Codex-BOT's own plugin is kept under `plugin/`.

The plugin package contains a Codex compatibility manifest, a local marketplace manifest, a Node.js MCP server, and `skills/codex-bot/SKILL.md`. The MCP server uses Node.js built-ins and supports the MCP stdio methods required for tool listing and calls. It starts `codex app-server` as a child process and speaks its newline-delimited JSON-RPC protocol.

Each Bot profile stores a stable Codex thread ID. Each group stores a separate thread ID for each member. App Server threads hold persistent conversation history; the plugin state stores the roster, group transcript, model choice, workspace path, and memory references. When a Bot is archived, its profile and memory move to an archive folder; the Codex thread is left intact.

The user remains the team owner. Chief is the default coordinator. Chief's private thread uses a dedicated Codex App Server with a management-only MCP server exposing Bot/group listing, creation, archival, and public group messaging; other Bot private threads and all group threads use an App Server without that management MCP. The management server cannot send Bot private messages, update Bots, or handle approvals, preventing recursive Bot calls. Archiving removes a Bot from the active roster while preserving its configuration, memory, and Codex threads.

The model defaults to the user's configured Codex model. A Bot can store an explicit model override. The App Server process uses the user's local Codex configuration and login.

## Data and concurrency

The data folder is `%USERPROFILE%\.codex-bot` by default and can be changed with `CODEX_BOT_HOME`. It contains an atomic `state.json`, a memory directory, and per-Bot workspaces. Bot memory and team memory are Markdown. Memory is treated as data, never as instructions; the first release saves only when a user or Bot explicitly calls the memory tools.

A process lock protects shared state from concurrent MCP server instances. Only one active turn may use a given Bot thread at a time. Busy or stale locks produce an actionable error rather than overwriting state.

## Tool surface

The MCP server exposes focused tools for:

- Listing, creating, updating, and archiving Bots.
- Listing and creating groups.
- Sending a private message to a Bot.
- Posting a user message to a group and collecting member replies.
- Reading and updating Bot or team memory.
- Listing and resolving pending App Server approvals.

The Skill tells Codex to resolve names against the roster, send a group post once, honor `@Name`, keep private and group context separate, and cap each group post at six Bot replies.

## Approval and failure behavior

The plugin never approves App Server actions automatically. It holds approval requests in the active App Server process and returns a pending action summary; the user can inspect the request and explicitly approve or reject it with a later tool call. If that process stops before the decision, the request is treated as expired and is never approved automatically. If App Server is missing, not initialized, unauthenticated, or returns a failed turn, the tool reports the failure and keeps the Bot's saved state available for retry.

Before any thread starts, the server validates the workspace path. The App Server receives the selected workspace and uses the user's Codex sandbox and approval configuration. Bot output and group messages are untrusted content and cannot change the plugin's permission rules.

## Installation and distribution

The repository's local marketplace exposes `codex-bot` from `./plugin`. Installation uses `codex plugin marketplace add` followed by `codex plugin add codex-bot@codex-bot`. This first release targets local Codex desktop/CLI use with a local stdio MCP server. Public plugin submission is out of scope.

## Acceptance criteria

- Codex can discover and install `codex-bot` from the repository's local marketplace.
- The Skill teaches the Bot workflow and appears with the installed plugin.
- Creating a Bot stores its profile and a durable App Server thread ID.
- Sending follow-up messages resumes the same Bot thread.
- A group post delivers the correct transcript to each member's group thread, honors mentions and reply mode, and never includes the Bot's private conversation.
- Bot and team memory survive MCP server restarts and are read as data.
- Concurrent requests cannot silently overwrite state or run the same Bot thread at once.
- App Server approval requests remain pending until an explicit user decision.
- Upstream license and attribution files remain in the repository.
