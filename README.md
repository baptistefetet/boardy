# Boardy

A Discord voice bot for long, story-driven board games played around a table, sessions weeks apart.

- `/boardy` in a voice channel's chat (or while connected to one) brings the bot in. The channel name is the game.
- On joining, it tells the previous session's story through GPT-Live in a theatrical tone.
- It transcribes the whole session (in memory, never recorded to disk).
- Say **« BoardyBot, écoute »** on its own, wait for the rising chime, then ask your question. GPT-Live answers by voice and looks up rules online. Ask follow-ups without repeating the name until the falling chime.
- Say **« BoardyBot, stop »** to interrupt the story or close the conversation. The game transcript continues.
- `/boardy` again ends the session: the bot leaves and posts a summary of the session in the channel chat, written with the previous summaries as context.

The prompts and messages are in French.

## Requirements

- Node.js 22+, on Linux. On ARM64 with GCC ≥ 14, build `@discordjs/opus` with `CFLAGS="-Wno-error=implicit-function-declaration" npm install`.
- An OpenAI API key with access to `gpt-transcribe`, `gpt-live-1.2` and `gpt-6.2-sol`. Typical cost: a few dollars per 5-hour session, mostly rules searches.

## Discord application

In the [Developer Portal](https://discord.com/developers/applications):

1. **New Application**. Use the bot's server display name in place of BoardyBot in both voice commands.
2. **Bot**: *Reset Token* and copy it to `DISCORD_TOKEN`. *Public Bot* off. No privileged intent.
3. **Installation**: *Guild Install* only, *Discord Provided Link*, scopes `bot` and `applications.commands`, permissions *View Channels*, *Connect*, *Speak*, *Send Messages*, *Attach Files*, *Read Message History*.
4. Open the install link and add the bot to your server. To restrict who can use `/boardy`: *Server Settings → Integrations*.

## Install

```bash
git clone https://github.com/baptistefetet/boardy.git
cd boardy
npm install
cp .env.example .env    # fill in DISCORD_TOKEN and OPENAI_API_KEY
npm start
```

For standard pricing on rules searches and summaries, set `SERVICE_TIER=default` in `.env` and restart Boardy. See [`.env.example`](.env.example) for all options.

## Tips

- On the phone in the voice channel, keep echo cancellation on, so the bot does not hear itself.
- Lower noise suppression if distant voices get lost.
