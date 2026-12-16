use regex::Regex;
use std::sync::OnceLock;
use url::Url;

pub const DEFAULT_MODEL_URL: &str = "http://127.0.0.1:8080/v1";

fn scheme_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^[a-z][a-z\d+.-]*://").unwrap())
}

pub fn normalise_endpoint(input: &str) -> Result<String, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Ok(DEFAULT_MODEL_URL.to_string());
    }
    let with_scheme = if scheme_regex().is_match(trimmed) {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };
    let mut parsed =
        Url::parse(&with_scheme).map_err(|_| format!("\"{input}\" is not a web address."))?;
    if parsed.host_str().map_or(true, |h| h.is_empty()) {
        return Err(format!("\"{input}\" is not a web address."));
    }
    let path = parsed.path().trim_end_matches('/');
    if path.is_empty() {
        parsed.set_path("/v1");
    } else {
        let p = path.to_string();
        parsed.set_path(&p);
    }
    parsed.set_query(None);
    parsed.set_fragment(None);
    Ok(parsed.to_string().trim_end_matches('/').to_string())
}

pub fn endpoint_origin(input: &str) -> Result<String, String> {
    let norm = normalise_endpoint(input)?;
    let parsed = Url::parse(&norm).map_err(|_| format!("\"{input}\" is not a web address."))?;
    Ok(parsed.origin().ascii_serialization())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalises_expected_shapes() {
        assert_eq!(normalise_endpoint("http://127.0.0.1:8080").unwrap(), "http://127.0.0.1:8080/v1");
        assert_eq!(normalise_endpoint("127.0.0.1:8080").unwrap(), "http://127.0.0.1:8080/v1");
        assert_eq!(normalise_endpoint("http://127.0.0.1:8080/v1/").unwrap(), "http://127.0.0.1:8080/v1");
        assert_eq!(normalise_endpoint("http://127.0.0.1:8080/v1?x=1#y").unwrap(), "http://127.0.0.1:8080/v1");
        assert!(normalise_endpoint("http://").is_err());
        assert_eq!(endpoint_origin("http://127.0.0.1:8080/v1").unwrap(), "http://127.0.0.1:8080");
    }
}
