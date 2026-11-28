const TOKEN_BYTES: usize = 24;

pub(crate) fn token() -> Result<String, String> {
    let mut bytes = [0u8; TOKEN_BYTES];
    rustls::crypto::ring::default_provider()
        .secure_random
        .fill(&mut bytes)
        .map_err(|_| "无法生成安全随机标识")?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

pub(crate) fn is_token(value: &str) -> bool {
    value.len() == TOKEN_BYTES * 2 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn generated_format_matches_consumers() {
        let value = token().unwrap();
        assert!(is_token(&value));
        assert!(value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
        assert!(is_token(&value.to_ascii_uppercase()));
        for invalid in [
            "".into(),
            "a".repeat(47),
            "a".repeat(64),
            "g".repeat(48),
            "../".repeat(16),
        ] {
            assert!(!is_token(&invalid));
        }
    }
}
