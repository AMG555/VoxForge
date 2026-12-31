use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use voxforge_core::models::AudioContainerFormat;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScriptSegment {
    pub speaker: String,
    pub text: String,
    pub voice_id: Option<String>,
    pub speed: Option<f32>,
    pub pitch: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_duration_ms: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct ExecutionContext {
    pub raw_text: Option<String>,
    /// Cached `raw_text.chars().count()` so per-stage summaries do not scan
    /// the full script text on every node.
    pub raw_text_chars: usize,
    pub input_audio_pcm: Vec<i16>,
    pub background_audio_pcm: Vec<i16>,
    pub input_video_path: Option<String>,
    pub output_video_path: Option<String>,
    pub segments: Vec<ScriptSegment>,
    pub audio_segments: Vec<Vec<i16>>,
    pub master_audio_pcm: Vec<i16>,
    pub sample_rate: u32,
    pub channels: u16,
    pub output_format: AudioContainerFormat,
    pub node_outputs: HashMap<String, serde_json::Value>,
}

impl ExecutionContext {
    pub fn new() -> Self {
        Self {
            raw_text: None,
            raw_text_chars: 0,
            input_audio_pcm: Vec::new(),
            background_audio_pcm: Vec::new(),
            input_video_path: None,
            output_video_path: None,
            segments: Vec::new(),
            audio_segments: Vec::new(),
            master_audio_pcm: Vec::new(),
            sample_rate: 24000,
            channels: 1,
            output_format: AudioContainerFormat::Wav,
            node_outputs: HashMap::new(),
        }
    }

    /// Replace the script text and cache its Unicode scalar count for stage summaries.
    pub fn set_raw_text(&mut self, text: String) {
        self.raw_text_chars = text.chars().count();
        self.raw_text = Some(text);
    }
}

impl Default for ExecutionContext {
    fn default() -> Self {
        Self::new()
    }
}
