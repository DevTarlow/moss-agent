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
                if step > 0 && value.is_multiple_of(step) {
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

pub fn parse_schedule_tasks(raw: Option<&serde_json::Value>) -> Vec<ScheduledTaskConfig> {
    let Some(arr) = raw.and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| serde_json::from_value::<ScheduledTaskConfig>(item.clone()).ok())
        .collect()
}

pub fn duration_until_next_minute(now: &DateTime<Local>) -> Duration {
    let elapsed_ms = (now.second() as u64)
        .saturating_mul(1_000)
        .saturating_add((now.nanosecond() / 1_000_000) as u64);
    let remaining_ms = 60_000u64.saturating_sub(elapsed_ms).max(100);
    // Small cushion past :00 so timer wakeups don't land at :59.999
    Duration::from_millis(remaining_ms.saturating_add(50))
}

fn should_fire_cron_task(
    last_minute: &mut HashMap<String, String>,
    task: &ScheduledTaskConfig,
    now: &DateTime<Local>,
) -> bool {
    let key = now.format("%Y-%m-%d-%H-%M").to_string();
    if last_minute.get(&task.id) == Some(&key) {
        return false;
    }
    let Some(ref expr) = task.cron else {
        return false;
    };
    if matches_cron(expr, now) {
        last_minute.insert(task.id.clone(), key);
        true
    } else {
        false
    }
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
                    let wait = duration_until_next_minute(&Local::now());
                    tokio::select! {
                        _ = tok.cancelled() => break,
                        _ = tokio::time::sleep(wait) => {
                            let now = Local::now();
                            for task in &cron_tasks {
                                if should_fire_cron_task(&mut last_minute, task, &now) {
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

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn recovers_from_malformed_schedule_entries() {
        let raw = serde_json::json!([
            {"id": "ok1", "botId": "moss", "prompt": "check mail", "cron": "* * * * *"},
            {"id": 123, "bad": true},
            {"botId": "moss"},
            {"id": "ok2", "botId": "moss", "prompt": "status", "intervalMinutes": 15}
        ]);
        let parsed = parse_schedule_tasks(Some(&raw));
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].id, "ok1");
        assert_eq!(parsed[1].id, "ok2");
        assert!(parse_schedule_tasks(Some(&serde_json::json!("not-an-array"))).is_empty());
    }

    #[test]
    fn minute_alignment_and_duplicate_fire_guard() {
        let t1 = Local.with_ymd_and_hms(2026, 6, 15, 10, 5, 12).unwrap();
        let wait = duration_until_next_minute(&t1);
        assert!(wait >= Duration::from_secs(48) && wait <= Duration::from_secs(49));

        let task = ScheduledTaskConfig {
            id: "t1".to_string(),
            label: "T1".to_string(),
            bot_id: "moss".to_string(),
            space_id: None,
            prompt: "hi".to_string(),
            interval_minutes: None,
            cron: Some("5 10 * * *".to_string()),
            enabled: Some(true),
        };
        let mut last = HashMap::new();
        assert!(should_fire_cron_task(&mut last, &task, &t1));
        let t1_later = Local.with_ymd_and_hms(2026, 6, 15, 10, 5, 55).unwrap();
        assert!(!should_fire_cron_task(&mut last, &task, &t1_later));
        let t_next_min = Local.with_ymd_and_hms(2026, 6, 15, 10, 6, 0).unwrap();
        assert!(!should_fire_cron_task(&mut last, &task, &t_next_min));
        let t_next_day = Local.with_ymd_and_hms(2026, 6, 16, 10, 5, 0).unwrap();
        assert!(should_fire_cron_task(&mut last, &task, &t_next_day));
    }
}
