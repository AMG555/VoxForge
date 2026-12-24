pub(super) fn encode_base64_bytes(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

pub(super) fn sidecar_header_opt(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

pub(super) fn parse_sidecar_warnings_header(raw: &str) -> Vec<String> {
    raw.split(" | ")
        .map(|part| part.trim())
        .filter(|part| !part.is_empty())
        .map(ToString::to_string)
        .collect()
}

/// True when the bytes carry a compressed audio container/codec signature.
pub(super) fn looks_like_compressed_audio(bytes: &[u8]) -> bool {
    bytes.starts_with(b"OggS")
        || bytes.starts_with(b"fLaC")
        || bytes.starts_with(b"ID3")
        || bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3])
        || (bytes.len() >= 12 && &bytes[4..8] == b"ftyp")
        || (bytes.len() >= 2 && bytes[0] == 0xFF && (bytes[1] & 0xE0) == 0xE0)
}

/// Decode in-memory compressed audio (MP3, OGG/Vorbis, FLAC, M4A/AAC/ALAC) to mono PCM16.
pub(super) fn decode_compressed_audio_to_pcm16(
    bytes: &[u8],
) -> std::result::Result<(Vec<i16>, u32), String> {
    use std::io::Cursor;
    use symphonia::core::audio::SampleBuffer;
    use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
    use symphonia::core::errors::Error as SymphoniaError;
    use symphonia::core::formats::FormatOptions;
    use symphonia::core::io::MediaSourceStream;
    use symphonia::core::meta::MetadataOptions;
    use symphonia::core::probe::Hint;

    let cursor = Cursor::new(bytes.to_vec());
    let mss = MediaSourceStream::new(Box::new(cursor), Default::default());
    let mut hint = Hint::new();
    if bytes.starts_with(b"OggS") {
        hint.with_extension("ogg");
    } else if bytes.starts_with(b"fLaC") {
        hint.with_extension("flac");
    } else if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        hint.with_extension("m4a");
    } else if bytes.starts_with(b"ID3")
        || (bytes.len() >= 2 && bytes[0] == 0xFF && (bytes[1] & 0xE0) == 0xE0)
    {
        hint.with_extension("mp3");
    }

    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| format!("unsupported or malformed compressed audio: {e}"))?;
    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| "compressed audio contains no decodable track".to_string())?;
    let track_id = track.id;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| format!("no decoder available for compressed audio: {e}"))?;

    let mut pcm_samples: Vec<i16> = Vec::new();
    let mut sample_rate = 24_000u32;
    let mut channels = 1usize;

    loop {
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            Err(SymphoniaError::IoError(ref err))
                if err.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break
            }
            Err(SymphoniaError::ResetRequired) => break,
            Err(e) => return Err(format!("error reading compressed audio packet: {e}")),
        };
        if packet.track_id() != track_id {
            continue;
        }
        match decoder.decode(&packet) {
            Ok(audio_buf) => {
                let spec = *audio_buf.spec();
                sample_rate = spec.rate;
                channels = spec.channels.count().max(1);
                let mut sample_buf = SampleBuffer::<i16>::new(audio_buf.capacity() as u64, spec);
                sample_buf.copy_interleaved_ref(audio_buf);
                pcm_samples.extend_from_slice(sample_buf.samples());
            }
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(SymphoniaError::IoError(ref err))
                if err.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break
            }
            Err(SymphoniaError::ResetRequired) => break,
            Err(e) => return Err(format!("error decoding compressed audio frame: {e}")),
        }
    }

    if pcm_samples.is_empty() {
        return Err("compressed audio decoded to zero samples".to_string());
    }
    let mono = if channels > 1 {
        voxforge_audio::WavEncoder::downmix_interleaved_to_mono(&pcm_samples, channels)
    } else {
        pcm_samples
    };
    Ok((mono, sample_rate))
}

/// Decode a reference audio payload (RIFF WAV, MP3/OGG/FLAC/M4A compressed, or legacy
/// raw 24 kHz PCM16) into mono PCM16 samples plus the source sample rate.
pub(super) fn decode_reference_audio_bytes(
    bytes: &[u8],
) -> std::result::Result<(Vec<i16>, u32), String> {
    if bytes.is_empty() {
        return Err("reference audio payload is empty".to_string());
    }
    if bytes.starts_with(b"RIFF") || bytes.starts_with(b"RIFX") || bytes.starts_with(b"RF64") {
        return voxforge_audio::WavEncoder::decode_wav_to_mono_pcm16(bytes)
            .map_err(|e| format!("invalid WAV reference audio: {e}"));
    }
    if looks_like_compressed_audio(bytes) {
        return decode_compressed_audio_to_pcm16(bytes);
    }
    if bytes.len() >= 4 {
        let pcm: Vec<i16> = bytes
            .chunks_exact(2)
            .map(|c| i16::from_le_bytes([c[0], c[1]]))
            .collect();
        return Ok((pcm, 24_000));
    }
    Err("reference audio payload is too small or an unsupported format".to_string())
}

/// Ensure legacy profiles holding raw PCM16 or hex reach the sidecar wrapped in a RIFF WAV container.
pub(super) fn normalize_reference_audio_for_sidecar(raw_or_b64: &str) -> String {
    let bytes = decode_audio_payload(raw_or_b64);
    if bytes.is_empty() {
        return raw_or_b64.to_string();
    }
    let has_known_container = bytes.starts_with(b"RIFF")
        || bytes.starts_with(b"RIFX")
        || bytes.starts_with(b"RF64")
        || looks_like_compressed_audio(&bytes);
    if has_known_container {
        return raw_or_b64.to_string();
    }
    if bytes.len() >= 4 && bytes.len().is_multiple_of(2) {
        let pcm: Vec<i16> = bytes
            .chunks_exact(2)
            .map(|c| i16::from_le_bytes([c[0], c[1]]))
            .collect();
        if let Ok(wav_bytes) = voxforge_audio::WavEncoder::encode_pcm16_to_wav(&pcm, 24000, 1) {
            return encode_base64_bytes(&wav_bytes);
        }
    }
    raw_or_b64.to_string()
}

pub(super) fn decode_audio_payload(payload: &str) -> Vec<u8> {
    let clean = if let Some(idx) = payload.find(',') {
        payload[idx + 1..].trim()
    } else {
        payload.trim()
    };
    // 1. Try hex decode if all characters are valid hex
    if !clean.is_empty()
        && clean.chars().all(|c| c.is_ascii_hexdigit())
        && clean.len().is_multiple_of(2)
    {
        if let Ok(bytes) = hex::decode(clean) {
            return bytes;
        }
    }
    // 2. Base64 decode
    decode_base64(clean).unwrap_or_else(|| clean.as_bytes().to_vec())
}

pub(super) fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let mut table = [0xFFu8; 256];
    for (i, &b) in b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
        .iter()
        .enumerate()
    {
        table[b as usize] = i as u8;
    }
    table[b'-' as usize] = 62;
    table[b'_' as usize] = 63;

    if input.is_empty() {
        return None;
    }
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0;

    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            break;
        }
        let val = table[b as usize];
        if val == 0xFF {
            continue;
        }
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}
