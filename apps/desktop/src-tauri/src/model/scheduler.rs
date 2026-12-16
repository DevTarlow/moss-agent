use std::collections::HashMap;
use std::sync::Arc;

use tokio::sync::{Mutex, OwnedSemaphorePermit, Semaphore};
use tokio_util::sync::CancellationToken;

struct SlotEntry {
    limit: usize,
    sem: Arc<Semaphore>,
}

pub struct EndpointScheduler {
    default_max: usize,
    lanes: Mutex<HashMap<String, SlotEntry>>,
}

impl EndpointScheduler {
    pub fn new(default_max: usize) -> Self {
        Self {
            default_max: default_max.max(1),
            lanes: Mutex::new(HashMap::new()),
        }
    }

    pub async fn acquire(
        &self,
        url: &str,
        max_concurrent: Option<usize>,
        cancel: &CancellationToken,
    ) -> Result<OwnedSemaphorePermit, String> {
        let limit = max_concurrent.unwrap_or(self.default_max).clamp(1, 8);
        let sem = {
            let mut map = self.lanes.lock().await;
            let entry = map.entry(url.to_string()).or_insert_with(|| SlotEntry {
                limit,
                sem: Arc::new(Semaphore::new(limit)),
            });
            if entry.limit != limit {
                entry.limit = limit;
                entry.sem = Arc::new(Semaphore::new(limit));
            }
            entry.sem.clone()
        };

        tokio::select! {
            _ = cancel.cancelled() => Err("Cancelled.".to_string()),
            res = sem.acquire_owned() => res.map_err(|e| e.to_string()),
        }
    }
}
