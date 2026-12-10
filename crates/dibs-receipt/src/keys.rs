//! Ed25519 keys in the encodings the protocol uses.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ed25519_dalek::{Signature, VerifyingKey};
use thiserror::Error;

use crate::digest::Digest;

/// Why a string is not a usable public key.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum KeyError {
    /// The text is not standard padded base64.
    #[error("public key is not standard base64: {0}")]
    Base64(#[from] base64::DecodeError),
    /// The decoded key is not 32 bytes long.
    #[error("public key must be 32 bytes, found {0}")]
    WrongLength(usize),
    /// The bytes are not a point on the curve.
    #[error("public key is not a point on the Ed25519 curve")]
    NotOnCurve,
    /// The point has small order. Signatures under such a key prove nothing.
    #[error("public key is a weak (small order) point")]
    Weak,
}

/// The id of a public key: BLAKE3 of its 32 bytes. Receipts carry it as
/// `key_id` so a reader can tell which key to check against.
pub fn key_id(key: &VerifyingKey) -> Digest {
    Digest::of(key.as_bytes())
}

/// Read a public key from standard padded base64, the form `GET /v1/pubkey`
/// returns. Whitespace around the text is ignored so the content of a key
/// file with a trailing newline can be passed as is.
pub fn public_key_from_base64(text: &str) -> Result<VerifyingKey, KeyError> {
    let bytes = STANDARD.decode(text.trim())?;
    let bytes: [u8; 32] = bytes
        .try_into()
        .map_err(|bytes: Vec<u8>| KeyError::WrongLength(bytes.len()))?;
    let key = VerifyingKey::from_bytes(&bytes).map_err(|_| KeyError::NotOnCurve)?;
    if key.is_weak() {
        return Err(KeyError::Weak);
    }
    Ok(key)
}

/// Write a public key as standard padded base64.
pub fn public_key_to_base64(key: &VerifyingKey) -> String {
    encode_base64(key.as_bytes())
}

/// Standard alphabet, with padding.
pub(crate) fn encode_base64(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}

/// Decode a receipt's `sig` field. `None` if it is not the one canonical
/// base64 spelling of 64 bytes: the decoder refuses missing padding and
/// stray trailing bits, so a signature cannot be respelled without the
/// receipt failing.
pub(crate) fn decode_signature(text: &str) -> Option<Signature> {
    let bytes: [u8; 64] = STANDARD.decode(text).ok()?.try_into().ok()?;
    Some(Signature::from_bytes(&bytes))
}

#[cfg(test)]
mod tests {
    use ed25519_dalek::SigningKey;

    use super::*;

    /// Test vector 1 of RFC 8032 section 7.1.
    const RFC8032_SEED: [u8; 32] = [
        0x9d, 0x61, 0xb1, 0x9d, 0xef, 0xfd, 0x5a, 0x60, 0xba, 0x84, 0x4a, 0xf4, 0x92, 0xec, 0x2c,
        0xc4, 0x44, 0x49, 0xc5, 0x69, 0x7b, 0x32, 0x69, 0x19, 0x70, 0x3b, 0xac, 0x03, 0x1c, 0xae,
        0x7f, 0x60,
    ];
    const RFC8032_PUBLIC: &str = "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=";

    #[test]
    fn derives_the_rfc_8032_public_key() {
        let key = SigningKey::from_bytes(&RFC8032_SEED).verifying_key();
        assert_eq!(public_key_to_base64(&key), RFC8032_PUBLIC);
        assert_eq!(public_key_from_base64(RFC8032_PUBLIC).unwrap(), key);
        assert_eq!(key_id(&key), Digest::of(key.as_bytes()));
    }

    #[test]
    fn ignores_surrounding_whitespace() {
        let padded = format!("  {RFC8032_PUBLIC}\n");
        assert!(public_key_from_base64(&padded).is_ok());
    }

    #[test]
    fn refuses_bad_keys() {
        assert!(matches!(
            public_key_from_base64("not base64!"),
            Err(KeyError::Base64(_))
        ));
        // Unpadded and URL-safe spellings are refused.
        assert!(matches!(
            public_key_from_base64(RFC8032_PUBLIC.trim_end_matches('=')),
            Err(KeyError::Base64(_))
        ));
        assert!(matches!(
            public_key_from_base64(&RFC8032_PUBLIC.replace('/', "_")),
            Err(KeyError::Base64(_))
        ));
        assert_eq!(
            public_key_from_base64("AAECAw=="),
            Err(KeyError::WrongLength(4))
        );
        // y = 2 is not the y coordinate of a curve point.
        let mut off_curve = [0u8; 32];
        off_curve[0] = 2;
        assert_eq!(
            public_key_from_base64(&encode_base64(&off_curve)),
            Err(KeyError::NotOnCurve)
        );
        // The identity point (y = 1) has order one.
        let mut identity = [0u8; 32];
        identity[0] = 1;
        assert_eq!(
            public_key_from_base64(&encode_base64(&identity)),
            Err(KeyError::Weak)
        );
    }

    #[test]
    fn signature_decoding_is_strict() {
        let sig = encode_base64(&[7u8; 64]);
        assert!(decode_signature(&sig).is_some());
        assert!(decode_signature(sig.trim_end_matches('=')).is_none());
        assert!(decode_signature(&format!("{sig} ")).is_none());
        assert!(decode_signature(&encode_base64(&[7u8; 63])).is_none());
        assert!(decode_signature("").is_none());
        // 64 bytes end with two padding characters, so the last data
        // character carries four unused bits. Setting one of them gives a
        // second spelling of the same bytes, which must be refused.
        let mut respelled = sig.clone().into_bytes();
        let last = respelled.len() - 3;
        assert_eq!(respelled[last], b'w');
        respelled[last] = b'x';
        assert!(decode_signature(std::str::from_utf8(&respelled).unwrap()).is_none());
    }
}
