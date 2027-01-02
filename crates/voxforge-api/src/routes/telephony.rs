use axum::{http::StatusCode, Json};
use serde::{Deserialize, Serialize};
use voxforge_core::error::ProblemDetails;

#[derive(Debug, Deserialize)]
#[serde(tag = "event")]
pub enum TwilioInboundMessage {
    #[serde(rename = "connected")]
    Connected {
        protocol: Option<String>,
        version: Option<String>,
    },
    #[serde(rename = "start")]
    Start {
        #[serde(rename = "streamSid")]
        stream_sid: String,
        #[serde(rename = "accountSid")]
        account_sid: Option<String>,
        #[serde(rename = "callSid")]
        call_sid: Option<String>,
    },
    #[serde(rename = "media")]
    Media {
        #[serde(rename = "streamSid")]
        stream_sid: String,
        media: TwilioMediaPayload,
    },
    #[serde(rename = "stop")]
    Stop {
        #[serde(rename = "streamSid")]
        stream_sid: Option<String>,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Deserialize)]
pub struct TwilioMediaPayload {
    pub payload: String, // Base64 encoded 8kHz mu-law audio
    #[serde(default)]
    pub track: Option<String>,
    #[serde(default)]
    pub chunk: Option<String>,
    #[serde(default)]
    pub timestamp: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct TwilioOutboundMedia {
    pub event: String,
    #[serde(rename = "streamSid")]
    pub stream_sid: String,
    pub media: TwilioOutboundPayload,
}

#[derive(Debug, Serialize)]
pub struct TwilioOutboundPayload {
    pub payload: String, // Base64 encoded 8kHz mu-law audio
}

/// `GET /v1/telephony/twilio/stream` — Twilio Media Streams gateway.
///
/// The bidirectional ASR → TTS media pipeline is not wired up yet. Upgrading the
/// socket and dropping every inbound packet (the previous behaviour) left callers
/// on dead air with no indication anything was wrong, so the endpoint now refuses
/// the upgrade honestly instead of pretending to connect.
pub async fn twilio_media_stream_handler() -> (StatusCode, Json<ProblemDetails>) {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(ProblemDetails {
            problem_type: "https://www.voxforge.run.place/errors/not-implemented".to_string(),
            title: "Twilio Media Streams Not Implemented".to_string(),
            status: StatusCode::NOT_IMPLEMENTED.as_u16(),
            detail: "The Twilio Media Streams gateway does not yet route caller audio through \
                     the ASR/TTS pipeline. Use POST /v1/audio/speech and POST /v1/audio/transcriptions \
                     directly or via the MCP tools."
                .to_string(),
            instance: "/v1/telephony/twilio/stream".to_string(),
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_twilio_inbound_connected_deserialization() {
        let json = r#"{"event":"connected","protocol":"Call","version":"1.0.0"}"#;
        let msg: TwilioInboundMessage = serde_json::from_str(json).unwrap();
        match msg {
            TwilioInboundMessage::Connected { protocol, version } => {
                assert_eq!(protocol, Some("Call".to_string()));
                assert_eq!(version, Some("1.0.0".to_string()));
            }
            _ => panic!("Expected Connected variant"),
        }
    }

    #[test]
    fn test_twilio_inbound_start_deserialization() {
        let json =
            r#"{"event":"start","streamSid":"MZ123","accountSid":"AC456","callSid":"CA789"}"#;
        let msg: TwilioInboundMessage = serde_json::from_str(json).unwrap();
        match msg {
            TwilioInboundMessage::Start {
                stream_sid,
                account_sid,
                call_sid,
            } => {
                assert_eq!(stream_sid, "MZ123");
                assert_eq!(account_sid, Some("AC456".to_string()));
                assert_eq!(call_sid, Some("CA789".to_string()));
            }
            _ => panic!("Expected Start variant"),
        }
    }

    #[test]
    fn test_twilio_inbound_media_deserialization() {
        let json = r#"{"event":"media","streamSid":"MZ123","media":{"payload":"AQIDBA==","track":"inbound","chunk":"1"}}"#;
        let msg: TwilioInboundMessage = serde_json::from_str(json).unwrap();
        match msg {
            TwilioInboundMessage::Media { stream_sid, media } => {
                assert_eq!(stream_sid, "MZ123");
                assert_eq!(media.payload, "AQIDBA==");
                assert_eq!(media.track, Some("inbound".to_string()));
            }
            _ => panic!("Expected Media variant"),
        }
    }

    #[test]
    fn test_twilio_inbound_unknown_fallback() {
        let json = r#"{"event":"mark","streamSid":"MZ123"}"#;
        let msg: TwilioInboundMessage = serde_json::from_str(json).unwrap();
        match msg {
            TwilioInboundMessage::Unknown => {}
            _ => panic!("Expected Unknown variant for mark event"),
        }
    }

    #[test]
    fn test_twilio_outbound_media_serialization() {
        let outbound = TwilioOutboundMedia {
            event: "media".to_string(),
            stream_sid: "MZ123".to_string(),
            media: TwilioOutboundPayload {
                payload: "AQIDBA==".to_string(),
            },
        };
        let serialized = serde_json::to_string(&outbound).unwrap();
        assert!(serialized.contains(r#""event":"media""#));
        assert!(serialized.contains(r#""streamSid":"MZ123""#));
        assert!(serialized.contains(r#""payload":"AQIDBA==""#));
    }
}
