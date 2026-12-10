//! BLAKE3 digests in the `b3:<hex>` text form used across the protocol.

use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use thiserror::Error;

/// Prefix that marks a digest as BLAKE3.
const PREFIX: &str = "b3:";
/// Number of hex characters after the prefix.
const HEX_LEN: usize = 64;

/// A 32 byte BLAKE3 digest.
///
/// The text form is `b3:` followed by 64 lowercase hex characters. Parsing is
/// strict: uppercase hex, a missing prefix or a wrong length is an error.
/// A digest has exactly one spelling, so comparing digests as text and
/// comparing them as bytes always agree.
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Digest([u8; 32]);

impl Digest {
    /// The all-zero digest. It is the `prev` of the first receipt in a chain.
    pub const ZERO: Digest = Digest([0; 32]);

    /// Hash `bytes` with BLAKE3.
    pub fn of(bytes: &[u8]) -> Digest {
        Digest(*blake3::hash(bytes).as_bytes())
    }

    /// Wrap 32 raw digest bytes.
    pub const fn from_bytes(bytes: [u8; 32]) -> Digest {
        Digest(bytes)
    }

    /// The raw digest bytes. Signatures are made over these, not over the
    /// text form.
    pub const fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

impl fmt::Display for Digest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(PREFIX)?;
        for byte in self.0 {
            write!(f, "{byte:02x}")?;
        }
        Ok(())
    }
}

impl fmt::Debug for Digest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}

/// Why a string is not a digest.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum DigestParseError {
    /// The string does not start with `b3:`.
    #[error("digest must start with \"b3:\"")]
    MissingPrefix,
    /// The part after the prefix is not 64 characters long.
    #[error("digest must have 64 hex characters after \"b3:\", found {0}")]
    WrongLength(usize),
    /// A character after the prefix is not a lowercase hex digit.
    #[error("digest must be lowercase hex")]
    NotLowercaseHex,
}

impl FromStr for Digest {
    type Err = DigestParseError;

    fn from_str(text: &str) -> Result<Self, Self::Err> {
        let hex = text
            .strip_prefix(PREFIX)
            .ok_or(DigestParseError::MissingPrefix)?
            .as_bytes();
        if hex.len() != HEX_LEN {
            return Err(DigestParseError::WrongLength(hex.len()));
        }
        let mut bytes = [0u8; 32];
        for (byte, [high, low]) in bytes.iter_mut().zip(hex.as_chunks::<2>().0) {
            *byte = (nibble(*high)? << 4) | nibble(*low)?;
        }
        Ok(Digest(bytes))
    }
}

/// Value of one lowercase hex digit.
fn nibble(c: u8) -> Result<u8, DigestParseError> {
    match c {
        b'0'..=b'9' => Ok(c - b'0'),
        b'a'..=b'f' => Ok(c - b'a' + 10),
        _ => Err(DigestParseError::NotLowercaseHex),
    }
}

impl Serialize for Digest {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

impl<'de> Deserialize<'de> for Digest {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = <std::borrow::Cow<'de, str>>::deserialize(deserializer)?;
        text.parse().map_err(serde::de::Error::custom)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// BLAKE3 of the empty input, from the BLAKE3 reference test vectors.
    const EMPTY: &str = "b3:af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262";

    #[test]
    fn hashes_the_empty_input_like_the_reference() {
        assert_eq!(Digest::of(b"").to_string(), EMPTY);
    }

    #[test]
    fn text_form_round_trips() {
        let digest: Digest = EMPTY.parse().unwrap();
        assert_eq!(digest, Digest::of(b""));
        assert_eq!(digest.to_string(), EMPTY);
    }

    #[test]
    fn zero_is_sixty_four_zeros() {
        assert_eq!(Digest::ZERO.to_string(), format!("b3:{}", "0".repeat(64)));
    }

    #[test]
    fn rejects_other_spellings() {
        let hex = &EMPTY[3..];
        assert_eq!(hex.parse::<Digest>(), Err(DigestParseError::MissingPrefix));
        assert_eq!(
            format!("B3:{hex}").parse::<Digest>(),
            Err(DigestParseError::MissingPrefix)
        );
        assert_eq!(
            format!("b3:{}", hex.to_uppercase()).parse::<Digest>(),
            Err(DigestParseError::NotLowercaseHex)
        );
        assert_eq!(
            format!("b3:{}", &hex[1..]).parse::<Digest>(),
            Err(DigestParseError::WrongLength(63))
        );
        assert_eq!(
            format!("b3:{hex}00").parse::<Digest>(),
            Err(DigestParseError::WrongLength(66))
        );
        assert_eq!(
            format!("b3:{}zz", &hex[2..]).parse::<Digest>(),
            Err(DigestParseError::NotLowercaseHex)
        );
        // A multi-byte character must not be sliced in the middle.
        assert_eq!(
            format!("b3:{}\u{e9}", &hex[2..]).parse::<Digest>(),
            Err(DigestParseError::NotLowercaseHex)
        );
    }

    #[test]
    fn serde_uses_the_text_form() {
        let digest = Digest::of(b"");
        let json = serde_json::to_string(&digest).unwrap();
        assert_eq!(json, format!("\"{EMPTY}\""));
        assert_eq!(serde_json::from_str::<Digest>(&json).unwrap(), digest);
        assert!(serde_json::from_str::<Digest>("\"b3:00\"").is_err());
        assert!(serde_json::from_str::<Digest>("7").is_err());
    }
}
