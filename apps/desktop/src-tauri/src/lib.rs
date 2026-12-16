pub mod commands;
pub mod engine;
pub mod model;
pub mod plugins;
pub mod protocol;
pub mod state;
pub mod store;
pub mod tools;

use std::path::PathBuf;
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
use crate::protocol::AgentUiEvent;
use crate::state::AppState;

const DEV_DATA_DIR: &str = "Moss Agent Dev";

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

    let builder = MenuBuilder::new(app)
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
            let version = app.package_info().version.to_string();
            let state = AppState::build(app.handle().clone(), data_dir, version);

            if let Some(win) = app.get_webview_window("main") {
                let settings_clone = state.settings.clone();
                let win_clone = win.clone();
                tauri::async_runtime::spawn(async move {
                    let s = settings_clone.load().await;
                    apply_theme_to_window(&win_clone, s.theme);
                });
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

            app.manage(state);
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
