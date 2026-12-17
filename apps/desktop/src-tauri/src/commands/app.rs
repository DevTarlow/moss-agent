use std::sync::Arc;

use serde::Serialize;
use tauri::State;
use tauri_plugin_opener::OpenerExt;
use url::Url;

use crate::protocol::{AppInfo, CORE_VERSION};
use crate::state::AppState;
use crate::store::endpoint::normalise_endpoint;

#[derive(Serialize)]
pub struct OpenExternalResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[tauri::command]
pub async fn app_info(state: State<'_, Arc<AppState>>) -> Result<AppInfo, String> {
    let current = state.settings.load().await;
    Ok(AppInfo {
        name: "Moss Agent".to_string(),
        version: state.app_version.clone(),
        core_version: CORE_VERSION.to_string(),
        model_url: normalise_endpoint(&current.model_url).unwrap_or(current.model_url),
        data_dir: state.data_dir.to_string_lossy().to_string(),
        scripted: state.scripted,
        adoption: state.adoption.clone(),
    })
}

#[tauri::command]
pub async fn app_open_external(
    app: tauri::AppHandle,
    url: String,
) -> Result<OpenExternalResult, String> {
    let address = url.trim();
    if address.is_empty() {
        return Ok(OpenExternalResult {
            ok: false,
            message: Some("That link has no address.".to_string()),
        });
    }
    let Ok(parsed) = Url::parse(address) else {
        let short: String = address.chars().take(120).collect();
        return Ok(OpenExternalResult {
            ok: false,
            message: Some(format!("That is not an address: {short}")),
        });
    };
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Ok(OpenExternalResult {
            ok: false,
            message: Some(format!(
                "Only http and https links open from an answer, not {}:",
                parsed.scheme()
            )),
        });
    }
    match app.opener().open_url(parsed.as_str(), None::<&str>) {
        Ok(()) => Ok(OpenExternalResult {
            ok: true,
            message: None,
        }),
        Err(e) => Ok(OpenExternalResult {
            ok: false,
            message: Some(e.to_string()),
        }),
    }
}
