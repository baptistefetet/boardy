# AGENTS.md — boardy

> Code, comments, docs and commit messages are in **English**. The model prompts (`src/prompts.js`) and the bot's Discord messages are in **French**, on purpose.

## What it is

Discord voice bot for long board game sessions played around one table, with a single phone in the voice channel. `/boardy` makes it join; it transcribes the whole session, answers rules questions by voice after a voice command, and posts a summary in the voice channel's chat when `/boardy` is used again. See `README.md` for setup.

## Architecture

- **Stack**: CommonJS, Node ≥ 22 (`fetch`, `FormData`, `process.loadEnvFile`). Dependencies: `discord.js`, `@discordjs/voice` (DAVE end-to-end encryption through its `@snazzah/davey` dependency), `@discordjs/opus`, `ws`. No OpenAI SDK.
- **Everything goes through one OpenAI API key** (`OPENAI_API_KEY`). Models are set in `src/config.js`.

```
src/index.js         Discord client, /boardy command, one GameSession per guild
src/session.js       GameSession: voice connection, recap, per-speaker segmentation, transcript, voice commands, end + summary
src/conversation.js  One GPT-Live exchange: startup context, idle close, search answers logged
src/recap.js         GPT-Live telling the previous summary at session start
src/live.js          GPT-Live primary WebSocket client (session.start … session.closed)
src/audio.js         PCM conversions, WAV, Speaker (GPT-Live PCM → Opus resources on the Discord player)
src/openai.js        gpt-transcribe upload, background Responses call for summaries
src/discord.js       Message chunking, notices, bot message history
src/prompts.js       All French prompts
```

## Session flow

- **Recap**: at start, a GPT-Live call tells the previous summary (the last history message starting with `SUMMARY_TITLE`, then its other Discord chunks), cut to its title and story (`STORY_HEADING`, the whole summary without one): the game state is read in the chat. It is given in a `developer` message so that it speaks first, in a theatrical tone. It hears only silence. Either voice command interrupts it. Its audio comes in real time, and once done it streams near-silence (RMS < 50), so the call closes 5 s after the last voiced chunk (pauses within the story last up to ~2 s). The journal records `[recap] closed (reason)` and, when the call finalizes, `[recap] said` or `[recap] no transcript`. The recap stays out of the game transcript.
- **Audio in**: one Manual-end receive stream per speaker, subscribed on the first `speaking.start` (it fires before the packet is dispatched, so nothing is lost) and again 1 s after a stream dies (a packet failing to decrypt destroys it). Opus → 48 kHz stereo → 24 kHz mono. A segment ends after `SEGMENT_GAP_MS` without packets or at `SEGMENT_MAX_MS`; short or digitally silent segments are never sent.
- **Transcript**: in memory only, `{ at, name, text }` in arrival order (sorted on output). A crash loses the session: accepted. The name is the Discord member, often a whole table.
- **Voice commands** use the server display name read at session start. It is gpt-transcribe's only keyword and can appear on unclear audio. Only a standalone « BoardyBot, écoute » segment opens GPT-Live. `voiceCommand` tolerates spelling slips in the full name and ignores accents and punctuation. « BoardyBot, stop » and its variants (`STOP_WORDS`, also « Boardy, stop ») interrupt the recap or close GPT-Live. Commands are logged with duration and RMS. Late transcriptions cannot override newer commands.
- **GPT-Live** (`gpt-live-1.2`, Sandeul voice) is billed per second open. On `session.started`, `Conversation` plays a rising chime and starts streaming only the caller's live audio, one frame every 20 ms. Silence fills gaps so GPT-Live can detect the end of a turn. Repeating the command selects the new caller and signals readiness again. The first question and direct follow-ups need no name. Startup context is capped at 8,192 rendered tokens by default, hence the character caps in `conversation.js`. Speech is logged and joins the transcript under the bot's name on `session.closed`.
- **Idle close** plays a falling chime `LIVE_IDLE_MS` after activation or the end of a search that held the call open. A search started within that window or during another holding search keeps the call open for up to `LIVE_DELEGATION_TIMEOUT_MS` from its start. Output audio does not reset the timer because GPT-Live streams near-silence when idle. « BoardyBot, stop » closes the call immediately.
- **Rules searches**: GPT-Live delegates every rules question and answers from context only about the game state. They run on OpenAI's side (Responses delegation: `gpt-6.2-sol`, xhigh, `web_search`). The client only reads the nested `response.output_item.done` / terminal events to log the answer. Nothing is posted: GPT-Live speaks it, and its speech joins the transcript.
- **Audio out**: the primary WebSocket has no end-of-audio or interruption event. `Speaker` opens one Opus resource per burst and ends it once drained and quiet. It replaces a dropped resource on the next chunk. Barge-in cannot flush queued audio. The player pauses while the Discord connection is unavailable and resumes queued speech and chimes on Ready. `[voice]` logs connection transitions, time to Ready and player transitions into and out of AutoPaused.
- **End**: `/boardy` again, 3 min alone in the channel, or a lost voice connection (Disconnected for 5 s, any other non-Ready state for 30 s). The bot leaves at once, then waits for pending transcriptions and finalizing conversations, then summarizes. A failed summary posts the transcript as a file: it is the only copy.

## Discord messages

- Campaign context = the bot's own messages in the channel (the summaries), read back without the Message Content intent. Interaction replies and messages starting with `-# ` (notices) are excluded: any bot message that is not campaign context must be one of those.
- All sends suppress embeds and mentions.
- Summaries use a Responses call in background mode with polling: xhigh reasoning can outlast an HTTP request.

## Config

`.env` requires `DISCORD_TOKEN` and `OPENAI_API_KEY`. Optional `SERVICE_TIER` controls rules searches and summaries (see `.env.example`). `.env` is gitignored — the repository is public.
