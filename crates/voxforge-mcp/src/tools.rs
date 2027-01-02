use crate::protocol::{McpPrompt, McpPromptArgument, McpResource, McpTool};

/// Returns the complete registry of MCP tool definitions provided by VoxForge.
pub fn get_mcp_tools() -> Vec<McpTool> {
    vec![
        McpTool {
            name: "synthesize_speech".to_string(),
            description: "Generate speech audio using local TTS engines (Edge-TTS cloud relay, Kokoro, Piper, VoxForge Studio Engine) or cloned voice profiles. Cloning requires a ready cloning-capable neural sidecar or explicit allow_tone_match opt-in. Supports directly writing the output audio file to disk.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "text": {
                        "type": "string",
                        "description": "Text content to speak"
                    },
                    "voice": {
                        "type": "string",
                        "description": "Voice identifier, voice profile ID, or voice name (e.g. en-US-AriaNeural, mock-en-female, Alex Narrator)"
                    },
                    "speed": {
                        "type": "number",
                        "description": "Speaking rate multiplier (0.25 to 4.0). Default is 1.0"
                    },
                    "pitch": {
                        "type": "number",
                        "minimum": -50.0,
                        "maximum": 50.0,
                        "description": "Pitch shift in semitones (-50.0 to 50.0; neural sidecars clamp to +/-24). Default is 0.0"
                    },
                    "language": {
                        "type": "string",
                        "description": "Optional BCP-47/ISO language code (e.g. ml-IN, en-US, arb) for cross-lingual synthesis and native number normalization"
                    },
                    "instruct": {
                        "type": "string",
                        "description": "Optional expressive delivery instruction (e.g. cheerful, whisper, storytelling)"
                    },
                    "seed": {
                        "type": "integer",
                        "description": "Optional deterministic seed for reproducible takes"
                    },
                    "precision": {
                        "type": "integer",
                        "enum": [16, 24, 32],
                        "description": "Optional WAV output bit depth (16, 24, or 32). Default is 16"
                    },
                    "num_step": {
                        "type": "integer",
                        "minimum": 4,
                        "maximum": 64,
                        "description": "Neural cloning only: diffusion/flow sampling steps (4-64). Default is 32 for OmniVoice"
                    },
                    "preprocess_prompt": {
                        "type": "boolean",
                        "description": "Neural cloning only: preprocess the reference prompt (silence trim + punctuation). Default is true"
                    },
                    "split_sentences": {
                        "type": "boolean",
                        "description": "Neural cloning only: split long text into sentence chunks before inference. Default is true"
                    },
                    "sentence_pause_ms": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 5000,
                        "description": "Neural cloning only: pause inserted between sentence chunks in milliseconds. Default is 180"
                    },
                    "isolate_vocals": {
                        "type": "boolean",
                        "description": "Neural cloning only: run optional Demucs vocal isolation on the reference clip. Default is false"
                    },
                    "mastering": {
                        "type": "boolean",
                        "description": "Neural cloning only: apply neural-side mastering. Default is true"
                    },
                    "mastering_profile": {
                        "type": "string",
                        "enum": ["broadcast", "intimate"],
                        "description": "Neural cloning only: mastering profile ('broadcast' or 'intimate'). Default is broadcast"
                    },
                    "allow_tone_match": {
                        "type": "boolean",
                        "description": "Cloned profiles only: explicitly opt in to non-neural Tone Match (Edge-TTS + DSP) when no cloning-capable neural sidecar is ready. Default false (fails closed)."
                    },
                    "output_file": {
                        "type": "string",
                        "description": "Optional local file path to save the generated WAV audio (.wav). Avoids returning large hex/base64 payload in model context."
                    },
                    "output_mode": {
                        "type": "string",
                        "enum": ["hex", "file"],
                        "description": "Output payload mode ('hex' or 'file'). 'file' mode saves audio to disk and returns the file path, preserving model context tokens. Can also be enabled globally via VOXFORGE_MCP_OUTPUT_MODE=files."
                    }
                },
                "required": ["text", "voice"]
            }),
        },
        McpTool {
            name: "clone_voice".to_string(),
            description: "Extract a 512-D handcrafted acoustic feature vector (not a learned neural embedding) from reference audio to create a persistent cloned voice profile. Requires a ready cloning-capable neural sidecar, or explicit allow_tone_match=true for non-neural Tone Match; otherwise fails closed.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "name": {
                        "type": "string",
                        "description": "Display name for the new cloned voice profile"
                    },
                    "reference_audio_base64": {
                        "type": "string",
                        "description": "Base64 or hex-encoded reference audio clip (WAV, MP3, OGG, FLAC, or M4A)"
                    },
                    "reference_audio_path": {
                        "type": "string",
                        "description": "Local filesystem path to reference audio file (.wav, .mp3, .ogg, .flac, .m4a)"
                    },
                    "engine_id": {
                        "type": "string",
                        "description": "Target cloning engine identifier (see list_models, e.g. mock-tts). Defaults to the VoxForge Studio Engine."
                    },
                    "language": {
                        "type": "string",
                        "description": "Primary ISO language code (e.g. en-US) or AUTO to detect from the reference transcript. Default: en-US"
                    },
                    "description": {
                        "type": "string",
                        "description": "Optional human-readable description of voice characteristics"
                    },
                    "reference_transcript": {
                        "type": "string",
                        "description": "Optional exact text transcript of reference audio to improve cloning fidelity. Auto-transcribed via the neural sidecar when omitted"
                    },
                    "allow_tone_match": {
                        "type": "boolean",
                        "description": "Explicitly opt in to non-neural Tone Match (Edge-TTS + DSP) when no cloning-capable neural sidecar is ready. Default false (fails closed)."
                    }
                },
                "required": ["name"],
                "anyOf": [
                    { "required": ["reference_audio_base64"] },
                    { "required": ["reference_audio_path"] }
                ]
            }),
        },
        McpTool {
            name: "refine_voice".to_string(),
            description: "Refine an existing cloned voice profile by incorporating a new reference audio sample. Updates the 512-D handcrafted acoustic feature centroid using weighted averaging and increments the profile version. Neural refinement requires a ready sidecar; Tone Match profiles stay on the explicit non-neural path.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "profile_id": {
                        "type": "string",
                        "description": "ID of the existing voice profile to refine"
                    },
                    "audio_base64": {
                        "type": "string",
                        "description": "Base64 or hex-encoded additional reference audio clip (WAV or PCM)"
                    },
                    "transcript": {
                        "type": "string",
                        "description": "Optional transcript of the new reference audio sample; lets the engine align the merged reference audio with a transcript"
                    }
                },
                "required": ["profile_id", "audio_base64"]
            }),
        },
        McpTool {
            name: "export_voice_profile".to_string(),
            description: "Export a cloned voice profile as a self-contained .voxpersona persona bundle (profile metadata, 512-D acoustic feature vector, prosody defaults, and Base64-inlined reference audio) that can be imported on any machine. Optionally writes the bundle JSON to a local file.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "profile_id": {
                        "type": "string",
                        "description": "ID of the voice profile to export (see list_voices)"
                    },
                    "output_file": {
                        "type": "string",
                        "description": "Optional local path to write the bundle JSON (e.g. voice.voxpersona). When omitted the bundle is returned inline."
                    }
                },
                "required": ["profile_id"]
            }),
        },
        McpTool {
            name: "import_voice_profile".to_string(),
            description: "Import a .voxpersona persona bundle (inline object or local file) and register it as a persistent cloned voice profile, so a voice cloned on one machine can be used on another.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "bundle": {
                        "type": "object",
                        "description": "The persona bundle object (as returned by export_voice_profile)"
                    },
                    "bundle_path": {
                        "type": "string",
                        "description": "Local filesystem path to a .voxpersona/.json bundle file"
                    }
                },
                "anyOf": [
                    { "required": ["bundle"] },
                    { "required": ["bundle_path"] }
                ]
            }),
        },
        McpTool {
            name: "bake_voice_pack".to_string(),
            description: "Bake a portable .voxpack voice pack (manifest + Pocket TTS Multilingual streaming state) from a stored voice profile. Requires the pinned pocket-tts-multilingual model and a neural sidecar running pocket-tts 4.0.1; the baked state is reusable on CPU without re-encoding the reference. Pocket clone quality only (not OmniVoice parity), Malayalam is weaker, and GPU baking/cross-host behavior is unverified until measured.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "profile_id": {
                        "type": "string",
                        "description": "ID of the voice profile to bake (see list_voices)"
                    },
                    "output_file": {
                        "type": "string",
                        "description": "Optional local path to write the .voxpack archive. When omitted the archive is returned Base64-encoded inline."
                    }
                },
                "required": ["profile_id"]
            }),
        },
        McpTool {
            name: "transcribe_audio".to_string(),
            description: "Transcribe audio speech into text or timed subtitles using neural Whisper ASR engines. Accepts file path or base64 data.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "audio_base64": {
                        "type": "string",
                        "description": "Base64 or hex-encoded 16-bit PCM or WAV container"
                    },
                    "audio_path": {
                        "type": "string",
                        "description": "Local filesystem path to input audio or video file (.wav, .mp3, .mp4, .mkv, .webm)"
                    },
                    "model": {
                        "type": "string",
                        "description": "Target ASR model ID (e.g. whisper-base, mock-asr)"
                    },
                    "language": {
                        "type": "string",
                        "description": "Optional ISO language code hint (e.g. en, es)"
                    },
                    "response_format": {
                        "type": "string",
                        "enum": ["json", "verbose_json", "srt", "vtt", "text"],
                        "description": "Transcription output serialization format. Default: json"
                    }
                },
                "anyOf": [
                    { "required": ["audio_base64"] },
                    { "required": ["audio_path"] }
                ]
            }),
        },
        McpTool {
            name: "speech_to_speech".to_string(),
            description: "Translate a source voice recording into a target voice persona: the source is transcribed and re-synthesized in the target voice (content and language are carried over; original timing and cadence are not preserved).".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "source_audio_base64": {
                        "type": "string",
                        "description": "Base64 or hex-encoded source speech audio (WAV, MP3, OGG, FLAC, M4A; WebM/Opus is rejected)"
                    },
                    "source_audio_path": {
                        "type": "string",
                        "description": "Local filesystem path to source speech audio file (WAV, MP3, OGG, FLAC, M4A)"
                    },
                    "target_voice": {
                        "type": "string",
                        "description": "Target voice identifier or profile to convert into"
                    },
                    "speed": {
                        "type": "number",
                        "description": "Speed factor (0.5 to 2.5). Default: 1.0"
                    },
                    "preserve_tempo": {
                        "type": "boolean",
                        "description": "Estimate playback speed from source duration to roughly match source pace (original pauses are not preserved)"
                    },
                    "instruct": {
                        "type": "string",
                        "description": "Optional expressive delivery instruction (e.g. cheerful, whisper, storytelling)"
                    },
                    "allow_tone_match": {
                        "type": "boolean",
                        "description": "Explicitly opt in to non-neural Tone Match (Edge-TTS + DSP) for cloned targets when no cloning-capable neural sidecar is ready. Default false (fails closed)."
                    },
                    "output_file": {
                        "type": "string",
                        "description": "Optional path to save the converted audio directly to disk (.wav)"
                    },
                    "output_mode": {
                        "type": "string",
                        "enum": ["hex", "file"],
                        "description": "Output payload mode ('hex' or 'file'). 'file' mode saves audio to disk and returns the file path, preserving model context tokens."
                    }
                },
                "required": ["target_voice"],
                "anyOf": [
                    { "required": ["source_audio_base64"] },
                    { "required": ["source_audio_path"] }
                ]
            }),
        },
        McpTool {
            name: "execute_pipeline".to_string(),
            description: "Execute a custom DAG pipeline (Canvas-compatible nodes + edges) or a pre-built production template (video_dubbing, audiobook). Returns measured per-stage latency and output summaries.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "template": {
                        "type": "string",
                        "enum": ["video_dubbing", "audiobook"],
                        "description": "Pre-built template to run when 'pipeline' is not provided"
                    },
                    "pipeline": {
                        "type": "object",
                        "description": "Custom pipeline DAG: {id?, name, description?, nodes:[{id, name, node_type, params, position?}], edges:[{id?, from_node, to_node}]}. Node types and params match the Pipeline Canvas.",
                        "properties": {
                            "id": { "type": "string" },
                            "name": { "type": "string" },
                            "description": { "type": "string" },
                            "category": { "type": "string" },
                            "tags": { "type": "array", "items": { "type": "string" } },
                            "nodes": { "type": "array", "items": { "type": "object" } },
                            "edges": { "type": "array", "items": { "type": "object" } }
                        },
                        "required": ["name", "nodes", "edges"]
                    },
                    "title": {
                        "type": "string",
                        "description": "Title / name of the pipeline job (template mode)"
                    },
                    "voice": {
                        "type": "string",
                        "description": "Primary voice identifier to use for the pipeline (template mode)"
                    },
                    "input_text": {
                        "type": "string",
                        "description": "Input script, manuscript, or dialogue text"
                    },
                    "input_audio_base64": {
                        "type": "string",
                        "description": "Optional base64/hex WAV (or raw 16-bit PCM) used as pipeline input audio for ASR/diarization/voice-conversion workflows"
                    },
                    "background_audio_base64": {
                        "type": "string",
                        "description": "Optional base64/hex WAV (or raw 16-bit PCM) used by AudioMux nodes as the background bed"
                    },
                    "output_file": {
                        "type": "string",
                        "description": "Optional path to save the resulting audio (.wav)"
                    },
                    "output_mode": {
                        "type": "string",
                        "enum": ["hex", "file"],
                        "description": "Output payload mode ('hex' or 'file'). 'file' mode saves audio to disk and returns the file path, preserving model context tokens."
                    }
                },
                "anyOf": [
                    { "required": ["template"] },
                    { "required": ["pipeline"] }
                ]
            }),
        },
        McpTool {
            name: "manage_pronunciation".to_string(),
            description: "Manage custom phoneme and word pronunciation dictionary (e.g. SQL -> sequel, domain acronyms).".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["list", "add", "remove", "apply", "import", "export"],
                        "description": "Pronunciation dictionary action"
                    },
                    "term": {
                        "type": "string",
                        "description": "Original term or word (for add or remove)"
                    },
                    "replacement": {
                        "type": "string",
                        "description": "Spoken replacement or phoneme string (for add)"
                    },
                    "note": {
                        "type": "string",
                        "description": "Optional note associated with the entry (for add)"
                    },
                    "text": {
                        "type": "string",
                        "description": "Text to normalize through pronunciation dictionary (for apply)"
                    },
                    "format": {
                        "type": "string",
                        "enum": ["pls", "json"],
                        "description": "Lexicon format for import/export (default: pls)"
                    },
                    "content": {
                        "type": "string",
                        "description": "Serialized lexicon content for import"
                    },
                    "replace": {
                        "type": "boolean",
                        "description": "Replace existing dictionary entries on import (default: false)"
                    },
                    "lang": {
                        "type": "string",
                        "description": "Language code for PLS export (default: en-US)"
                    }
                },
                "required": ["action"]
            }),
        },
        McpTool {
            name: "refine_text".to_string(),
            description: "Clean transcribed or draft speech text by removing conversational filler words ('um', 'uh') and Whisper hallucination loops.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "text": {
                        "type": "string",
                        "description": "Text to refine and clean"
                    },
                    "strip_fillers": {
                        "type": "boolean",
                        "description": "Strip verbal filler words (default: true)"
                    },
                    "strip_hallucinations": {
                        "type": "boolean",
                        "description": "Strip repetitive hallucination loops (default: true)"
                    }
                },
                "required": ["text"]
            }),
        },
        McpTool {
            name: "embed_watermark".to_string(),
            description: "Embed an invisible, spread-spectrum provenance watermark into a WAV audio file or base64 stream.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "audio_base64": {
                        "type": "string",
                        "description": "Base64 or hex-encoded WAV audio data"
                    },
                    "audio_path": {
                        "type": "string",
                        "description": "Local filesystem path to WAV audio file"
                    },
                    "payload": {
                        "type": "integer",
                        "description": "Optional 16-bit payload signature (0 - 65535). Default: 0x5658"
                    },
                    "output_file": {
                        "type": "string",
                        "description": "Optional path to save watermarked WAV audio file"
                    },
                    "output_mode": {
                        "type": "string",
                        "enum": ["hex", "file"],
                        "description": "Output payload mode ('hex' or 'file'). 'file' mode saves audio to disk and returns the file path. Can also be enabled globally via VOXFORGE_MCP_OUTPUT_MODE=files."
                    }
                },
                "anyOf": [
                    { "required": ["audio_base64"] },
                    { "required": ["audio_path"] }
                ]
            }),
        },
        McpTool {
            name: "verify_watermark".to_string(),
            description: "Detect and verify the presence of an invisible cryptographic provenance watermark in an audio recording.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "audio_base64": {
                        "type": "string",
                        "description": "Base64 or hex-encoded WAV audio data"
                    },
                    "audio_path": {
                        "type": "string",
                        "description": "Local filesystem path to WAV audio file"
                    }
                },
                "anyOf": [
                    { "required": ["audio_base64"] },
                    { "required": ["audio_path"] }
                ]
            }),
        },
        McpTool {
            name: "list_voices".to_string(),
            description: "List all available voices across registered TTS engines, portable voice identities, and persistent cloned profiles.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "language": {
                        "type": "string",
                        "description": "Optional language filter (e.g. en, es, fr)"
                    }
                }
            }),
        },
        McpTool {
            name: "list_models".to_string(),
            description: "Browse the local open-weights model catalogue (Piper, Kokoro, Whisper, sidecar models, Silero). Restricted or unverified entries require acknowledge_license.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "type": {
                        "type": "string",
                        "enum": ["tts", "asr", "vad", "diarizer"],
                        "description": "Filter by model domain"
                    },
                    "installed_only": {
                        "type": "boolean",
                        "description": "Filter to only locally installed weight packages"
                    }
                }
            }),
        },
        McpTool {
            name: "install_model".to_string(),
            description: "Download and install an open-weights model package into the local cache directory. Restricted or unverified-licence models require acknowledge_license=true.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "model_id": {
                        "type": "string",
                        "description": "Model identifier to install (e.g. kokoro-v0_19, piper-en-lessac-medium)"
                    },
                    "acknowledge_license": {
                        "type": "boolean",
                        "description": "Explicitly acknowledge restricted or unverified upstream model licence terms (required for non-commercial / unknown-licence models)"
                    }
                },
                "required": ["model_id"]
            }),
        },
        McpTool {
            name: "benchmark_engine".to_string(),
            description: "Trigger latency, throughput, and RTF benchmarking on an engine using the standard test sentence suite.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "engine_id": {
                        "type": "string",
                        "description": "Engine identifier to benchmark (e.g. edge-tts, mock-tts, or an ID returned by list_models)"
                    }
                }
            }),
        },
        McpTool {
            name: "get_cluster_status".to_string(),
            description: "Inspect local hardware accelerator profile (CPU features, RAM, GPU) and distributed worker nodes.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {}
            }),
        },
        McpTool {
            name: "check_audio".to_string(),
            description: "Scan an audio recording or generated take for signal anomalies (clipping runs, extended silence holes >850ms, DC offset drift, or sudden volume jumps). Returns an anomaly report with timestamped warnings.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "audio_base64": {
                        "type": "string",
                        "description": "Base64 or hex-encoded WAV or PCM audio payload"
                    },
                    "audio_path": {
                        "type": "string",
                        "description": "Local filesystem path to WAV audio file"
                    }
                },
                "anyOf": [
                    { "required": ["audio_base64"] },
                    { "required": ["audio_path"] }
                ]
            }),
        },
        McpTool {
            name: "parse_manuscript".to_string(),
            description: "Parse a raw markdown book manuscript or longform article into structured chapters for audiobook production with word counts and duration estimates.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "manuscript_text": {
                        "type": "string",
                        "description": "Full text or markdown content of the book or article"
                    },
                    "title": {
                        "type": "string",
                        "description": "Optional title of the book/work"
                    },
                    "default_voice": {
                        "type": "string",
                        "description": "Default voice ID for the narrator (e.g. en-US-AriaNeural)"
                    },
                    "default_speed": {
                        "type": "number",
                        "description": "Narrator reading speed multiplier (default 1.0)"
                    }
                },
                "required": ["manuscript_text"]
            }),
        },
        McpTool {
            name: "assess_reference_audio".to_string(),
            description: "Analyze a reference voice recording for duration, sample rate, peak/RMS levels, SNR, clipping, silence, clarity rating and cloning recommendations. Mirrors POST /v1/voices/assess.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "audio_base64": {
                        "type": "string",
                        "description": "Base64 or hex-encoded WAV or raw PCM16 audio"
                    },
                    "audio_path": {
                        "type": "string",
                        "description": "Local filesystem path to a WAV or raw PCM16 file"
                    }
                },
                "anyOf": [
                    { "required": ["audio_base64"] },
                    { "required": ["audio_path"] }
                ]
            }),
        },
        McpTool {
            name: "clean_reference_audio".to_string(),
            description: "Clean a reference voice recording with a high-pass rumble filter, silence trim and peak normalization, returning standardized 16-bit mono WAV plus before/after metrics. Mirrors POST /v1/voices/clean.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "audio_base64": {
                        "type": "string",
                        "description": "Base64 or hex-encoded WAV or raw PCM16 audio"
                    },
                    "audio_path": {
                        "type": "string",
                        "description": "Local filesystem path to a WAV or raw PCM16 file"
                    },
                    "high_pass_hz": {
                        "type": "number",
                        "description": "High-pass cutoff in Hz (0..=200, default 80)"
                    },
                    "trim_threshold_dbfs": {
                        "type": "number",
                        "description": "Silence trim threshold in dBFS (-70..=-20, default -45)"
                    },
                    "padding_ms": {
                        "type": "integer",
                        "description": "Silence padding in ms (capped at 500, default 50)"
                    },
                    "target_peak_dbfs": {
                        "type": "number",
                        "description": "Target peak level in dBFS (-12.0..=-0.1, default -1.0)"
                    }
                },
                "anyOf": [
                    { "required": ["audio_base64"] },
                    { "required": ["audio_path"] }
                ]
            }),
        },
        McpTool {
            name: "verify_voice".to_string(),
            description: "Verify whether a generated test take matches a reference voice profile (or supplied reference audio) on pitch, formants and speaker embedding. Mirrors POST /v1/voices/verify.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "test_audio_base64": {
                        "type": "string",
                        "description": "Base64 or hex-encoded WAV or raw PCM16 test audio"
                    },
                    "test_audio_path": {
                        "type": "string",
                        "description": "Local filesystem path to test audio"
                    },
                    "reference_audio_base64": {
                        "type": "string",
                        "description": "Base64 or hex-encoded reference audio"
                    },
                    "reference_audio_path": {
                        "type": "string",
                        "description": "Local filesystem path to reference audio"
                    },
                    "voice_profile_id": {
                        "type": "string",
                        "description": "Stored voice profile ID or name to compare against"
                    }
                },
                "anyOf": [
                    { "required": ["test_audio_base64"] },
                    { "required": ["test_audio_path"] }
                ]
            }),
        },
        McpTool {
            name: "compare_voice_profiles".to_string(),
            description: "Compare two stored voice profiles and report cosine similarity, pitch/formant agreement and same-speaker verdict. Mirrors POST /v1/voices/profiles/compare.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "profile_id_a": { "type": "string", "description": "First voice profile ID" },
                    "profile_id_b": { "type": "string", "description": "Second voice profile ID" }
                },
                "required": ["profile_id_a", "profile_id_b"]
            }),
        },
        McpTool {
            name: "blend_voice_profiles".to_string(),
            description: "Blend two stored voice profiles into a new normalized acoustic profile at a chosen interpolation weight. Mirrors POST /v1/voices/profiles/blend.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "Display name for the blended profile (1-128 chars)" },
                    "description": { "type": "string", "description": "Optional description" },
                    "profile_id_a": { "type": "string", "description": "First voice profile ID" },
                    "profile_id_b": { "type": "string", "description": "Second voice profile ID" },
                    "weight_b": { "type": "number", "description": "Interpolation weight toward profile B (0.0-1.0, default 0.5)" }
                },
                "required": ["name", "profile_id_a", "profile_id_b"]
            }),
        },
        McpTool {
            name: "design_voice".to_string(),
            description: "Design a synthetic voice profile from a natural-language description and optional director controls. Mirrors POST /v1/voices/design.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "prompt": { "type": "string", "description": "Natural-language description of vocal qualities, age, pitch, timbre and pacing" },
                    "name": { "type": "string", "description": "Optional profile display name" },
                    "gender": { "type": "string", "enum": ["male", "female", "neutral"], "description": "Optional gender hint" },
                    "language": { "type": "string", "description": "Optional BCP-47 language code" },
                    "director": {
                        "type": "object",
                        "description": "Optional director controls (-1.0 to 1.0 each)",
                        "properties": {
                            "energy": { "type": "number" },
                            "emotion": { "type": "number" },
                            "pace": { "type": "number" },
                            "intimacy": { "type": "number" },
                            "formality": { "type": "number" }
                        }
                    }
                },
                "required": ["prompt"]
            }),
        },
        McpTool {
            name: "compose_in_character".to_string(),
            description: "Compose a script line in the voice profile's character/persona, returning the composed text and persona used. Mirrors POST /v1/voices/{id}/compose.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "voice_id": { "type": "string", "description": "Voice profile ID" },
                    "prompt": { "type": "string", "description": "Prompt or script line to compose in character" },
                    "persona": { "type": "string", "description": "Optional persona override" }
                },
                "required": ["voice_id"]
            }),
        },
        McpTool {
            name: "dub_script".to_string(),
            description: "Synthesize a multi-speaker dubbing script into a single mixed timeline with gap control, per-line timing, mastering and WAV/PCM output. Mirrors POST /v1/audio/dub.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "script": {
                        "type": "array",
                        "description": "Ordered script lines (max 500)",
                        "items": {
                            "type": "object",
                            "properties": {
                                "speaker": { "type": "string", "description": "Voice ID or cloned profile ID" },
                                "text": { "type": "string", "description": "Line text" },
                                "start_seconds": { "type": "number", "description": "Optional absolute start time (0..=3600)" },
                                "speed": { "type": "number", "description": "Speed multiplier (0.25-4.0, default 1.0)" },
                                "pitch": { "type": "number", "description": "Pitch shift in semitones (-50..50, default 0)" },
                                "language": { "type": "string", "description": "Optional BCP-47 language or AUTO" },
                                "instruct": { "type": "string", "description": "Optional style instruction" },
                                "seed": { "type": "integer", "description": "Optional deterministic seed" }
                            },
                            "required": ["speaker", "text"]
                        }
                    },
                    "gap_ms": { "type": "integer", "description": "Gap between sequential lines in ms (0-60000, default 0)" },
                    "response_format": { "type": "string", "enum": ["wav", "pcm"], "description": "Output audio format (default wav)" },
                    "precision": { "type": "integer", "enum": [16, 24, 32], "description": "WAV bit depth (default 16)" },
                    "mastering": { "type": "boolean", "description": "Apply Broadcast mastering profile (default false)" },
                    "allow_tone_match": { "type": "boolean", "description": "Allow local DSP tone-match fallback for cloned voices" }
                },
                "required": ["script"]
            }),
        },
        McpTool {
            name: "batch_render".to_string(),
            description: "Render up to 200 lines as individual WAV files packaged into a stored ZIP with manifest.json and optional captions.srt. Mirrors POST /v1/audio/batch.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "lines": {
                        "type": "array",
                        "description": "Lines to render (max 200)",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": { "type": "string", "description": "Optional line ID (default line-NNN)" },
                                "voice": { "type": "string", "description": "Voice ID or cloned profile ID" },
                                "speaker": { "type": "string", "description": "Alias for voice" },
                                "text": { "type": "string", "description": "Line text" },
                                "speed": { "type": "number", "description": "Speed multiplier (0.25-4.0, default 1.0)" },
                                "pitch": { "type": "number", "description": "Pitch shift in semitones (-50..50, default 0)" },
                                "language": { "type": "string", "description": "Optional BCP-47 language or AUTO" },
                                "instruct": { "type": "string", "description": "Optional style instruction" },
                                "seed": { "type": "integer", "description": "Optional deterministic seed" }
                            },
                            "required": ["text"]
                        }
                    },
                    "default_voice": { "type": "string", "description": "Fallback voice ID for lines without one" },
                    "gap_ms": { "type": "integer", "description": "Gap between lines in ms (0-60000, default 150)" },
                    "include_srt": { "type": "boolean", "description": "Include captions.srt (default true)" },
                    "zip_name": { "type": "string", "description": "Archive base name (default voxforge-batch)" },
                    "allow_tone_match": { "type": "boolean", "description": "Allow local DSP tone-match fallback for cloned voices" },
                    "output_path": { "type": "string", "description": "Optional path to save the ZIP archive" }
                },
                "required": ["lines"]
            }),
        },
        McpTool {
            name: "manage_jobs".to_string(),
            description: "Manage longform (audiobook) job checkpoints: list, create, resume, complete a chapter, or parse a manuscript. Mirrors /v1/jobs/*.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "create", "resume", "complete", "parse"], "description": "Jobs action" },
                    "job_id": { "type": "string", "description": "Job identifier" },
                    "job_type": { "type": "string", "description": "Job type (e.g. audiobook)" },
                    "title": { "type": "string", "description": "Job or manuscript title" },
                    "chapters": {
                        "type": "array",
                        "description": "Chapters for action=create (max 5000)",
                        "items": {
                            "type": "object",
                            "properties": {
                                "title": { "type": "string" },
                                "text": { "type": "string" },
                                "voice_id": { "type": "string" },
                                "speed": { "type": "number" }
                            },
                            "required": ["title", "text", "voice_id"]
                        }
                    },
                    "chapter_index": { "type": "integer", "description": "Chapter index for action=complete" },
                    "output_path": { "type": "string", "description": "Rendered chapter output path for action=complete" },
                    "sha256": { "type": "string", "description": "Rendered chapter SHA-256 for action=complete" },
                    "duration_ms": { "type": "integer", "description": "Rendered chapter duration in ms for action=complete" },
                    "manuscript_text": { "type": "string", "description": "Raw manuscript for action=parse" },
                    "default_voice": { "type": "string", "description": "Default narrator voice for action=parse" },
                    "default_speed": { "type": "number", "description": "Default narrator speed for action=parse (0.5-2.5, default 1.0)" }
                },
                "required": ["action"]
            }),
        },
        McpTool {
            name: "manage_workers".to_string(),
            description: "Manage distributed cluster worker registrations: list, register, get, delete, or heartbeat. Mirrors /v1/workers/*.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "register", "get", "delete", "heartbeat"], "description": "Workers action" },
                    "worker_id": { "type": "string", "description": "Worker UUID (for get/delete/heartbeat; defaults to new UUID on register)" },
                    "address": { "type": "string", "description": "Worker network address (for register)" },
                    "capacity": { "type": "integer", "description": "Worker capacity (>=1, default 4)" },
                    "models": { "type": "array", "items": { "type": "string" }, "description": "Models hosted by this worker (required for register)" },
                    "hardware": { "type": "object", "description": "Hardware profile for register (see voxforge://hardware)" }
                },
                "required": ["action"]
            }),
        },
        McpTool {
            name: "voice_ci".to_string(),
            description: "Capture and compare voice quality/latency baseline profiles for CI regression checks. Mirrors /v1/voice-ci/*.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "create", "compare"], "description": "Voice CI action" },
                    "engine_id": { "type": "string", "description": "Engine ID for action=create" },
                    "voice_id": { "type": "string", "description": "Voice ID for action=create" },
                    "profile_id": { "type": "string", "description": "Baseline profile ID for action=compare" },
                    "latency_threshold_pct": { "type": "number", "description": "Allowed latency regression percentage (default 20.0)" },
                    "success_threshold": { "type": "number", "description": "Minimum success rate (default 1.0)" }
                },
                "required": ["action"]
            }),
        },
        McpTool {
            name: "run_ab_test".to_string(),
            description: "Run an A/B voice/engine comparison scenario and return latency, audio duration, quality metrics and recommendation; optionally include audio. Mirrors POST /v1/qa/ab-test.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "scenario": {
                        "type": "object",
                        "description": "A/B scenario object (name, text, variant_a, variant_b)",
                        "properties": {
                            "name": { "type": "string" },
                            "text": { "type": "string" },
                            "variant_a": { "type": "object" },
                            "variant_b": { "type": "object" }
                        },
                        "required": ["name", "text", "variant_a", "variant_b"]
                    },
                    "name": { "type": "string", "description": "Scenario name (alternative to scenario object)" },
                    "text": { "type": "string", "description": "Test text (alternative to scenario object)" },
                    "variant_a": { "type": "object", "description": "Variant A synthesis request (alternative to scenario object)" },
                    "variant_b": { "type": "object", "description": "Variant B synthesis request (alternative to scenario object)" },
                    "include_audio": { "type": "boolean", "description": "Include audio_a_base64 and audio_b_base64 in response (default false)" }
                }
            }),
        },
        McpTool {
            name: "manage_voice_identities".to_string(),
            description: "Manage portable voice identities and their engine mappings: list, get, register, or delete. Mirrors /v1/voice-identities/*.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "get", "register", "delete"], "description": "Voice identities action" },
                    "id": { "type": "string", "description": "Voice identity ID (for get/delete or register)" },
                    "display_name": { "type": "string", "description": "Display name (for register)" },
                    "quality": { "type": "string", "description": "Optional voice quality tier" },
                    "style": { "type": "string", "description": "Optional style label" },
                    "accent": { "type": "string", "description": "Optional accent/locale code" },
                    "gender": { "type": "string", "enum": ["male", "female", "neutral"], "description": "Optional gender" },
                    "engine_mappings": { "type": "array", "description": "Engine-to-voice mappings", "items": { "type": "object" } }
                },
                "required": ["action"]
            }),
        },
        McpTool {
            name: "list_asr_engines".to_string(),
            description: "List registered speech-recognition engines with provider and language metadata. Mirrors GET /v1/asr/engines.".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {}
            }),
        },
    ]
}

/// Returns the complete registry of MCP resources available for context inspection.
pub fn get_mcp_resources() -> Vec<McpResource> {
    vec![
        McpResource {
            uri: "voxforge://voices".to_string(),
            name: "Available Voices & Profiles".to_string(),
            mime_type: Some("application/json".to_string()),
            description: Some(
                "Catalogue of all registered TTS voices, language coverage, and cloned profiles"
                    .to_string(),
            ),
        },
        McpResource {
            uri: "voxforge://models".to_string(),
            name: "Model Weights Catalogue".to_string(),
            mime_type: Some("application/json".to_string()),
            description: Some(
                "Open-weights packages (Piper, Kokoro, Whisper, sidecar models, Silero) and installation state"
                    .to_string(),
            ),
        },
        McpResource {
            uri: "voxforge://hardware".to_string(),
            name: "Hardware Acceleration Profile".to_string(),
            mime_type: Some("application/json".to_string()),
            description: Some(
                "Host CPU SIMD extensions, physical RAM, GPU accelerators, and VRAM budget"
                    .to_string(),
            ),
        },
        McpResource {
            uri: "voxforge://cluster".to_string(),
            name: "Distributed Cluster Nodes".to_string(),
            mime_type: Some("application/json".to_string()),
            description: Some(
                "Registered distributed worker nodes, status, and health metrics".to_string(),
            ),
        },
    ]
}

/// Returns pre-built prompt workflows for agent consumption.
pub fn get_mcp_prompts() -> Vec<McpPrompt> {
    vec![
        McpPrompt {
            name: "speech_production".to_string(),
            description: "Prepare and synthesize production-ready narration audio with dictionary normalization".to_string(),
            arguments: vec![
                McpPromptArgument {
                    name: "script".to_string(),
                    description: "Script text to speak".to_string(),
                    required: true,
                },
                McpPromptArgument {
                    name: "voice".to_string(),
                    description: "Voice identifier to use".to_string(),
                    required: false,
                },
            ],
        },
        McpPrompt {
            name: "audio_transcription_and_dubbing".to_string(),
            description: "Transcribe source media and dub into target language/voice using DAG pipeline".to_string(),
            arguments: vec![
                McpPromptArgument {
                    name: "media_path".to_string(),
                    description: "Path to video or audio file".to_string(),
                    required: true,
                },
                McpPromptArgument {
                    name: "target_voice".to_string(),
                    description: "Target voice identifier".to_string(),
                    required: true,
                },
            ],
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every tool that consumes caller audio accepts it either inline
    /// (`*_base64`) or as a path (`*_path`); the handler rejects a call with
    /// neither, so the schema must advertise that with an `anyOf` or a
    /// schema-validating client cannot catch the mistake before the call.
    #[test]
    fn audio_tools_require_one_audio_source() {
        let tools = get_mcp_tools();
        let cases: &[(&str, &[&str])] = &[
            ("transcribe_audio", &["audio_base64", "audio_path"]),
            (
                "clone_voice",
                &["reference_audio_base64", "reference_audio_path"],
            ),
            (
                "speech_to_speech",
                &["source_audio_base64", "source_audio_path"],
            ),
            ("embed_watermark", &["audio_base64", "audio_path"]),
            ("verify_watermark", &["audio_base64", "audio_path"]),
            ("check_audio", &["audio_base64", "audio_path"]),
            ("assess_reference_audio", &["audio_base64", "audio_path"]),
            ("clean_reference_audio", &["audio_base64", "audio_path"]),
            ("verify_voice", &["test_audio_base64", "test_audio_path"]),
        ];
        for (name, props) in cases {
            let tool = tools
                .iter()
                .find(|t| &t.name == name)
                .unwrap_or_else(|| panic!("tool {name} not found"));
            let any_of = tool
                .input_schema
                .get("anyOf")
                .and_then(|v| v.as_array())
                .unwrap_or_else(|| panic!("{name} schema has no anyOf"));
            let advertised: Vec<String> = any_of
                .iter()
                .flat_map(|alt| alt.get("required").and_then(|v| v.as_array()).cloned())
                .flat_map(|arr| arr.into_iter())
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect();
            for p in *props {
                assert!(
                    advertised.iter().any(|a| a == p),
                    "{name} anyOf is missing {p} (advertised: {advertised:?})"
                );
            }
        }
    }

    /// Every REST-parity extended tool must be advertised with a unique name
    /// and an object input schema; the total registry is 20 core + 15 extra.
    #[test]
    fn tool_registry_covers_extended_surface() {
        let tools = get_mcp_tools();
        assert_eq!(tools.len(), 35);
        let mut names: Vec<&str> = tools.iter().map(|t| t.name.as_str()).collect();
        names.sort_unstable();
        let before = names.len();
        names.dedup();
        assert_eq!(names.len(), before, "duplicate tool names: {names:?}");

        let extended = [
            "assess_reference_audio",
            "clean_reference_audio",
            "verify_voice",
            "compare_voice_profiles",
            "blend_voice_profiles",
            "design_voice",
            "compose_in_character",
            "dub_script",
            "batch_render",
            "manage_jobs",
            "manage_workers",
            "voice_ci",
            "run_ab_test",
            "manage_voice_identities",
            "list_asr_engines",
        ];
        for name in extended {
            let tool = tools
                .iter()
                .find(|t| t.name == name)
                .unwrap_or_else(|| panic!("extended tool {name} is not registered"));
            assert!(
                tool.input_schema.get("type").and_then(|v| v.as_str()) == Some("object"),
                "{name} must advertise an object input schema"
            );
            assert!(
                !tool.description.trim().is_empty(),
                "{name} must have a description"
            );
        }

        let pron = tools
            .iter()
            .find(|t| t.name == "manage_pronunciation")
            .unwrap();
        let actions = pron.input_schema["properties"]["action"]["enum"]
            .as_array()
            .unwrap();
        for needed in ["list", "add", "remove", "apply", "import", "export"] {
            assert!(
                actions.iter().any(|a| a.as_str() == Some(needed)),
                "manage_pronunciation schema missing action '{needed}'"
            );
        }
    }
}
