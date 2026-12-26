use std::collections::HashMap;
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

fn model_from(body: &ModelsBody, preferred: Option<&str>) -> Option<String> {
    if let Some(pref) = preferred.map(str::trim).filter(|s| !s.is_empty()) {
        let in_data = body
            .data
            .as_ref()
            .map(|list| list.iter().any(|m| m.id.as_deref() == Some(pref)))
            .unwrap_or(false);
        let in_ollama = body
            .models
            .as_ref()
            .map(|list| {
                list.iter()
                    .any(|m| m.model.as_deref() == Some(pref) || m.name.as_deref() == Some(pref))
            })
            .unwrap_or(false);
        if in_data || in_ollama {
            return Some(pref.to_string());
        }
    }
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
    probe_model_for(address, None, fallback_tokens, api_key).await
}

pub async fn probe_model_for(
    address: &str,
    preferred_model: Option<&str>,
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
        model: model_from(&models, preferred_model),
        context_tokens: Some(context_tokens),
        context_source: Some(context_source.to_string()),
        tools,
        sampling,
        checked_at,
        error: None,
    }
}

struct CachedProbe {
    status: ModelStatus,
    at: Instant,
}

fn cache_key(url: &str, preferred_model: Option<&str>) -> String {
    let norm = normalise_endpoint(url).unwrap_or_else(|_| url.to_string());
    match preferred_model.map(str::trim).filter(|s| !s.is_empty()) {
        Some(m) => format!("{norm}\0{m}"),
        None => norm,
    }
}

pub struct ProbeCache {
    inner: Mutex<HashMap<String, CachedProbe>>,
}

impl Default for ProbeCache {
    fn default() -> Self {
        Self::new()
    }
}

impl ProbeCache {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
        }
    }

    pub async fn remember(&self, status: ModelStatus, url: String) {
        self.remember_for(status, url, None).await;
    }

    pub async fn remember_for(
        &self,
        status: ModelStatus,
        url: String,
        preferred_model: Option<&str>,
    ) {
        let key = cache_key(&url, preferred_model);
        self.inner
            .lock()
            .await
            .insert(key, CachedProbe { status, at: Instant::now() });
    }

    pub async fn server_facts(&self, url: &str, api_key: Option<&str>) -> Option<ModelStatus> {
        self.server_facts_for(url, None, api_key).await
    }

    pub async fn server_facts_for(
        &self,
        url: &str,
        preferred_model: Option<&str>,
        api_key: Option<&str>,
    ) -> Option<ModelStatus> {
        let key = cache_key(url, preferred_model);
        {
            let guard = self.inner.lock().await;
            if let Some(c) = guard.get(&key) {
                if c.status.ok && c.at.elapsed() < PROBE_TTL {
                    return Some(c.status.clone());
                }
            }
        }
        let status = probe_model_for(url, preferred_model, DEFAULT_CONTEXT_TOKENS, api_key).await;
        self.remember_for(status.clone(), url.to_string(), preferred_model)
            .await;
        if status.ok { Some(status) } else { None }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_from_honors_preferred_model_when_present() {
        let body = ModelsBody {
            data: Some(vec![
                ModelItem {
                    id: Some("first-model".to_string()),
                },
                ModelItem {
                    id: Some("second-model".to_string()),
                },
            ]),
            models: None,
        };
        assert_eq!(
            model_from(&body, Some("second-model")).as_deref(),
            Some("second-model")
        );
        assert_eq!(
            model_from(&body, Some("missing-model")).as_deref(),
            Some("first-model")
        );
    }

    #[tokio::test]
    async fn probe_cache_holds_multiple_endpoints() {
        let cache = ProbeCache::new();
        let mk = |url: &str, model: &str| ModelStatus {
            url: url.to_string(),
            ok: true,
            model: Some(model.to_string()),
            context_tokens: Some(16384),
            context_source: Some("server".to_string()),
            tools: Some(true),
            sampling: None,
            checked_at: "2026-01-01T00:00:00Z".to_string(),
            error: None,
        };
        cache
            .remember_for(mk("http://127.0.0.1:8080/v1", "m1"), "http://127.0.0.1:8080/v1".to_string(), Some("m1"))
            .await;
        cache
            .remember_for(mk("http://127.0.0.1:8081/v1", "m2"), "http://127.0.0.1:8081/v1".to_string(), Some("m2"))
            .await;
        assert_eq!(
            cache
                .server_facts_for("http://127.0.0.1:8080/v1", Some("m1"), None)
                .await
                .and_then(|s| s.model)
                .as_deref(),
            Some("m1")
        );
        assert_eq!(
            cache
                .server_facts_for("http://127.0.0.1:8081/v1", Some("m2"), None)
                .await
                .and_then(|s| s.model)
                .as_deref(),
            Some("m2")
        );
    }
}
