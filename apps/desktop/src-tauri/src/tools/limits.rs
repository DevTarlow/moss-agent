pub const DEFAULT_CONTEXT_TOKENS: u64 = 32_768;
pub const MIN_READ_BYTES: usize = 8 * 1024;
pub const MAX_READ_BYTES: usize = 1024 * 1024;
const BYTES_PER_TOKEN: usize = 4;

pub fn read_limit_bytes(context_tokens: Option<u64>) -> usize {
    let window = match context_tokens {
        Some(w) if w > 0 => w as usize,
        _ => DEFAULT_CONTEXT_TOKENS as usize,
    };
    let bytes = (window / 8) * BYTES_PER_TOKEN;
    bytes.clamp(MIN_READ_BYTES, MAX_READ_BYTES)
}
