# Voice `[confirmed]`

How cogmo handles voice messages — speech-to-text on inbound, text-to-speech on outbound — across pluggable providers (OpenAI, ElevenLabs, Cartesia, Deepgram, …).

## Problem

Telegram is the primary channel and ships first-class voice clips (OGG/Opus). Users want to:

1. Send a voice message → cogmo transcribes it and treats it as a normal text turn
2. Receive a voice reply when their input was voice (modality mirroring), or always, or never

Voice providers are commodity and differ in price and quality, so the operator swaps them as they swap LLM providers ([providers.md](providers.md)): without touching the agent loop or the transport.

## Architecture

### Cascade of decisions `[confirmed]`

Voice slots into the existing pipeline at four points, each consistent with how the rest of the system handles its concerns:

| Concern | Mechanism | Location |
|-|-|-|
| **Capability** | the adapter implements `sendVoice` | Telegram and Direct do; the web adapter doesn't |
| **Cost ceiling** | per-channel column | `channels.voice_max_reply_chars` |
| **User preference** | profile default + per-conversation override | `profiles.voice_mode`, nullable `conversations.voice_mode` |
| **Per-turn resolution** | pure helper called at turn-start | `resolveVoiceMode(...)` |

The agent loop stays modality-agnostic in terms of state; the turn's context states the reply modality, and a standing system-prompt section says how to write for voice. Voice mode is decided **once at turn-start** (frozen in `turn_inputs`) and consumed in two places: (a) the turn context, (b) delivery-time TTS branching.

### Provider interfaces `[confirmed]`

`TtsProvider` and `SttProvider` (`src/voice/types.ts`). Two interfaces (not one combined `VoiceProvider`) so an operator can use OpenAI for STT (cheap, accurate) and ElevenLabs for TTS (better voice character) independently.

### Provider implementations

| Class | Provides | Notes |
|-|-|-|
| `OpenAIVoiceProvider` | TTS + STT | `gpt-4o-mini-tts` / `gpt-4o-mini-transcribe`; reuses the `openai` SDK already in the project; OGG/Opus directly via `response_format: "opus"` (no ffmpeg needed). Used for both `tts_provider = 'openai'` and `'openai_compatible'` (e.g. Groq, self-hosted relays — anything serving `/v1/audio/{speech,transcriptions}`); the only difference is whether `baseURL` is required. |
| `ElevenLabsTtsProvider` | TTS only | Pluggable for users who prefer 11labs quality; OGG output via `output_format=opus_48000_128`. Uses `fetch` directly — the official SDK is heavy and the API surface is one POST, so a hand-rolled client carries less weight than a runtime dependency. |
| `DeepgramSttProvider` *(deferred)* | STT only | Optional; Nova-3 for higher accuracy on noisy inputs |

`VoiceProviderResolver` constructs them at runtime, and the setup wizard for its probe, so another provider is a branch in each and an enum value.

### Hot reload `[confirmed]`

`voice_config` is read **per turn** by `VoiceProviderResolver` (`src/voice/resolver.ts`) — not once at boot. It hashes the row and both decrypted keys, and rebuilds the cached `VoiceBundle` when the hash changed. So a new voice id, model, provider, or a key rotated under the same `secret_id` takes effect on the next message, with no restart.

The bundle serves three places in a turn: STT and the voice-mode decision, both in `prepareTurn`, and TTS in each `voice` row's `deliverToSession`. Each activity attempt resolves it afresh, so a retry picks up an operator's change. The transcript is stored with the turn's user row, so a retry after that commit doesn't bill STT again. `deliverToSession` keeps only its outcome, so each attempt synthesizes again: TTS is billed once per attempt, per voice session.

### Configuration `[confirmed]`

Credentials live in the `secrets` table, with no environment-only path ([decisions.md](decisions.md)). A singleton table holds the active voice config:

```sql
CREATE TYPE tts_provider_type AS ENUM ('openai', 'openai_compatible', 'elevenlabs');
CREATE TYPE stt_provider_type AS ENUM ('openai', 'openai_compatible');

voice_config (
  id              UUID PK,
  tts_secret_id   UUID NOT NULL FK → secrets,
  stt_secret_id   UUID NOT NULL FK → secrets,
  tts_provider    tts_provider_type NOT NULL,
  tts_model       TEXT NOT NULL,                      -- 'gpt-4o-mini-tts' / 'eleven_turbo_v2_5'
  tts_voice       TEXT NOT NULL,                      -- 'alloy' / an ElevenLabs voice id
  tts_base_url    TEXT,                               -- NOT NULL for openai_compatible, NULL otherwise (CHECK)
  stt_provider    stt_provider_type NOT NULL,
  stt_model       TEXT NOT NULL,                      -- 'gpt-4o-mini-transcribe' / 'whisper-large-v3'
  stt_base_url    TEXT,                               -- NOT NULL for openai_compatible, NULL otherwise (CHECK)
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
)
```

**Singleton:** at most one row, held by a `singleton boolean NOT NULL DEFAULT TRUE` column with `UNIQUE` and `CHECK (singleton = TRUE)`. The wizard creates the row when the operator opts into voice; `getVoiceConfig` returns `undefined` when voice is unconfigured, and would take the newest row if the constraint were bypassed. If several voice configs are ever needed (a voice per profile, a provider per channel), promote it to `voice_providers` + `voice_models`, like `llm_providers` + `model_providers`.

**Credential entry.** The wizard configures TTS and STT independently, each with a provider-type select and (for `openai_compatible`) a base-URL prompt. When both directions hit the same provider type and base URL, the wizard offers a "use the same key" shortcut and stores one `secrets` row referenced by both FKs. A shared key is one secret: `openai_voice_key` for OpenAI, `voice_tts_key` for a compatible provider. Otherwise two are stored, `voice_tts_key` and `voice_stt_key`. The wizard makes one billed TTS call before saving; it doesn't check STT.

### Data model `[confirmed]`

| Column | Type | Meaning |
|-|-|-|
| `channels.voice_max_reply_chars` | `INT NOT NULL DEFAULT 700` | per-channel cost ceiling |
| `profiles.voice_mode` | `voice_mode NOT NULL DEFAULT 'auto'` | the profile's preference; `pgEnum`: `auto`, `always`, `never` |
| `conversations.voice_mode` | `voice_mode`, nullable | the conversation's override, set by `/voice`; NULL = follow the profile |

`voice_mode` semantics:
- `auto` (profile default) — mirror inbound modality. Voice in → voice out. Text in → text out.
- `always` — TTS every assistant message regardless of inbound type.
- `never` — text-only, even if inbound was voice.

**No `inbound_messages.source_type` column.** Modality lives in the content: a voice message is a `voice` content block, so a column would repeat it.

**Resolution at turn-start** (`resolveVoiceMode`, `src/voice/mode.ts`): text only when no session the reply goes to has an adapter with `sendVoice`, or voice isn't configured. Otherwise the conversation's mode, or the profile's when it has none, decides: `never` is text, `always` is voice, and `auto` follows the last inbound. A pipeline stage's turn never replies by voice.

It is decided once per turn and used twice: the turn context tells the agent, which shapes its answer for speech, and delivery synthesizes it.

### Inbound content shape `[confirmed]`

A `voice` block in `InboundContentSchema` (`src/agent/conversation/inbound-content.ts`) holds the clip's `AttachmentStore` key, its media type, its duration when the adapter knows it, and `forwarded` for someone else's clip. The row is append-only: the clip's path stays in it for audit and later re-transcription.

`contentToBlocks` turns the block into a `voice_ref`, which only the orchestrator sees. `prepareTurn` transcribes it (`transcribeVoice`, below) and replaces it with a `text` block, so the LLM reads a transcript like any other user text, never audio. A forwarded clip's transcript is forwarded text ([transport/telegram.md](transport/telegram.md#forwarded-messages)).

**Modality detection** for `auto` mode is purely structural: the orchestrator scans the most recent inbound row's content; presence of a voice block the user recorded = `lastInboundWasVoice = true`. A forwarded voice block doesn't count (`isVoiceContent`).

### Inbound flow (Telegram voice → text)

```
bot.on("message:voice")   // not message:audio: a music file isn't transcribed, and doesn't turn `auto` to voice
  ↓ downloadTelegramFile (existing helper, validates file_path + response.ok)
  ↓ transport.uploadAttachment(buffer, "audio/ogg")
  ↓ emit inbound: [{ type: "voice", path, mediaType: "audio/ogg", durationMs }]

handle-message orchestrator (per-turn):
  ↓ inboundBlocks = contentToBlocks(...)  → has voice_ref
  ↓ prepareTurn → transcribeVoice:
       for each voice_ref:
         bytes = attachments.download(ref.path)
         { text } = sttProvider.stt({ audio: bytes, mediaType: ref.mediaType })
  ↓ the transcripts are stored with the turn's user row
  ↓ feeds Message[] to the turn's model calls as normal user text
```

**Why orchestrator-side STT, not adapter-side:**
- **Retry semantics:** STT is a paid LLM-adjacent call. Failure inside a grammY handler drops the inbound on the floor. Inside `prepareTurn`, the activity's retry policy covers it, and once the user row holds the transcript a retry reads it back.
- **Audit + re-transcription:** OGG persists in `AttachmentStore` indefinitely. A future Observer can re-transcribe with a better model, a language hint, or a domain-specific vocabulary.
- **Domain-vs-infra split:** a billable model call is domain logic, not an adapter's.

### Outbound flow (text → Telegram voice) — Option B `[confirmed]`

**Voice plus transcript** — text streams normally to the Telegram message edit-loop, then the voice clip arrives as a follow-up. Mirrors the image-generation pattern (text + photo). Trade: mildly noisy (user gets both modalities), but TTS failures don't strand the user — text is already delivered.

```
the turn ends → a session whose adapter has sendVoice gets a `voice` row in reply_deliveries, if voiceMode:
  `owed`, or `skipped` (`no_text`) when the reply has no text
  ↓ deliverToSession takes the `owed` row
      if reply.text.length > the smallest voice_max_reply_chars of the conversation's channels and the session's own:
        // Above cap → text-only fallback with one-line note
        "(text reply too long for voice — see above)"
      else:
        ttsProvider.tts({ text: reply.text, voice, model, format: "ogg" })
        ↓ bot.api.sendVoice(chatId, new InputFile(audio, "voice.ogg"))
```

The cap is a UX/cost fail-safe — the voice guidance should keep replies short already; the cap catches cases where the model ignores it. **No chunked-voice-plus-text-remainder mode** — simpler failure mode, fewer edge cases. 700 chars ≈ 60s of speech at conversational pace.

For batch delivery (Direct CLI, future channels): the same `voice` row and code path, for each session whose adapter supports voice.

### Prompt injection `[confirmed]`

The turn's voice decision (`voiceMode`, frozen in the turn's `turn_inputs`) is data in the turn's context block: `Reply modality: voice` or `Reply modality: text`, on the turn's user message and stored with it. The style guidance (keep it short, no markdown, don't narrate background work) is a standing section of every system prompt (`TURN_CONTEXT_GUIDANCE` in `src/agent/turn-context.ts`) that applies when a turn says `voice`. `DefaultPromptSource.assemble` takes no voice input (see [prompt-caching.md](prompt-caching.md) → System Prompt Snapshot).

### `/voice` Telegram command `[confirmed]`

```
/voice                    — show the conversation's override, or "follow profile default"
/voice auto               — mirror inbound modality
/voice always             — TTS every reply
/voice off | /voice never — text only
/voice clear              — clear conversation override; follow profile default
```

Per-conversation. Mutates `conversations.voice_mode` through `Transport.conversations.setVoiceMode(handle, conversationId, mode | null)`, with an identity check and a check that the user owns the conversation. The mode is accepted whatever the channel: a session whose adapter has no `sendVoice` gets text only, without an error.

## Edge cases & policies `[confirmed]`

- **Long replies.** See above. Cap = `channels.voice_max_reply_chars` (default 700, ~60s of speech). Above cap → text reply already streamed, plus the note above. No splitting.
- **Generated artifact + voice.** Agent calls `send_document` while in voice mode. The document goes through `sendDocument`; voice plays only the reply's text.
- **Mixed turn (voice in, image out).** Three Telegram messages: streamed text, photo, voice clip.
- **Voice in while the mode is `never`.** STT still runs, since the turn needs the text; the reply is text, with no hint that voice replies are off.
- **Voice config absent.** No voice_config row → `resolveVoiceMode` returns false unconditionally. Voice messages still arrive (they're content blocks); `prepareTurn` reads a voice batch with no speech-to-text configured as `auth` ([turn-workflow.md → Activities](turn-workflow.md#activities)), so the turn pauses, the user gets a notice, and the conversation's later messages wait until voice is configured. If the pause runs out after 24 hours the turn fails, and the next one pauses on the same voice message. Known gap, in `todo.md`.
- **Cost runaway.** No automatic budget cap. The operator lowers `channels.voice_max_reply_chars`, or turns voice off with `/voice off` in a conversation. `UPDATE profiles SET voice_mode = 'never'` changes only conversations without a mode of their own. A daily cost ceiling is not built (`todo.md`).

## Telegram-specific encoding

The Telegram adapter sends OGG/Opus as a voice clip (`sendVoice`). OpenAI's TTS supports `response_format: "opus"` returning OGG/Opus directly — no ffmpeg dependency. ElevenLabs supports `output_format=opus_48000_128` similarly.

For any other format (a provider that returns only MP3, say), the Telegram adapter sends a regular audio file with `sendAudio`: still playable, without the voice-bubble UI. No ffmpeg is bundled.

## Latency

TTS adds roughly half a second to a second after the agent finishes; it doesn't slow the agent. STT on a Telegram-sized clip is about as fast and runs inside `prepareTurn`.

## Tests

**Integration tests** use `createOpenAIVoiceFetch` (`src/test/openai-voice-mock.ts`), since `@copilotkit/aimock` doesn't speak `/v1/audio/*`: a `fetch` given to the OpenAI SDK that records and replays the two audio endpoints from `test/fixtures/voice/`, and answers a call it has no fixture for with a 503.

## Ecosystem context

An orchestrator that decides the modality while the agent stays in text with a style hint, and separate TTS and STT providers, are the common pattern in Pipecat, LiveKit Agents, Vapi and Retell.

Realtime APIs (OpenAI Realtime, Gemini Live) are deliberately skipped: Telegram's Bot API only takes asynchronous clips, not audio streams. A channel that needs realtime is a separate adapter shape, not a redesign.
