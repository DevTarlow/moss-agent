use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex};

use tokio::sync::{watch, Mutex};
use tokio_util::sync::CancellationToken;

struct LaneInner {
    limit: usize,
    in_flight: usize,
}

struct Lane {
    inner: StdMutex<LaneInner>,
    changed_tx: watch::Sender<u64>,
    changed_rx: watch::Receiver<u64>,
}

pub struct SchedulerPermit {
    lane: Arc<Lane>,
}

impl Drop for SchedulerPermit {
    fn drop(&mut self) {
        let mut st = self.lane.inner.lock().unwrap();
        st.in_flight = st.in_flight.saturating_sub(1);
        drop(st);
        self.lane.changed_tx.send_modify(|v| *v = v.wrapping_add(1));
    }
}

pub struct EndpointScheduler {
    default_max: usize,
    lanes: Mutex<HashMap<String, Arc<Lane>>>,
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
    ) -> Result<SchedulerPermit, String> {
        let limit = max_concurrent.unwrap_or(self.default_max).clamp(1, 8);
        let lane = {
            let mut map = self.lanes.lock().await;
            map.entry(url.to_string())
                .or_insert_with(|| {
                    let (changed_tx, changed_rx) = watch::channel(0u64);
                    Arc::new(Lane {
                        inner: StdMutex::new(LaneInner {
                            limit,
                            in_flight: 0,
                        }),
                        changed_tx,
                        changed_rx,
                    })
                })
                .clone()
        };

        let mut rx = lane.changed_rx.clone();
        loop {
            let grew = {
                let mut st = lane.inner.lock().unwrap();
                let old_limit = st.limit;
                st.limit = limit;
                if st.in_flight < st.limit {
                    st.in_flight += 1;
                    return Ok(SchedulerPermit { lane: lane.clone() });
                }
                rx.borrow_and_update();
                st.limit > old_limit
            };
            if grew {
                lane.changed_tx.send_modify(|v| *v = v.wrapping_add(1));
            }
            tokio::select! {
                _ = cancel.cancelled() => return Err("Cancelled.".to_string()),
                res = rx.changed() => {
                    if res.is_err() {
                        return Err("Scheduler closed.".to_string());
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn shrinking_limit_never_allows_exceeding_max_concurrent() {
        let sched = EndpointScheduler::new(2);
        let cancel = CancellationToken::new();
        let p1 = sched.acquire("http://a", Some(2), &cancel).await.unwrap();
        let p2 = sched.acquire("http://a", Some(2), &cancel).await.unwrap();

        // Request a third permit while limit shrinks to 1; must wait until BOTH p1 and p2 drop.
        let p3_try = tokio::time::timeout(
            Duration::from_millis(40),
            sched.acquire("http://a", Some(1), &cancel),
        )
        .await;
        assert!(p3_try.is_err(), "third permit must not bypass held permits");

        drop(p1);
        let p3_try2 = tokio::time::timeout(
            Duration::from_millis(40),
            sched.acquire("http://a", Some(1), &cancel),
        )
        .await;
        assert!(
            p3_try2.is_err(),
            "with limit=1 and 1 permit still held, must still block"
        );

        drop(p2);
        let _p3 = tokio::time::timeout(
            Duration::from_millis(200),
            sched.acquire("http://a", Some(1), &cancel),
        )
        .await
        .expect("should acquire after both permits dropped")
        .unwrap();
    }
}
