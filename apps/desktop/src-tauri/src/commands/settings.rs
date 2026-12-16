use std::sync::Arc;

use serde::Serialize;
use tauri::{State, Theme, WebviewWindow};

use crate::protocol::{BudgetSettings, PaneSettings, Settings, ThemeMode};
use crate::state::AppState;
use crate::store::settings::SettingsPatch;

pub fn apply_theme_to_window(window: &WebviewWindow, theme: Option<ThemeMode>) {
    let t = match theme {
        Some(ThemeMode::Light) => Some(Theme::Light),
        Some(ThemeMode::Dark) => Some(Theme::Dark),
        Some(ThemeMode::System) | None => None,
    };
    let _ = window.set_theme(t);
}

#[tauri::command]
pub async fn settings_get(state: State<'_, Arc<AppState>>) -> Result<Settings, String> {
    Ok(state.settings.load().await)
}

#[tauri::command]
pub async fn settings_save(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    model_url: Option<String>,
    sampling_mode: Option<String>,
    budgets: Option<BudgetSettings>,
    theme: Option<ThemeMode>,
    panes: Option<PaneSettings>,
) -> Result<Settings, String> {
    let saved = state
        .settings
        .save(SettingsPatch {
            model_url,
            sampling_mode,
            budgets,
            theme,
            panes,
            ..Default::default()
        })
        .await?;
    apply_theme_to_window(&window, saved.theme);
    Ok(saved)
}

#[derive(Serialize)]
pub struct MemoryGetResult {
    pub text: String,
    pub path: String,
}

#[derive(Serialize)]
pub struct MemorySetResult {
    pub text: String,
}

#[tauri::command]
pub async fn memory_get(state: State<'_, Arc<AppState>>) -> Result<MemoryGetResult, String> {
    Ok(MemoryGetResult {
        text: state.memory.read().await,
        path: state.memory.file_path(),
    })
}

#[tauri::command]
pub async fn memory_set(
    state: State<'_, Arc<AppState>>,
    text: String,
) -> Result<MemorySetResult, String> {
    state.memory.save(&text).await?;
    Ok(MemorySetResult {
        text: state.memory.read().await,
    })
}
