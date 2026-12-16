use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Datelike, Local, Timelike};
use serde::Deserialize;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

pub const SCHEDULES_PLUGIN_NAME: &str = "plugin-schedules";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTaskConfig {
    pub id: String,
    #[serde(default)]
    pub label: String,
    pub bot_id: String,
    pub space_id: Option<String>,
    pub prompt: String,
    pub interval_minutes: Option<f64>,
    pub cron: Option<String>,
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct ScheduleRunInput {
    pub task_id: String,
    pub label: String,
    pub bot_id: String,
    pub space_id: Option<String>,
    pub prompt: String,
}

pub type ScheduleRunnerFn =
    Arc<dyn Fn(ScheduleRunInput) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

fn match_cron_field(field: &str, value: u32) -> bool {
    for raw in field.trim().split(',') {
        let part = raw.trim();
        if part == "*" {
            return true;
        }
        if let Some(rest) = part.strip_prefix("*/") {
            if let Ok(step) = rest.parse::<u32>() {
                if step > 0 && value % step == 0 {
                    return true;
                }
            }
            continue;
        }
        if let Some((a, b)) = part.split_once('-') {
            if let (Ok(start), Ok(end)) = (a.parse::<u32>(), b.parse::<u32>()) {
                if value >= start && value <= end {
                    return true;
                }
            }
            continue;
        }
        if let Ok(exact) = part.parse::<u32>() {
            if exact == value {
                return true;
            }
        }
    }
    false
}

pub fn matches_cron(expression: &str, dt: &DateTime<Local>) -> bool {
    let fields: Vec<&str> = expression.split_whitespace().collect();
    if fields.len() != 5 {
        return false;
    }
    match_cron_field(fields[0], dt.minute())
        && match_cron_field(fields[1], dt.hour())
        && match_cron_field(fields[2], dt.day())
        && match_cron_field(fields[3], dt.month())
        && match_cron_field(fields[4], dt.weekday().num_days_from_sunday())
}

pub struct SchedulesRuntime {
    cancel: CancellationToken,
}

impl SchedulesRuntime {
    pub fn start(tasks: Vec<ScheduledTaskConfig>, runner: ScheduleRunnerFn) -> Self {
        let cancel = CancellationToken::new();
        let active_tasks: Vec<ScheduledTaskConfig> = tasks
            .into_iter()
            .filter(|t| {
                !t.id.is_empty() && !t.prompt.trim().is_empty() && t.enabled != Some(false)
            })
            .collect();
        let running: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));

        for task in &active_tasks {
            if let Some(mins) = task.interval_minutes {
                if mins.is_finite() && mins >= 1.0 {
                    let dur = Duration::from_millis((mins * 60_000.0).round() as u64);
                    let t = task.clone();
                    let r = runner.clone();
                    let run_set = running.clone();
                    let tok = cancel.clone();
                    tokio::spawn(async move {
                        loop {
                            tokio::select! {
                                _ = tok.cancelled() => break,
                                _ = tokio::time::sleep(dur) => {
                                    trigger_task(&t, &r, &run_set).await;
                                }
                            }
                        }
                    });
                }
            }
        }

        let cron_tasks: Vec<ScheduledTaskConfig> = active_tasks
            .into_iter()
            .filter(|t| t.cron.as_deref().map(str::trim).is_some_and(|s| !s.is_empty()))
            .collect();
        if !cron_tasks.is_empty() {
            let tok = cancel.clone();
            let r = runner;
            let run_set = running;
            tokio::spawn(async move {
                let mut last_minute: HashMap<String, String> = HashMap::new();
                loop {
                    tokio::select! {
                        _ = tok.cancelled() => break,
                        _ = tokio::time::sleep(Duration::from_secs(60)) => {
                            let now = Local::now();
                            let key = now.format("%Y-%m-%d-%H-%M").to_string();
                            for task in &cron_tasks {
                                if last_minute.get(&task.id) == Some(&key) {
                                    continue;
                                }
                                if let Some(ref expr) = task.cron {
                                    if matches_cron(expr, &now) {
                                        last_minute.insert(task.id.clone(), key.clone());
                                        let tc = task.clone();
                                        let rc = r.clone();
                                        let rsc = run_set.clone();
                                        tokio::spawn(async move {
                                            trigger_task(&tc, &rc, &rsc).await;
                                        });
                                    }
                                }
                            }
                        }
                    }
                }
            });
        }

        Self { cancel }
    }

    pub fn stop(&self) {
        self.cancel.cancel();
    }
}

async fn trigger_task(
    task: &ScheduledTaskConfig,
    runner: &ScheduleRunnerFn,
    running: &Arc<Mutex<HashSet<String>>>,
) {
    {
        let mut set = running.lock().await;
        if set.contains(&task.id) {
            return;
        }
        set.insert(task.id.clone());
    }
    let input = ScheduleRunInput {
        task_id: task.id.clone(),
        label: if task.label.is_empty() {
            task.id.clone()
        } else {
            task.label.clone()
        },
        bot_id: task.bot_id.clone(),
        space_id: task.space_id.clone(),
        prompt: task.prompt.clone(),
    };
    runner(input).await;
    running.lock().await.remove(&task.id);
}
