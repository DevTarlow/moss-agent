use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex;

use crate::engine::team::TeamOrchestrator;
use crate::engine::turn::{StartTurnInput, TurnEngine};
use crate::model::probe::{probe_model_for, ProbeCache};
use crate::model::scheduler::EndpointScheduler;
use crate::plugins::discord::{ChannelDispatchResult, ChannelInboundMessage};
use crate::plugins::schedules::ScheduleRunInput;
use crate::plugins::PluginHost;
use crate::protocol::{
    pending_gates_in, pending_questions_in, AdoptionReport, AgentUiEvent, ModelStatus,
    SessionEvent,
};
use crate::store::bots::BotStore;
use crate::store::checkpoints::CheckpointStore;
use crate::store::memory::MemoryStore;
use crate::store::secrets::SecretVault;
use crate::store::sessions::FileSessionStore;
use crate::store::settings::{endpoint_in, SettingsStore};
use crate::tools::limits::DEFAULT_CONTEXT_TOKENS;

pub struct AppState {
    pub data_dir: PathBuf,
    pub scripted: bool,
    pub app_version: String,
    pub adoption: Option<AdoptionReport>,
    pub settings: Arc<SettingsStore>,
    pub sessions: Arc<FileSessionStore>,
    pub memory: Arc<MemoryStore>,
    pub bots: Arc<BotStore>,
    pub checkpoints: Arc<CheckpointStore>,
    pub secrets: Arc<SecretVault>,
    pub probe_cache: Arc<ProbeCache>,
    pub scheduler: Arc<EndpointScheduler>,
    pub team: Arc<TeamOrchestrator>,
    pub plugins: Arc<PluginHost>,
    pub engine: Arc<TurnEngine>,
    pub external_channel_sessions: Mutex<HashMap<String, String>>,
    pub app_handle: AppHandle,
}

impl AppState {
    pub fn build(
        app_handle: AppHandle,
        data_dir: PathBuf,
        app_version: String,
        adoption: Option<AdoptionReport>,
    ) -> Arc<Self> {
        let scripted = std::env::var("MOSS_SCRIPTED").as_deref() == Ok("1");
        let emit_handle = app_handle.clone();
        let emit: Arc<dyn Fn(AgentUiEvent) + Send + Sync> = Arc::new(move |ev| {
            let _ = emit_handle.emit("moss://event", ev);
        });

        let settings = Arc::new(SettingsStore::new(data_dir.clone()));
        let sessions = Arc::new(FileSessionStore::new(data_dir.join("sessions")));
        let memory = Arc::new(MemoryStore::new(data_dir.clone()));
        let bots = Arc::new(BotStore::new(data_dir.join("bots")));
        let checkpoints = Arc::new(CheckpointStore::new(data_dir.join("checkpoints")));
        let secrets = Arc::new(SecretVault::new());
        let probe_cache = Arc::new(ProbeCache::new());
        let scheduler = Arc::new(EndpointScheduler::new(1));
        let team = Arc::new(TeamOrchestrator::new(
            sessions.clone(),
            bots.clone(),
            data_dir.join("rooms"),
            data_dir.join("bots"),
            emit.clone(),
        ));
        let plugins = Arc::new(PluginHost::new(
            data_dir.join("plugins"),
            settings.clone(),
            bots.clone(),
            team.clone(),
            secrets.clone(),
        ));
        let engine = Arc::new(TurnEngine::new(
            sessions.clone(),
            settings.clone(),
            memory.clone(),
            bots.clone(),
            checkpoints.clone(),
            secrets.clone(),
            probe_cache.clone(),
            scheduler.clone(),
            plugins.clone(),
            team.clone(),
            scripted,
            emit,
        ));
        team.attach_engine(Arc::downgrade(&engine));

        let state = Arc::new(Self {
            data_dir,
            scripted,
            app_version,
            adoption,
            settings,
            sessions,
            memory,
            bots,
            checkpoints,
            secrets,
            probe_cache,
            scheduler,
            team,
            plugins,
            engine,
            external_channel_sessions: Mutex::new(HashMap::new()),
            app_handle,
        });

        state.wire_plugin_callbacks();
        state
    }

    fn wire_plugin_callbacks(self: &Arc<Self>) {
        let weak_state = Arc::downgrade(self);
        let plugins = self.plugins.clone();
        let weak_for_sched = weak_state.clone();
        let weak_for_chan = weak_state;

        tauri::async_runtime::spawn(async move {
            plugins
                .set_schedule_runner(Arc::new(move |task: ScheduleRunInput| {
                    let weak = weak_for_sched.clone();
                    Box::pin(async move {
                        let Some(st) = weak.upgrade() else { return };
                        let bot = st.bots.resolve_bot(Some(&task.bot_id)).await;
                        if let Ok(sid) = st
                            .engine
                            .start(StartTurnInput {
                                session_id: None,
                                text: task.prompt,
                                space_id: task.space_id,
                                bot_id: Some(bot.id),
                                agent_name: Some(bot.name),
                                session_meta: None,
                                skip_user_message: false,
                                mode: None,
                            })
                            .await
                        {
                            let title: String = format!("[Schedule] {}", task.label)
                                .chars()
                                .take(80)
                                .collect();
                            let _ = st.sessions.rename(&sid, &title).await;
                            st.emit_event(AgentUiEvent::SessionChanged { session_id: sid });
                        }
                    })
                }))
                .await;

            plugins
                .set_channel_handler(Arc::new(move |binding, message: ChannelInboundMessage| {
                    let weak = weak_for_chan.clone();
                    Box::pin(async move {
                        let Some(st) = weak.upgrade() else {
                            return ChannelDispatchResult {
                                handled: false,
                                reply_text: None,
                                waiting_for_approval: false,
                            };
                        };
                        let sender_prefix = match message.sender_name.as_deref() {
                            Some(n) if !n.is_empty() => format!("[{} · {n}] ", binding.channel_type),
                            _ => format!("[{}] ", binding.channel_type),
                        };
                        let prompt = format!("{sender_prefix}{}", message.text);
                        // External channel messages must never auto-write to shared user memory (Invariant 18).

                        if binding.target_kind == "room" {
                            let _ = st
                                .team
                                .send_room_message(&binding.target_id, &prompt, crate::protocol::TurnMode::Normal)
                                .await;
                            st.emit_event(AgentUiEvent::SessionChanged {
                                session_id: binding.target_id.clone(),
                            });
                            let events = st.sessions.read(&binding.target_id).await.unwrap_or_default();
                            let waiting = !pending_gates_in(&events).is_empty()
                                || !pending_questions_in(&events).is_empty();
                            let reply_text = events.iter().rev().find_map(|e| match e {
                                SessionEvent::AssistantMessage { text, .. } => Some(text.clone()),
                                _ => None,
                            });
                            return ChannelDispatchResult {
                                handled: true,
                                reply_text,
                                waiting_for_approval: waiting,
                            };
                        }

                        let key = format!("{}:{}", binding.id, message.channel_id);
                        let existing_id = st.external_channel_sessions.lock().await.get(&key).cloned();
                        let bot = st.bots.resolve_bot(Some(&binding.target_id)).await;
                        let space_id = binding.space_id.clone().or(bot.default_space_id.clone());
                        let Ok(sid) = st
                            .engine
                            .start(StartTurnInput {
                                session_id: existing_id.clone(),
                                text: prompt,
                                space_id,
                                bot_id: Some(bot.id),
                                agent_name: Some(bot.name),
                                session_meta: None,
                                skip_user_message: false,
                                mode: None,
                            })
                            .await
                        else {
                            return ChannelDispatchResult {
                                handled: false,
                                reply_text: None,
                                waiting_for_approval: false,
                            };
                        };

                        if existing_id.is_none() {
                            st.external_channel_sessions
                                .lock()
                                .await
                                .insert(key, sid.clone());
                            let label = message
                                .sender_name
                                .as_deref()
                                .unwrap_or(&message.channel_id);
                            let title: String = format!("[{}] {label}", binding.channel_type)
                                .chars()
                                .take(80)
                                .collect();
                            let _ = st.sessions.rename(&sid, &title).await;
                        }
                        st.emit_event(AgentUiEvent::SessionChanged {
                            session_id: sid.clone(),
                        });
                        let events = st.sessions.read(&sid).await.unwrap_or_default();
                        let waiting = !pending_gates_in(&events).is_empty()
                            || !pending_questions_in(&events).is_empty();
                        let reply_text = events.iter().rev().find_map(|e| match e {
                            SessionEvent::AssistantMessage { text, .. } => Some(text.clone()),
                            _ => None,
                        });
                        ChannelDispatchResult {
                            handled: true,
                            reply_text,
                            waiting_for_approval: waiting,
                        }
                    })
                }))
                .await;

            plugins.reconcile(false).await;
        });
    }

    pub fn emit_event(&self, ev: AgentUiEvent) {
        let _ = self.app_handle.emit("moss://event", ev);
    }

    pub async fn model_status(&self, endpoint_id: Option<&str>) -> ModelStatus {
        let current = self.settings.load().await;
        let ep = endpoint_in(&current, endpoint_id);
        let api_key = self.secrets.resolve(ep.auth_ref.as_deref());
        let status = probe_model_for(
            &ep.url,
            ep.model.as_deref(),
            DEFAULT_CONTEXT_TOKENS,
            api_key.as_deref(),
        )
        .await;
        self.probe_cache
            .remember_for(status.clone(), ep.url, ep.model.as_deref())
            .await;
        status
    }
}
