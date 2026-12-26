use std::collections::HashSet;
use std::sync::Arc;

use serde::Serialize;
use tauri::State;

use crate::model::setup::setup_report;
use crate::protocol::{EndpointConfig, ModelStatus, Settings, SetupReport};
use crate::state::AppState;
use crate::store::settings::{SettingsPatch, UpsertEndpointInput};

/// Selects which endpoint an upsert just wrote so API keys are never attached to a different
/// endpoint that merely shares the same display name.
pub fn pick_upserted_endpoint_id(
    before_ids: &HashSet<String>,
    after: &[EndpointConfig],
    requested_id: Option<&str>,
    name: &str,
) -> Option<String> {
    if let Some(rid) = requested_id {
        return after.iter().find(|e| e.id == rid).map(|e| e.id.clone());
    }
    let trimmed = name.trim();
    after
        .iter()
        .find(|e| !before_ids.contains(&e.id) && e.name == trimmed)
        .or_else(|| after.iter().find(|e| !before_ids.contains(&e.id)))
        .map(|e| e.id.clone())
}

#[derive(Serialize)]
pub struct SetDefaultEndpointResult {
    pub settings: Settings,
    pub status: ModelStatus,
}

#[tauri::command]
pub async fn model_status(state: State<'_, Arc<AppState>>) -> Result<ModelStatus, String> {
    Ok(state.model_status(None).await)
}

#[tauri::command]
pub async fn model_set(
    state: State<'_, Arc<AppState>>,
    url: String,
) -> Result<ModelStatus, String> {
    state
        .settings
        .save(SettingsPatch {
            model_url: Some(url),
            ..Default::default()
        })
        .await?;
    Ok(state.model_status(None).await)
}

#[tauri::command]
pub async fn model_setup(state: State<'_, Arc<AppState>>) -> Result<SetupReport, String> {
    let status = state.model_status(None).await;
    let current = state.settings.load().await;
    Ok(setup_report(&status, current.sampling_mode.as_deref()))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn endpoints_upsert(
    state: State<'_, Arc<AppState>>,
    id: Option<String>,
    name: String,
    url: String,
    model: Option<String>,
    auth_ref: Option<String>,
    api_key: Option<String>,
    max_concurrent: Option<usize>,
    sampling_mode: Option<String>,
) -> Result<Settings, String> {
    let raw_id = id.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let clean_auth_ref = auth_ref.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let raw_key = api_key.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);

    let before_ids: HashSet<String> = state
        .settings
        .load()
        .await
        .endpoints
        .unwrap_or_default()
        .into_iter()
        .map(|e| e.id)
        .collect();

    let first_pass = state
        .settings
        .upsert_endpoint(UpsertEndpointInput {
            id: raw_id.clone(),
            name: name.trim().to_string(),
            url: url.trim().to_string(),
            model,
            auth_ref: clean_auth_ref,
            max_concurrent,
            sampling_mode,
        })
        .await?;

    if let Some(key_plaintext) = raw_key {
        let after_eps = first_pass.endpoints.as_deref().unwrap_or(&[]);
        let target_id =
            pick_upserted_endpoint_id(&before_ids, after_eps, raw_id.as_deref(), &name);
        let ep = target_id
            .as_deref()
            .and_then(|tid| after_eps.iter().find(|e| e.id == tid));
        if let Some(ep) = ep.cloned() {
            let new_ref = state.secrets.set(&format!("endpoint:{}", ep.id), &key_plaintext)?;
            return state
                .settings
                .upsert_endpoint(UpsertEndpointInput {
                    id: Some(ep.id),
                    name: ep.name,
                    url: ep.url,
                    model: ep.model,
                    auth_ref: Some(new_ref),
                    max_concurrent: ep.max_concurrent,
                    sampling_mode: ep.sampling_mode,
                })
                .await;
        }
    }

    Ok(first_pass)
}

#[tauri::command]
pub async fn endpoints_remove(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<Settings, String> {
    let trimmed = id.trim();
    let _ = state.secrets.delete(&format!("endpoint:{trimmed}"));
    state.settings.remove_endpoint(trimmed).await
}

#[tauri::command]
pub async fn endpoints_set_default(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<SetDefaultEndpointResult, String> {
    let trimmed = id.trim();
    let settings = state.settings.set_default_endpoint(trimmed).await?;
    let status = state.model_status(Some(trimmed)).await;
    Ok(SetDefaultEndpointResult { settings, status })
}

#[tauri::command]
pub async fn endpoints_test(
    state: State<'_, Arc<AppState>>,
    id: Option<String>,
) -> Result<ModelStatus, String> {
    let trimmed = id.as_deref().map(str::trim).filter(|s| !s.is_empty());
    Ok(state.model_status(trimmed).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ep(id: &str, name: &str) -> EndpointConfig {
        EndpointConfig {
            id: id.to_string(),
            name: name.to_string(),
            url: "http://127.0.0.1:8080/v1".to_string(),
            model: None,
            auth_ref: None,
            max_concurrent: None,
            sampling_mode: None,
        }
    }

    #[test]
    fn duplicate_name_upsert_picks_new_endpoint_id() {
        let before = HashSet::from(["ep-old".to_string()]);
        let after = vec![ep("ep-old", "Local"), ep("ep-new", "Local")];
        assert_eq!(
            pick_upserted_endpoint_id(&before, &after, None, "Local").as_deref(),
            Some("ep-new")
        );
        assert_eq!(
            pick_upserted_endpoint_id(&before, &after, Some("ep-old"), "Local").as_deref(),
            Some("ep-old")
        );
    }
}
