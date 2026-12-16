use std::time::{Duration, Instant};

use chrono::Utc;
use reqwest::redirect::Policy;
use serde::Deserialize;
use tokio::sync::Mutex;

use crate::protocol::{ModelStatus, SamplingDefaults};
use crate::store::endpoint::{endpoint_origin, normalise_endpoint};
use crate::tools::limits::DEFAULT_CONTEXT_TOKENS;

const PROBE_TIMEOUT_MS: u64 = 4000;
const PROBE_TTL: Duration = Duration::from_secs(30);

#[derive(Deserialize)]
struct ModelsBody {
    data: Option<Vec<ModelItem>>,
    models: Option<Vec<OllamaModelItem>>,
}

#[derive(Deserialize)]
struct ModelItem {
    id: Option<String>,
}

#[derive(Deserialize)]
struct OllamaModelItem {
    model: Option<String>,
    name: Option<String>,
}

#[derive(Deserialize)]
struct PropsBody {
    n_ctx: Option<u64>,
    default_generation_settings: Option<DefaultGenSettings>,
    chat_template_caps: Option<ChatTemplateCaps>,
}

#[derive(Deserialize)]
struct DefaultGenSettings {
    n_ctx: Option<u64>,
    params: Option<GenParams>,
}

#[derive(Deserialize)]
struct GenParams {
    temperature: Option<f64>,
    top_p: Option<f64>,
    min_p: Option<f64>,
}

#[derive(Deserialize)]
struct ChatTemplateCaps {
    supports_tools: Option<bool>,
    supports_tool_calls: Option<bool>,
}

fn model_from(body: &ModelsBody) -> Option<String> {
    if let Some(id) = body
        .data
        .as_ref()
        .and_then(|d| d.first())
        .and_then(|m| m.id.as_deref())
        .filter(|s| !s.is_empty())
    {
        return Some(id.to_string());
    }
    if let Some(other) = body.models.as_ref().and_then(|m| m.first()) {
        if let Some(named) = other
            .model
            .as_deref()
            .or(other.name.as_deref())
            .filter(|s| !s.is_empty())
        {
            return Some(named.to_string());
        }
    }
    None
}

async fn get_json<T: serde::de::DeserializeOwned>(
    client: &reqwest::Client,
    url: &str,
    api_key: Option<&str>,
) -> Result<T, String> {
    let mut req = client.get(url);
    if let Some(k) = api_key.filter(|s| !s.is_empty()) {
        req = req.bearer_auth(k);
    }
    let resp = req.send().await.map_err(|e| e.to_string())?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("{url} answered {}.", status.as_u16()));
    }
    resp.json::<T>().await.map_err(|e| e.to_string())
}

pub async fn probe_model(
    address: &str,
    fallback_tokens: u64,
    api_key: Option<&str>,
) -> ModelStatus {
    let checked_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let url = match normalise_endpoint(address) {
        Ok(u) => u,
        Err(err) => {
            return ModelStatus {
                url: address.to_string(),
                ok: false,
                model: None,
                context_tokens: None,
                context_source: None,
                tools: None,
                sampling: None,
                checked_at,
                error: Some(err),
            };
        }
    };

    let client = match reqwest::Client::builder()
        .timeout(Duration::from_millis(PROBE_TIMEOUT_MS))
        .redirect(Policy::none())
        .build()
    {
        Ok(c) => c,
        Err(err) => {
            return ModelStatus {
                url,
                ok: false,
                model: None,
                context_tokens: None,
                context_source: None,
                tools: None,
                sampling: None,
                checked_at,
                error: Some(err.to_string()),
            };
        }
    };

    let models_url = format!("{url}/models");
    let models = match get_json::<ModelsBody>(&client, &models_url, api_key).await {
        Ok(m) => m,
        Err(err) => {
            return ModelStatus {
                url,
                ok: false,
                model: None,
                context_tokens: None,
                context_source: None,
                tools: None,
                sampling: None,
                checked_at,
                error: Some(err),
            };
        }
    };

    let origin = endpoint_origin(&url).unwrap_or_else(|_| url.clone());
    let props_url = format!("{origin}/props");
    let props = get_json::<PropsBody>(&client, &props_url, api_key).await.ok();

    let server_ctx = props
        .as_ref()
        .and_then(|p| {
            p.default_generation_settings
                .as_ref()
                .and_then(|d| d.n_ctx)
                .or(p.n_ctx)
        })
        .filter(|n| *n > 0);
    let context_tokens = server_ctx.unwrap_or(fallback_tokens);
    let context_source = if server_ctx.is_some() {
        "server"
    } else {
        "settings"
    };

    let tools = props.as_ref().and_then(|p| {
        p.chat_template_caps
            .as_ref()
            .and_then(|c| c.supports_tools.or(c.supports_tool_calls))
    });
    let sampling = props
        .as_ref()
        .and_then(|p| p.default_generation_settings.as_ref())
        .and_then(|d| d.params.as_ref())
        .map(|params| SamplingDefaults {
            temperature: params.temperature,
            top_p: params.top_p,
            min_p: params.min_p,
        })
        .filter(|s| s.temperature.is_some() || s.top_p.is_some() || s.min_p.is_some());

    ModelStatus {
        url,
        ok: true,
        model: model_from(&models),
        context_tokens: Some(context_tokens),
        context_source: Some(context_source.to_string()),
        tools,
        sampling,
        checked_at,
        error: None,
    }
}

struct CachedProbe {
    url: String,
    status: ModelStatus,
    at: Instant,
}

pub struct ProbeCache {
    inner: Mutex<Option<CachedProbe>>,
}

impl ProbeCache {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(None),
        }
    }

    pub async fn remember(&self, status: ModelStatus, url: String) {
        *self.inner.lock().await = Some(CachedProbe {
            url,
            status,
            at: Instant::now(),
        });
    }

    pub async fn server_facts(&self, url: &str, api_key: Option<&str>) -> Option<ModelStatus> {
        {
            let guard = self.inner.lock().await;
            if let Some(c) = guard.as_ref() {
                if c.url == url && c.status.ok && c.at.elapsed() < PROBE_TTL {
                    return Some(c.status.clone());
                }
            }
        }
        let status = probe_model(url, DEFAULT_CONTEXT_TOKENS, api_key).await;
        self.remember(status.clone(), url.to_string()).await;
        if status.ok { Some(status) } else { None }
    }
}
