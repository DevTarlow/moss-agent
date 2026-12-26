pub mod commands;
pub mod engine;
pub mod eval;
pub mod model;
pub mod plugins;
pub mod protocol;
pub mod smoke;
pub mod state;
pub mod store;
pub mod tools;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::webview::PageLoadEvent;
use tauri::{Emitter, Manager, RunEvent};

use crate::commands::app::{app_info, app_open_external};
use crate::commands::bots_rooms::{
    bots_create, bots_list, bots_memory_get, bots_memory_set, bots_remove, bots_update,
    rooms_create, rooms_memory_get, rooms_memory_set,
};
use crate::commands::models::{
    endpoints_remove, endpoints_set_default, endpoints_test, endpoints_upsert, model_set,
    model_setup, model_status,
};
use crate::commands::plugins::{channels_list, channels_save, plugins_list, plugins_reload, plugins_set_enabled};
use crate::commands::sessions::{
    sessions_archive, sessions_get, sessions_list, sessions_remove, sessions_rename,
    sessions_search,
};
use crate::commands::settings::{apply_theme_to_window, memory_get, memory_set, settings_get, settings_save};
use crate::commands::spaces::{
    spaces_add, spaces_list, spaces_move, spaces_read_preview, spaces_remove, spaces_rename,
    spaces_reveal, spaces_select, spaces_tree,
};
use crate::commands::turns::{
    checkpoints_undo, turn_abort, turn_answer_question, turn_approve, turn_dismiss_interrupted,
    turn_start, turn_steer,
};
use crate::protocol::{AdoptionReport, AgentUiEvent};
use crate::state::AppState;

const DEV_DATA_DIR: &str = "Moss Agent Dev";
const PROD_DATA_DIR: &str = "Moss Agent";

fn resolve_data_dir(app: &tauri::App) -> PathBuf {
    if let Ok(override_dir) = std::env::var("MOSS_USER_DATA_DIR") {
        if !override_dir.trim().is_empty() {
            return PathBuf::from(override_dir);
        }
    }
    let app_data = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("moss-agent"));
    if cfg!(debug_assertions) {
        if let Some(parent) = app_data.parent() {
            return parent.join(DEV_DATA_DIR);
        }
    }
    app_data
}

/// Takes over the folder the Electron build kept for this same install, once.
///
/// Before the stores are built, because a store pointed at an empty folder writes into it: by
/// the time anything has loaded, the folder is in use and the takeover has nothing to do. The
/// override wins over all of it, since a `MOSS_USER_DATA_DIR` is somebody asking for exactly
/// that folder and not for a copy of another one.
fn adopt_previous_install(
    app: &tauri::App,
    data_dir: &Path,
) -> Option<AdoptionReport> {
    if std::env::var("MOSS_USER_DATA_DIR")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
    {
        return None;
    }
    let Ok(config_dir) = app.path().config_dir() else {
        return None;
    };
    let name = if cfg!(debug_assertions) {
        DEV_DATA_DIR
    } else {
        PROD_DATA_DIR
    };
    let legacy = store::adopt::legacy_dir_in(&config_dir, name);
    if legacy == data_dir {
        return None;
    }
    let adopted = tauri::async_runtime::block_on(store::adopt::adopt_legacy_data(data_dir, &legacy));
    match &adopted {
        store::adopt::Adopted::Copied { from, entries } => {
            eprintln!(
                "moss-agent: took over {} from {} (settings, conversations and the rest)",
                entries.join(", "),
                from.display()
            );
        }
        store::adopt::Adopted::Left(reason) => {
            eprintln!("moss-agent: left {} alone: {reason}", legacy.display());
        }
        store::adopt::Adopted::Nothing => {}
    }
    adopted.into_report()
}

fn build_menu(app: &tauri::App) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    let new_conv = MenuItemBuilder::with_id("new-conversation", "New conversation")
        .accelerator("CmdOrCtrl+N")
        .build(app)?;
    let cmd_palette = MenuItemBuilder::with_id("command-palette", "Command palette")
        .accelerator("CmdOrCtrl+K")
        .build(app)?;
    let find_conv = MenuItemBuilder::with_id("find-conversation", "Filter conversations")
        .accelerator("CmdOrCtrl+F")
        .build(app)?;

    let conversations = SubmenuBuilder::new(app, "Conversations")
        .item(&new_conv)
        .item(&cmd_palette)
        .item(&find_conv)
        .build()?;

    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;

    let window_menu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .close_window()
        .build()?;

    let mut builder = MenuBuilder::new(app);
    #[cfg(target_os = "macos")]
    {
        let app_menu = SubmenuBuilder::new(app, app.package_info().name.clone())
            .about(None)
            .separator()
            .hide()
            .hide_others()
            .show_all()
            .separator()
            .quit()
            .build()?;
        builder = builder.item(&app_menu);
    }
    builder = builder
        .item(&conversations)
        .item(&edit)
        .item(&window_menu);
    builder.build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let data_dir = resolve_data_dir(app);
            let adoption = adopt_previous_install(app, &data_dir);
            let version = app.package_info().version.to_string();
            let state = AppState::build(app.handle().clone(), data_dir, version, adoption);

            if let Some(win) = app.get_webview_window("main") {
                let s = tauri::async_runtime::block_on(state.settings.load());
                apply_theme_to_window(&win, s.theme);
            }

            if let Ok(menu) = build_menu(app) {
                let _ = app.set_menu(menu);
            }

            app.on_menu_event(|app_handle, event| {
                let cmd = match event.id().as_ref() {
                    "new-conversation" => Some("new-conversation"),
                    "find-conversation" => Some("find-conversation"),
                    "command-palette" => Some("command-palette"),
                    _ => None,
                };
                if let Some(c) = cmd {
                    let _ = app_handle.emit(
                        "moss://event",
                        AgentUiEvent::AppCommand {
                            command: c.to_string(),
                        },
                    );
                }
            });

            let scripted = state.scripted;
            app.manage(state);
            crate::smoke::maybe_start(app, scripted);
            Ok(())
        })
        .on_page_load(|webview, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                let scripted = webview
                    .try_state::<Arc<AppState>>()
                    .map(|s| s.scripted)
                    .unwrap_or(false);
                let _ = webview.emit(
                    "moss://event",
                    AgentUiEvent::AppStatus {
                        text: if scripted {
                            "Ready, with the scripted turn.".to_string()
                        } else {
                            "Ready.".to_string()
                        },
                    },
                );
            }
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            app_open_external,
            sessions_list,
            sessions_get,
            sessions_rename,
            sessions_archive,
            sessions_remove,
            sessions_search,
            turn_start,
            turn_answer_question,
            turn_steer,
            turn_dismiss_interrupted,
            turn_approve,
            turn_abort,
            checkpoints_undo,
            model_status,
            model_set,
            model_setup,
            spaces_list,
            spaces_add,
            spaces_remove,
            spaces_select,
            spaces_rename,
            spaces_move,
            spaces_reveal,
            spaces_tree,
            spaces_read_preview,
            settings_get,
            settings_save,
            memory_get,
            memory_set,
            plugins_list,
            plugins_set_enabled,
            plugins_reload,
            channels_list,
            channels_save,
            endpoints_upsert,
            endpoints_remove,
            endpoints_set_default,
            endpoints_test,
            bots_list,
            bots_create,
            bots_update,
            bots_remove,
            bots_memory_get,
            bots_memory_set,
            rooms_create,
            rooms_memory_get,
            rooms_memory_set,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit) {
            if let Some(state) = app_handle.try_state::<Arc<AppState>>() {
                let plugins = state.plugins.clone();
                tauri::async_runtime::block_on(async move {
                    plugins.dispose_all().await;
                });
            }
        }
    });
}
