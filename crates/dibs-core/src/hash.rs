//! BLAKE3 hashes in the textual form the protocol uses.

/// Hash `bytes` and format the digest as `b3:<64 hex digits>`.
pub fn b3(bytes: &[u8]) -> String {
    format!("b3:{}", blake3::hash(bytes).to_hex())
}

/// Finish an incremental hasher in the same textual form as [`b3`].
pub(crate) fn finish(hasher: &blake3::Hasher) -> String {
    format!("b3:{}", hasher.finalize().to_hex())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_input_matches_the_published_vector() {
        // The BLAKE3 digest of the empty string, from the reference test vectors.
        assert_eq!(
            b3(b""),
            "b3:af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262"
        );
    }

    #[test]
    fn incremental_and_one_shot_agree() {
        let mut hasher = blake3::Hasher::new();
        hasher.update(b"abc");
        hasher.update(b"def");
        assert_eq!(finish(&hasher), b3(b"abcdef"));
    }
}
