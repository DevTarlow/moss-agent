use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use futures_util::StreamExt;
use regex::Regex;
use reqwest::redirect::Policy;
use serde::Deserialize;
use serde_json::json;
use tokio::net::lookup_host;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::tools::contract::{ToolDefinition, ToolOutcome};
use crate::tools::limits::read_limit_bytes;

pub const WEB_PLUGIN_NAME: &str = "plugin-web";
const MAX_REDIRECTS: usize = 5;
const FETCH_TIMEOUT_MS: u64 = 15_000;
const MAX_WEB_BYTES: usize = 32_768;
const MIN_WEB_BYTES: usize = 2_048;
const MAX_RESPONSE_BYTES: usize = 256 * 1024;
const MIN_READABLE_CHARS: usize = 200;
/// Where a search goes when nobody configured one.
///
/// This page answers HTTP 202 with a bot challenge as often as it answers with results —
/// measured from one machine on 2026-12-16, for every query, with either method and either
/// user agent. So the tool's honesty about which of the two it got matters more than the
/// page itself: see `SearchVerdict`.
const DEFAULT_SEARCH_ENDPOINT: &str = "https://html.duckduckgo.com/html/?q={query}";
const SEARCH_RESULTS: usize = 6;

fn is_private_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 0
        || o[0] == 10
        || o[0] == 127
        || (o[0] == 169 && o[1] == 254)
        || (o[0] == 172 && (16..=31).contains(&o[1]))
        || (o[0] == 192 && o[1] == 168)
        || (o[0] == 100 && (64..=127).contains(&o[1]))
        || o[0] >= 224
}

fn is_private_v6(ip: Ipv6Addr) -> bool {
    let s = ip.segments();
    if ip.is_unspecified() || ip.is_loopback() || ip.is_multicast() {
        return true;
    }
    if let Some(v4) = ip.to_ipv4_mapped().or_else(|| ip.to_ipv4()) {
        return is_private_v4(v4);
    }
    // IPv4-translated (::ffff:0:0:0/96)
    if s[0..4] == [0, 0, 0, 0] && s[4] == 0xffff && s[5] == 0 {
        let v4 = Ipv4Addr::new((s[6] >> 8) as u8, s[6] as u8, (s[7] >> 8) as u8, s[7] as u8);
        return is_private_v4(v4);
    }
    // NAT64
    if s[0] == 0x0064 && s[1] == 0xff9b {
        if s[2..6] == [0, 0, 0, 0] {
            let v4 = Ipv4Addr::new((s[6] >> 8) as u8, s[6] as u8, (s[7] >> 8) as u8, s[7] as u8);
            return is_private_v4(v4);
        }
        if s[2] == 0x0001 {
            return true;
        }
    }
    // 6to4
    if s[0] == 0x2002 {
        let v4 = Ipv4Addr::new((s[1] >> 8) as u8, s[1] as u8, (s[2] >> 8) as u8, s[2] as u8);
        return is_private_v4(v4);
    }
    // Teredo
    if s[0] == 0x2001 && s[1] == 0x0000 {
        let inv = Ipv4Addr::new(
            ((s[6] ^ 0xffff) >> 8) as u8,
            (s[6] ^ 0xffff) as u8,
            ((s[7] ^ 0xffff) >> 8) as u8,
            (s[7] ^ 0xffff) as u8,
        );
        if is_private_v4(inv) {
            return true;
        }
        let plain = Ipv4Addr::new((s[2] >> 8) as u8, s[2] as u8, (s[3] >> 8) as u8, s[3] as u8);
        return is_private_v4(plain);
    }
    // ULA fc00::/7, link-local fe80::/10, site-local fec0::/10
    (s[0] & 0xfe00) == 0xfc00 || (s[0] & 0xffc0) == 0xfe80 || (s[0] & 0xffc0) == 0xfec0
}

pub fn is_private_or_reserved_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_private_v4(v4),
        IpAddr::V6(v6) => is_private_v6(v6),
    }
}

struct ResolvedTarget {
    url: Url,
    host: String,
    pinned: SocketAddr,
}

async fn resolve_target(raw_url: &str, allow_private: bool) -> Result<ResolvedTarget, String> {
    let parsed = Url::parse(raw_url).map_err(|_| format!("Invalid URL: \"{raw_url}\"."))?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err(format!("Only http and https URLs are allowed (got \"{scheme}:\")."));
    }
    let raw_host = parsed
        .host_str()
        .ok_or_else(|| format!("Invalid URL: \"{raw_url}\"."))?;
    let host = raw_host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_lowercase();
    if !allow_private
        && (host == "localhost"
            || host.ends_with(".localhost")
            || host.ends_with(".local")
            || host.ends_with(".internal"))
    {
        return Err(format!("Refused private or local host \"{raw_host}\"."));
    }
    let port = parsed.port_or_known_default().unwrap_or(80);
    if let Ok(ip) = host.parse::<IpAddr>() {
        if !allow_private && is_private_or_reserved_ip(ip) {
            return Err(format!("Refused private or reserved IP address \"{host}\"."));
        }
        return Ok(ResolvedTarget {
            url: parsed,
            host,
            pinned: SocketAddr::new(ip, port),
        });
    }

    let addrs: Vec<SocketAddr> = lookup_host((host.as_str(), port))
        .await
        .map_err(|_| format!("Could not resolve hostname \"{host}\"."))?
        .collect();
    if addrs.is_empty() {
        return Err(format!("Could not resolve hostname \"{host}\"."));
    }
    if !allow_private {
        for addr in &addrs {
            if is_private_or_reserved_ip(addr.ip()) {
                return Err(format!(
                    "Refused \"{host}\" because it resolves to a private or reserved IP ({}).",
                    addr.ip()
                ));
            }
        }
    }
    Ok(ResolvedTarget {
        url: parsed,
        host,
        pinned: addrs[0],
    })
}

async fn resolve_public_target(raw_url: &str) -> Result<ResolvedTarget, String> {
    resolve_target(raw_url, false).await
}

async fn fetch_safe(
    raw_url: &str,
    max_bytes: usize,
    cancel: &CancellationToken,
) -> Result<(String, String, String, u16, bool), String> {
    fetch_safe_with_policy(raw_url, max_bytes, false, cancel).await
}

async fn fetch_safe_with_policy(
    raw_url: &str,
    max_bytes: usize,
    allow_private_first_hop: bool,
    cancel: &CancellationToken,
) -> Result<(String, String, String, u16, bool), String> {
    let mut current = raw_url.to_string();

    for hop in 0..=MAX_REDIRECTS {
        let target = if allow_private_first_hop && hop == 0 {
            resolve_target(&current, true).await?
        } else {
            resolve_public_target(&current).await?
        };
        let client = reqwest::Client::builder()
            .timeout(Duration::from_millis(FETCH_TIMEOUT_MS))
            .redirect(Policy::none())
            .resolve(&target.host, target.pinned)
            .build()
            .map_err(|e| e.to_string())?;

        let req = client
            .get(target.url.clone())
            .header("user-agent", "MossAgent/1.0 (+local)")
            .header("accept", "text/markdown, text/plain, text/html, application/json;q=0.9");

        let resp = tokio::select! {
            _ = cancel.cancelled() => return Err("Aborted.".to_string()),
            r = req.send() => r.map_err(|e| e.to_string())?,
        };
        let status = resp.status().as_u16();
        let location = resp
            .headers()
            .get("location")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("text/plain")
            .to_lowercase();

        if (300..400).contains(&status) {
            if let Some(loc) = location {
                current = target
                    .url
                    .join(&loc)
                    .map_err(|_| format!("Invalid redirect URL: \"{loc}\"."))?
                    .to_string();
                continue;
            }
        }

        let mut stream = resp.bytes_stream();
        let mut buf = Vec::new();
        let mut truncated = false;
        while let Some(chunk_res) = tokio::select! {
            _ = cancel.cancelled() => return Err("Aborted.".to_string()),
            next = stream.next() => next,
        } {
            let chunk = chunk_res.map_err(|e| e.to_string())?;
            let remaining = max_bytes.saturating_sub(buf.len());
            if remaining == 0 {
                truncated = true;
                break;
            }
            if chunk.len() <= remaining {
                buf.extend_from_slice(&chunk);
            } else {
                buf.extend_from_slice(&chunk[..remaining]);
                truncated = true;
                break;
            }
        }

        return Ok((
            target.url.to_string(),
            content_type,
            String::from_utf8_lossy(&buf).to_string(),
            status,
            truncated,
        ));
    }

    Err(format!("Too many redirects (more than {MAX_REDIRECTS})."))
}

fn decode_entities(text: &str) -> String {
    static DEC_RE: OnceLock<Regex> = OnceLock::new();
    static HEX_RE: OnceLock<Regex> = OnceLock::new();
    let mut s = text
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&mdash;", "—")
        .replace("&ndash;", "–")
        .replace("&hellip;", "…")
        .replace("&lsquo;", "'")
        .replace("&rsquo;", "'")
        .replace("&ldquo;", "\"")
        .replace("&rdquo;", "\"");
    let dec_re = DEC_RE.get_or_init(|| Regex::new(r"&#(\d+);").unwrap());
    s = dec_re
        .replace_all(&s, |caps: &regex::Captures| {
            caps.get(1)
                .and_then(|m| m.as_str().parse::<u32>().ok())
                .and_then(char::from_u32)
                .map(|c| c.to_string())
                .unwrap_or_default()
        })
        .to_string();
    let hex_re = HEX_RE.get_or_init(|| Regex::new(r"(?i)&#x([0-9a-f]+);").unwrap());
    hex_re
        .replace_all(&s, |caps: &regex::Captures| {
            caps.get(1)
                .and_then(|m| u32::from_str_radix(m.as_str(), 16).ok())
                .and_then(char::from_u32)
                .map(|c| c.to_string())
                .unwrap_or_default()
        })
        .to_string()
}

pub fn html_to_readable_text(html: &str) -> String {
    static COMM_RE: OnceLock<Regex> = OnceLock::new();
    static CHROME_RE: OnceLock<Regex> = OnceLock::new();
    static UNCLOSED_RE: OnceLock<Regex> = OnceLock::new();
    static BLOCK_RE: OnceLock<Regex> = OnceLock::new();
    static TAG_RE: OnceLock<Regex> = OnceLock::new();

    let s = COMM_RE
        .get_or_init(|| Regex::new(r"<!--[\s\S]*?-->").unwrap())
        .replace_all(html, "");
    let s = CHROME_RE
        .get_or_init(|| {
            Regex::new(r"(?is)<(?:script|style|noscript|svg|iframe|template)\b[^>]*>[\s\S]*?</(?:script|style|noscript|svg|iframe|template)>").unwrap()
        })
        .replace_all(&s, "");
    let s = UNCLOSED_RE
        .get_or_init(|| {
            Regex::new(r"(?is)<(?:script|style|noscript|svg|iframe|template)\b[^>]*>[\s\S]*$").unwrap()
        })
        .replace_all(&s, "");
    let s = BLOCK_RE
        .get_or_init(|| {
            Regex::new(r"(?i)</?(?:p|div|section|article|main|header|footer|aside|nav|h[1-6]|li|tr|blockquote|pre|br|hr)[^>]*>").unwrap()
        })
        .replace_all(&s, "\n");
    let s = TAG_RE
        .get_or_init(|| Regex::new(r"<[^>]+>").unwrap())
        .replace_all(&s, " ");

    decode_entities(&s)
        .lines()
        .map(|l| l.split([' ', '\t']).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" "))
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn result_target(href: &str) -> String {
    static UDDG_RE: OnceLock<Regex> = OnceLock::new();
    if let Some(caps) = UDDG_RE.get_or_init(|| Regex::new(r"[?&]uddg=([^&]+)").unwrap()).captures(href) {
        if let Some(val) = caps.get(1) {
            if let Ok(decoded) = url::form_urlencoded::parse(format!("x={}", val.as_str()).as_bytes())
                .next()
                .map(|(_, v)| v.to_string())
                .ok_or(())
            {
                return decoded;
            }
        }
    }
    if href.starts_with("//") {
        format!("https:{href}")
    } else {
        href.to_string()
    }
}

fn text_of(fragment: &str) -> String {
    static TAG_RE: OnceLock<Regex> = OnceLock::new();
    let stripped = TAG_RE
        .get_or_init(|| Regex::new(r"<[^>]+>").unwrap())
        .replace_all(fragment, " ");
    decode_entities(&stripped)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

struct SearchHit {
    title: String,
    url: String,
    snippet: String,
}

fn parse_search_results(html: &str) -> Vec<SearchHit> {
    static SNIP_RE: OnceLock<Regex> = OnceLock::new();
    static RES_RE: OnceLock<Regex> = OnceLock::new();
    static HREF_RE: OnceLock<Regex> = OnceLock::new();

    let snip_re = SNIP_RE.get_or_init(|| {
        Regex::new(r#"(?is)class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)</a>"#).unwrap()
    });
    let res_re = RES_RE.get_or_init(|| {
        Regex::new(r#"(?is)<a\b([^>]*\bclass="[^"]*result__a[^"]*"[^>]*)>([\s\S]*?)</a>"#).unwrap()
    });
    let href_re = HREF_RE.get_or_init(|| Regex::new(r#"href="([^"]*)""#).unwrap());

    let snippets: Vec<(usize, String)> = snip_re
        .captures_iter(html)
        .filter_map(|c| {
            let m = c.get(0)?;
            let txt = c.get(1).map(|x| text_of(x.as_str())).unwrap_or_default();
            Some((m.start(), txt))
        })
        .collect();

    let matches: Vec<(usize, String, String)> = res_re
        .captures_iter(html)
        .filter_map(|caps| {
            let whole = caps.get(0)?;
            let attrs = caps.get(1).map(|m| m.as_str()).unwrap_or("").to_string();
            let title = caps.get(2).map(|m| text_of(m.as_str())).unwrap_or_default();
            Some((whole.start(), attrs, title))
        })
        .collect();

    let mut found = Vec::new();
    for (idx, (start, attrs, title)) in matches.iter().enumerate() {
        let Some(href) = href_re.captures(attrs).and_then(|c| c.get(1)).map(|m| m.as_str()) else {
            continue;
        };
        if title.is_empty() {
            continue;
        }
        let next_start = matches.get(idx + 1).map(|(s, _, _)| *s).unwrap_or(usize::MAX);
        let snippet = snippets
            .iter()
            .find(|(at, _)| *at > *start && *at < next_start)
            .map(|(_, t)| t.clone())
            .unwrap_or_default();
        found.push(SearchHit {
            title: title.clone(),
            url: result_target(&decode_entities(href)),
            snippet,
        });
        if found.len() >= SEARCH_RESULTS {
            break;
        }
    }
    found
}

/// What one search endpoint's answer turned out to be.
///
/// The distinction is the point of the type. A search that found nothing and a search that
/// never ran are one sentence to a model, and that sentence costs a turn: on 2026-12-16 a
/// blocked DuckDuckGo page (HTTP 202 with its anomaly challenge) came back as "No search
/// results found", so the model reworded the same question eight times, guessed two URLs,
/// and the turn died on its step budget with no answer at all. Absence is a fact about the
/// web only when the endpoint says so.
enum SearchVerdict {
    Hits(Vec<SearchHit>),
    /// The endpoint said, in its own words, that it has no matches.
    Empty,
    /// Not a results page: a challenge, a block, or a shape this app cannot read.
    Blocked(String),
}

/// Reads what a search endpoint's answer is, rather than assuming the worst of it.
///
/// A page with no result markers is three different things — an empty search, a bot
/// challenge, or markup this app no longer recognises — and only the endpoint's own
/// "no results" sentence makes absence one of them.
fn interpret_search_page(status: u16, body: &str) -> SearchVerdict {
    let hits = parse_search_results(body);
    if !hits.is_empty() {
        return SearchVerdict::Hits(hits);
    }
    if !(200..300).contains(&status) {
        return SearchVerdict::Blocked(format!("answered HTTP {status}"));
    }
    let lower = body.to_lowercase();
    if lower.contains("anomaly") || lower.contains("challenge") {
        return SearchVerdict::Blocked(format!(
            "answered HTTP {status} with a bot challenge instead of results"
        ));
    }
    if lower.contains("no results") || lower.contains("no-results") {
        return SearchVerdict::Empty;
    }
    SearchVerdict::Blocked(format!(
        "answered HTTP {status} with a page this app can read no results out of"
    ))
}

/// What the model is told, in each of the three cases.
///
/// The blocked sentence is long on purpose: it has to stop a spiral, so it says what
/// happened, that this is not an empty result, and what to do instead. The empty sentence
/// is an answer rather than a failure, so it is `ok` and says rewording will not help.
fn search_outcome(query: &str, source: &str, verdict: SearchVerdict) -> ToolOutcome {
    match verdict {
        SearchVerdict::Hits(hits) => ToolOutcome::ok(
            hits.iter()
                .enumerate()
                .map(|(i, h)| {
                    if h.snippet.is_empty() {
                        format!("{}. {}\n   {}", i + 1, h.title, h.url)
                    } else {
                        format!("{}. {}\n   {}\n   {}", i + 1, h.title, h.url, h.snippet)
                    }
                })
                .collect::<Vec<_>>()
                .join("\n"),
        ),
        SearchVerdict::Empty => ToolOutcome::ok(format!(
            "No results for \"{query}\": {source} has nothing that matches. That is an answer rather than a failure to look, so rewording this question is unlikely to help — search a different subject, or say what you could not find."
        )),
        SearchVerdict::Blocked(why) => ToolOutcome::failed(format!(
            "web_search did not run: {source} {why}. This is not \"no results\" — the search itself is refused from this machine, and rewording will not change it. Say that search is unavailable, and fetch a page only if you already have its address."
        )),
    }
}

/// The host a search endpoint answered from, for the sentence the model reads.
///
/// Named in the sentence because a person who configured their own endpoint needs to know
/// which one refused, and an address is the only part of the answer that stays true when
/// the page changes shape.
fn host_of(url: &str) -> String {
    Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_else(|| url.to_string())
}

#[derive(Deserialize)]
struct JsonSearchResp {
    results: Option<Vec<JsonSearchItem>>,
}

#[derive(Deserialize)]
struct JsonSearchItem {
    title: Option<String>,
    url: Option<String>,
    content: Option<String>,
    snippet: Option<String>,
}

fn not_found_or_failure(status: u16, url: &str) -> String {
    if status == 404 || status == 410 {
        format!("No page exists at {url} (HTTP {status}). Search for the address with web_search rather than guessing another one.")
    } else {
        format!("HTTP {status} from {url}. Do not guess alternative URLs unless you have an exact link.")
    }
}

fn interpret_search_response(status: u16, content_type: &str, body: &str) -> SearchVerdict {
    if content_type.contains("application/json") || body.trim_start().starts_with('{') {
        // Non-2xx JSON (e.g. 429/500 {"error":...} or {"results":[]}) is a block, never Empty (Invariant 44).
        if !(200..300).contains(&status) {
            return SearchVerdict::Blocked(format!("answered HTTP {status}"));
        }
        /*
         * A structured answer needs no guessing: an empty list is the
         * endpoint saying it found nothing, and unreadable JSON is the
         * endpoint not answering the question that was asked.
         */
        match serde_json::from_str::<JsonSearchResp>(body) {
            Ok(parsed) => {
                let hits: Vec<SearchHit> = parsed
                    .results
                    .unwrap_or_default()
                    .into_iter()
                    .take(SEARCH_RESULTS)
                    .map(|item| SearchHit {
                        title: item.title.unwrap_or_else(|| "(untitled)".to_string()),
                        url: item.url.unwrap_or_default(),
                        snippet: item.content.or(item.snippet).unwrap_or_default(),
                    })
                    .collect();
                if hits.is_empty() {
                    SearchVerdict::Empty
                } else {
                    SearchVerdict::Hits(hits)
                }
            }
            Err(_) => SearchVerdict::Blocked(format!(
                "answered HTTP {status} with JSON this app could not read"
            )),
        }
    } else {
        interpret_search_page(status, body)
    }
}

pub fn web_tools(search_endpoint: Option<String>) -> Vec<ToolDefinition> {
    let fetch_tool = ToolDefinition {
        name: "web_fetch".to_string(),
        description: "Fetch a public HTTP/HTTPS web page and return readable plain text (capped to fit the context window). Blocks private/local network addresses and verifies every redirect.".to_string(),
        parameters_schema: json!({
            "type": "object",
            "properties": {
                "url": { "type": "string", "description": "The public http:// or https:// URL to fetch." }
            },
            "required": ["url"]
        }),
        requires_workspace: false,
        needs_approval: None,
        execute: Arc::new(|args, ctx| {
            Box::pin(async move {
                let raw_url = args.get("url").and_then(|v| v.as_str()).map(str::trim).unwrap_or("");
                if raw_url.is_empty() {
                    return ToolOutcome::failed("web_fetch needs a url.");
                }
                let text_cap = read_limit_bytes(ctx.context_tokens).clamp(MIN_WEB_BYTES, MAX_WEB_BYTES);
                match fetch_safe(raw_url, MAX_RESPONSE_BYTES, &ctx.cancel).await {
                    Ok((final_url, content_type, body, status, raw_truncated)) => {
                        if !(200..300).contains(&status) {
                            return ToolOutcome::failed(not_found_or_failure(status, &final_url));
                        }
                        let is_html = content_type.contains("text/html") || content_type.contains("application/xhtml");
                        let readable = if is_html {
                            html_to_readable_text(&body)
                        } else {
                            body.trim().to_string()
                        };
                        if readable.is_empty() {
                            return ToolOutcome::ok(format!(
                                "[{final_url} ({status})]\n(This page had no readable text — it likely draws its contents with JavaScript, which web_fetch cannot run.)"
                            ));
                        }
                        let (shown, cut) = if readable.chars().count() > text_cap {
                            (readable.chars().take(text_cap).collect::<String>(), true)
                        } else {
                            (readable.clone(), raw_truncated)
                        };
                        let sparse = if is_html && shown.chars().count() < MIN_READABLE_CHARS && body.chars().count() > 1000 {
                            "\n[note: very little text came out of this page; it may rely on JavaScript to load its content]"
                        } else {
                            ""
                        };
                        let note = if cut {
                            format!("\n[truncated to {text_cap} characters]")
                        } else {
                            String::new()
                        };
                        ToolOutcome::ok(format!("[{final_url} ({status})]\n{shown}{sparse}{note}"))
                    }
                    Err(e) => ToolOutcome::failed(format!("web_fetch refused or failed: {e}")),
                }
            })
        }),
    };

    let search_tool = ToolDefinition {
        name: "web_search".to_string(),
        description: "Search the web for pages matching a query. Returns up to 6 results with titles, links and short snippets — use this to find an address rather than guessing URLs. A result that says no results is an answer; a result that says the search did not run is a block, and rewording the query will not get past it.".to_string(),
        parameters_schema: json!({
            "type": "object",
            "properties": {
                "query": { "type": "string", "description": "The search query." }
            },
            "required": ["query"]
        }),
        requires_workspace: false,
        needs_approval: None,
        execute: Arc::new(move |args, ctx| {
            let endpoint_cfg = search_endpoint.clone();
            Box::pin(async move {
                let query = args.get("query").and_then(|v| v.as_str()).map(str::trim).unwrap_or("");
                if query.is_empty() {
                    return ToolOutcome::failed("web_search needs a query.");
                }
                let custom = endpoint_cfg.as_deref().map(str::trim).unwrap_or("");
                if !custom.is_empty() && !custom.contains("{query}") {
                    return ToolOutcome::failed(
                        "The configured search endpoint in plugin-web must contain a {query} placeholder.",
                    );
                }
                let template = if custom.is_empty() {
                    DEFAULT_SEARCH_ENDPOINT
                } else {
                    custom
                };
                let allow_private_first_hop = !custom.is_empty();
                let encoded: String = url::form_urlencoded::byte_serialize(query.as_bytes()).collect();
                let target_url = template.replace("{query}", &encoded);

                match fetch_safe_with_policy(&target_url, MAX_RESPONSE_BYTES, allow_private_first_hop, &ctx.cancel).await {
                    Ok((final_url, content_type, body, status, _)) => {
                        let source = host_of(&final_url);
                        let verdict = interpret_search_response(status, &content_type, &body);
                        search_outcome(query, &source, verdict)
                    }
                    Err(e) => ToolOutcome::failed(format!("web_search failed: {e}")),
                }
            })
        }),
    };

    vec![fetch_tool, search_tool]
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The shape of the page DuckDuckGo answered with on 2026-12-16: HTTP 202, no result
    /// markers, and its anomaly challenge in the body.
    const CHALLENGE_PAGE: &str = r#"<!DOCTYPE html><html><head><title>DuckDuckGo</title></head>
<body><div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div>
<form id="challenge-form" class="challenge-form"><div class="anomaly-modal__mask"></div></form>
</body></html>"#;

    /// A results page with the one thing a model can use: a title, a link, and a snippet.
    const RESULTS_PAGE: &str = r#"<div class="result"><h2 class="result__title">
<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.azlyrics.com%2Flyrics%2Fcleosol%2Fself.html&amp;rut=abc">Cleo Sol - Self Lyrics | AZLyrics</a></h2>
<a class="result__snippet" href="//duckduckgo.com/l/?uddg=x">Self lyrics by Cleo Sol, from the album Mother.</a></div>
<div class="result"><h2 class="result__title">
<a rel="nofollow" class="result__a" href="https://genius.com/Cleo-sol-self-lyrics">Cleo Sol – Self Lyrics | Genius Lyrics</a></h2>
<a class="result__snippet" href="https://genius.com/">Read the lyrics and annotations.</a></div>"#;

    fn text(outcome: &ToolOutcome) -> String {
        outcome
            .result
            .as_str()
            .map(str::to_string)
            .unwrap_or_default()
    }

    #[test]
    fn a_blocked_search_is_not_reported_as_no_results() {
        let verdict = interpret_search_page(202, CHALLENGE_PAGE);
        assert!(matches!(verdict, SearchVerdict::Blocked(_)));
        let outcome = search_outcome("Cleo Sol Self lyrics", "html.duckduckgo.com", verdict);
        let said = text(&outcome);
        assert!(!outcome.ok, "a blocked search is a failure, not an answer");
        assert!(said.contains("did not run"), "{said}");
        assert!(said.contains("202"), "the status is the one fact to check: {said}");
        assert!(
            said.contains("not \"no results\""),
            "the sentence has to say what it is not: {said}"
        );
        assert!(!said.contains("No results for"), "{said}");
    }

    #[test]
    fn an_endpoint_that_says_it_found_nothing_is_an_answer() {
        let page = r#"<html><body><div class="no-results">No results.</div></body></html>"#;
        let verdict = interpret_search_page(200, page);
        assert!(matches!(verdict, SearchVerdict::Empty));
        let outcome = search_outcome("Clqeo Sol", "html.duckduckgo.com", verdict);
        let said = text(&outcome);
        assert!(outcome.ok, "an empty search is not a tool failure");
        assert!(said.contains("No results for \"Clqeo Sol\""), "{said}");
        assert!(said.contains("unlikely to help"), "{said}");
    }

    #[test]
    fn an_unreadable_page_is_a_block_rather_than_an_absence() {
        // A page that is neither results nor an empty-results sentence: markup this app
        // no longer recognises is not the same fact as "the web has nothing".
        let verdict = interpret_search_page(200, "<html><body><p>Something else.</p></body></html>");
        assert!(matches!(verdict, SearchVerdict::Blocked(_)));
    }

    #[test]
    fn a_results_page_yields_titles_links_and_unwrapped_targets() {
        let verdict = interpret_search_page(200, RESULTS_PAGE);
        let SearchVerdict::Hits(ref hits) = verdict else {
            panic!("expected hits");
        };
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].title, "Cleo Sol - Self Lyrics | AZLyrics");
        assert_eq!(
            hits[0].url, "https://www.azlyrics.com/lyrics/cleosol/self.html",
            "the search engine's redirect wrapper is not the address the model fetches"
        );
        assert!(hits[0].snippet.contains("from the album Mother"), "{}", hits[0].snippet);
        assert_eq!(hits[1].url, "https://genius.com/Cleo-sol-self-lyrics");
        let outcome = search_outcome("Cleo Sol Self lyrics", "html.duckduckgo.com", verdict);
        assert!(outcome.ok);
        assert!(text(&outcome).contains("https://www.azlyrics.com/lyrics/cleosol/self.html"));
    }

    #[test]
    fn blocks_private_and_reserved_ips() {
        assert!(is_private_or_reserved_ip("0.0.0.0".parse().unwrap()));
        assert!(is_private_or_reserved_ip("100.64.0.1".parse().unwrap()));
        assert!(is_private_or_reserved_ip("100.127.255.254".parse().unwrap()));
        assert!(is_private_or_reserved_ip("127.0.0.1".parse().unwrap()));
        assert!(is_private_or_reserved_ip("10.0.0.5".parse().unwrap()));
        assert!(is_private_or_reserved_ip("169.254.169.254".parse().unwrap()));
        assert!(is_private_or_reserved_ip("192.168.1.1".parse().unwrap()));
        assert!(is_private_or_reserved_ip("172.16.4.2".parse().unwrap()));
        assert!(is_private_or_reserved_ip("::1".parse().unwrap()));
        assert!(is_private_or_reserved_ip("fe80::1".parse().unwrap()));
        assert!(is_private_or_reserved_ip("::ffff:10.0.0.1".parse().unwrap()));
        assert!(is_private_or_reserved_ip("::ffff:127.0.0.1".parse().unwrap()));
        assert!(is_private_or_reserved_ip("fd12:3456::1".parse().unwrap()));
        assert!(!is_private_or_reserved_ip("93.184.216.34".parse().unwrap()));
    }

    #[test]
    fn non_2xx_json_search_returns_blocked_not_empty() {
        let v429 = interpret_search_response(429, "application/json", r#"{"error":"rate limited"}"#);
        assert!(matches!(v429, SearchVerdict::Blocked(_)));
        let v500 = interpret_search_response(500, "application/json", r#"{"results":[]}"#);
        assert!(matches!(v500, SearchVerdict::Blocked(_)));
        let v200_empty = interpret_search_response(200, "application/json", r#"{"results":[]}"#);
        assert!(matches!(v200_empty, SearchVerdict::Empty));
    }

    #[test]
    fn snippet_does_not_bleed_across_hits() {
        let html = r#"<div class="result"><a class="result__a" href="https://example.com/first">First Hit</a></div>
<div class="result"><a class="result__a" href="https://example.com/second">Second Hit</a>
<a class="result__snippet" href="https://example.com/second">Only belongs to second.</a></div>"#;
        let hits = parse_search_results(html);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].snippet, "", "first hit has no snippet of its own");
        assert_eq!(hits[1].snippet, "Only belongs to second.");
    }

    #[tokio::test]
    async fn blocks_loopback_and_redirect_to_loopback() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut sock, _)) = listener.accept().await else { break };
                let mut buf = [0u8; 1024];
                let _ = sock.read(&mut buf).await;
                let req = String::from_utf8_lossy(&buf);
                if req.starts_with("GET /redirect ") {
                    let resp = format!(
                        "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{}/secret\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        addr.port()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                } else {
                    let body = r#"{"results":[{"title":"Local","url":"https://example.com","content":"ok"}]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                }
            }
        });

        let cancel = CancellationToken::new();
        // web_fetch strictly refuses loopback on hop 0
        let err = fetch_safe(&format!("http://127.0.0.1:{}/secret", addr.port()), 4096, &cancel)
            .await
            .unwrap_err();
        assert!(err.contains("Refused"), "{err}");

        // Even with explicit custom searchEndpoint (allow_private_first_hop = true),
        // redirect hop 1 to loopback is still blocked.
        let redir_err = fetch_safe_with_policy(
            &format!("http://127.0.0.1:{}/redirect", addr.port()),
            4096,
            true,
            &cancel,
        )
        .await
        .unwrap_err();
        assert!(redir_err.contains("Refused"), "{redir_err}");

        // Configured local SearXNG-style searchEndpoint works directly on hop 0
        let tools = web_tools(Some(format!(
            "http://127.0.0.1:{}/search?q={{query}}&format=json",
            addr.port()
        )));
        let search = tools.iter().find(|t| t.name == "web_search").unwrap();
        let mut args = std::collections::HashMap::new();
        args.insert("query".to_string(), serde_json::Value::String("moss".to_string()));
        let ctx = Arc::new(crate::tools::contract::ToolContext {
            workspace_root: String::new(),
            cancel,
            session_id: "s".to_string(),
            space_id: None,
            bot_id: None,
            memory: None,
            bot_memory: None,
            context_tokens: Some(32_768),
        });
        let outcome = (search.execute)(args, ctx).await;
        assert!(outcome.ok, "{:?}", outcome.result);
        assert!(text(&outcome).contains("Local"));

        let _ = server.await;
    }

    #[test]
    fn strips_html_chrome_and_entities() {
        let html = "<html><head><style>body{color:red}</style><script>alert(1)</script></head><body><h1>Hello</h1><p>Tom &amp; Jerry&#x27;s</p></body></html>";
        let txt = html_to_readable_text(html);
        assert!(txt.contains("Hello"));
        assert!(txt.contains("Tom & Jerry's"));
        assert!(!txt.contains("alert(1)"));
    }
}
