use std::sync::Arc;

use serde::Serialize;
use tauri::State;

use crate::model::setup::setup_report;
use crate::protocol::{ModelStatus, Settings, SetupReport};
use crate::state::AppState;
use crate::store::settings::{SettingsPatch, UpsertEndpointInput};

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
        let ep = first_pass.endpoints.as_deref().unwrap_or(&[]).iter().find(|e| {
            if let Some(ref rid) = raw_id {
                &e.id == rid
            } else {
                e.name == name.trim()
            }
        });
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
