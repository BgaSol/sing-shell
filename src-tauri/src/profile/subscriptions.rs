use super::{
    catalog::{self, Changes, Subscription},
    import, service, Profile,
};
use crate::{
    app::{Admission, Kind, Receipt},
    settings::SettingsStore,
};
use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
pub mod network;

#[derive(Clone)]
pub(crate) struct Draft {
    pub id: Option<String>,
    pub expected: u64,
    pub name: String,
    pub url: String,
}
impl Draft {
    pub fn apply(&self, profile: &mut Profile, id: &str) -> Result<(), String> {
        if profile
            .subscriptions
            .iter()
            .any(|s| s.url == self.url && s.id != id)
        {
            return Err("此订阅已添加，请返回已有来源查看".into());
        }
        if let Some(existing) = &self.id {
            catalog::source(profile, existing, self.expected)?;
            let source = profile
                .subscriptions
                .iter_mut()
                .find(|s| s.id == *existing)
                .unwrap();
            source.name = self.name.clone();
            source.url = self.url.clone();
            source.revision += 1;
            source.updated_at = crate::logs::now();
        } else {
            let mut name = self.name.clone();
            let mut suffix = 2;
            while profile.subscriptions.iter().any(|s| s.name == name) {
                name = format!("{} ({suffix})", self.name);
                suffix += 1;
            }
            profile.subscriptions.push(Subscription {
                id: id.into(),
                name,
                url: self.url.clone(),
                revision: 1,
                updated_at: crate::logs::now(),
            });
        }
        Ok(())
    }
}
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub operation_id: u64,
    pub source_id: Option<String>,
    pub phase: String,
    pub preview: Option<service::Preview>,
    pub changes: Option<Changes>,
    pub error: Option<String>,
    pub skipped: usize,
}
#[derive(Default)]
struct State {
    task: Task,
    cancel: Option<Arc<AtomicBool>>,
}
pub struct Service {
    store: Arc<SettingsStore>,
    profiles: Arc<service::Service>,
    gate: Arc<Admission>,
    state: Mutex<State>,
}
impl Service {
    pub fn new(
        store: Arc<SettingsStore>,
        profiles: Arc<service::Service>,
        gate: Arc<Admission>,
    ) -> Arc<Self> {
        Arc::new(Self {
            store,
            profiles,
            gate,
            state: Mutex::new(State::default()),
        })
    }
    pub fn snapshot(&self) -> Task {
        self.state.lock().unwrap().task.clone()
    }
    pub fn prepare(
        self: &Arc<Self>,
        name: String,
        url: String,
        id: Option<String>,
        expected: u64,
    ) -> Result<Receipt, String> {
        let url = catalog::url(&url)?;
        let settings = self.store.snapshot();
        if let Some(id) = &id {
            catalog::source(&settings.profile, id, expected)?;
        }
        if settings
            .profile
            .subscriptions
            .iter()
            .any(|s| s.url == url && Some(&s.id) != id.as_ref())
        {
            return Err("此订阅已添加，请返回已有来源查看".into());
        }
        let name = if name.trim().is_empty() {
            reqwest::Url::parse(&url)
                .unwrap()
                .host_str()
                .unwrap()
                .to_string()
        } else {
            catalog::name(&name)?
        };
        self.start(
            Draft {
                id,
                expected,
                name,
                url,
            },
            false,
        )
    }
    pub fn refresh(self: &Arc<Self>, id: String) -> Result<Receipt, String> {
        let settings = self.store.snapshot();
        let source = settings
            .profile
            .subscriptions
            .iter()
            .find(|s| s.id == id)
            .ok_or("订阅已删除")?;
        self.start(
            Draft {
                id: Some(id),
                expected: source.revision,
                name: source.name.clone(),
                url: source.url.clone(),
            },
            true,
        )
    }
    fn start(self: &Arc<Self>, draft: Draft, refresh: bool) -> Result<Receipt, String> {
        if self.store.error().is_some() {
            return Err("设置无法读取，请先处理存储错误".into());
        }
        let op = self.gate.begin(Kind::SubscriptionFetch)?;
        let receipt = op.receipt();
        let preview_ticket = if refresh {
            None
        } else {
            Some(self.profiles.reserve_subscription(op.id))
        };
        *self.state.lock().unwrap() = State {
            task: Task {
                operation_id: op.id,
                source_id: draft.id.clone(),
                phase: "fetching".into(),
                ..Default::default()
            },
            cancel: Some(op.cancel.clone()),
        };
        let service = self.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let result = (|| {
                let content = network::get(&draft.url, &op.cancel)?;
                let normalized = service.profiles.normalize(&content, &op.cancel)?;
                let parsed = import::parse(&normalized)?;
                if parsed.nodes.is_empty() {
                    return Err("未发现可导入节点，已有节点已保留".to_string());
                }
                // A damaged record cannot be used as proof that an old node disappeared.
                if !parsed.complete {
                    return Err("订阅存在无法完整识别的节点参数，已有节点已保留".into());
                }
                let skipped = parsed.items.iter().filter(|i| i.error.is_some()).count();
                if refresh {
                    let id = draft.id.as_ref().unwrap();
                    let mut changes = Changes::default();
                    service.store.subscription(|p| {
                        crate::core::package::cancelled(&op.cancel)?;
                        draft.apply(p, id)?;
                        changes = catalog::reconcile(p, id, parsed.nodes)?;
                        Ok(())
                    })?;
                    Ok((None, Some(changes), skipped))
                } else {
                    let preview = service.profiles.prepare_subscription(
                        draft,
                        parsed,
                        op.id,
                        preview_ticket.unwrap(),
                        op.cancel.clone(),
                    )?;
                    Ok((Some(preview), None, skipped))
                }
            })();
            let mut state = service.state.lock().unwrap();
            if state.task.operation_id == op.id {
                match result {
                    Ok((preview, changes, skipped)) => {
                        state.task.phase = if preview.is_some() {
                            "ready"
                        } else {
                            "succeeded"
                        }
                        .into();
                        state.task.preview = preview;
                        state.task.changes = changes;
                        state.task.skipped = skipped;
                    }
                    Err(error) => {
                        state.task.phase = if op.cancel.load(Ordering::Acquire) {
                            "cancelled"
                        } else {
                            "failed"
                        }
                        .into();
                        state.task.error = Some(error);
                    }
                }
            }
            // A visible terminal result also means the task has released its admission slot.
            drop(op);
        });
        Ok(receipt)
    }
    pub fn cancel(&self, operation: u64) {
        let mut state = self.state.lock().unwrap();
        if state.task.operation_id == operation {
            if let Some(cancel) = &state.cancel {
                cancel.store(true, Ordering::Release);
            }
            if state.task.phase == "ready" {
                state.task.phase = "cancelled".into();
                state.task.preview = None;
            }
        }
        drop(state);
        self.profiles.cancel_subscription(operation);
    }
    pub fn cancel_source(&self, id: &str) -> Result<(), String> {
        let task = self.snapshot();
        if task.source_id.as_deref() == Some(id) {
            self.cancel(task.operation_id);
            self.gate.wait_operation(task.operation_id)?;
        }
        Ok(())
    }
    pub fn rename(&self, id: String, name: String, expected: u64) -> Result<(), String> {
        let _op = self.gate.begin(Kind::Profile)?;
        let name = catalog::name(&name)?;
        self.store.subscription(|p| {
            catalog::source(p, &id, expected)?;
            let source = p.subscriptions.iter_mut().find(|s| s.id == id).unwrap();
            source.name = name;
            source.revision += 1;
            Ok(())
        })?;
        Ok(())
    }
}
