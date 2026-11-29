use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    io::Read,
    sync::{Arc, Mutex},
    thread::{self, JoinHandle},
    time::{SystemTime, UNIX_EPOCH},
};
mod normalize;
use normalize::{Context, Normalizer};
pub const RECORD_BYTES: usize = 8192;
pub const RECORDS: usize = 1000;
pub const PAGE_BYTES: usize = 256 * 1024;
// Leave room for the public stream identifier and its JSON wrapper.
const PAGE_CONTENT_BYTES: usize = PAGE_BYTES - 256;
pub const PARTS: usize = 64;
pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Color {
    Muted,
    Red,
    Green,
    Blue,
    Cyan,
    Purple,
    Yellow,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Part {
    pub text: String,
    pub color: Option<Color>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Log {
    pub sequence: u64,
    pub received_at: u64,
    pub source: String,
    pub parts: Vec<Part>,
}
impl Log {
    pub fn text(&self) -> String {
        self.parts.iter().map(|p| p.text.as_str()).collect()
    }
    fn valid(&self) -> bool {
        self.sequence > 0
            && self.source.len() <= 64
            && self.parts.len() <= PARTS
            && self.parts.iter().map(|p| p.text.len()).sum::<usize>() <= RECORD_BYTES
            && self
                .parts
                .iter()
                .all(|p| !p.text.chars().any(|c| c.is_control() && c != '\t'))
    }
}
#[derive(Clone, Copy, Default, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Query {
    pub after: u64,
    pub until: Option<u64>,
    pub limit: usize,
}
impl Query {
    pub fn validate(&self) -> Result<(), String> {
        if self.limit == 0 || self.limit > 100 || self.until.is_some_and(|u| u < self.after) {
            Err("日志分页参数无效".into())
        } else {
            Ok(())
        }
    }
}
#[derive(Clone, Default, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Page {
    pub items: Vec<Log>,
    pub next: u64,
    pub until: u64,
    pub more: bool,
    pub gap: bool,
}
impl Page {
    pub fn validate(&self) -> Result<(), String> {
        if self.items.len() > 100
            || !self.items.windows(2).all(|p| p[0].sequence < p[1].sequence)
            || self.items.iter().any(|l| !l.valid())
            || self.items.last().is_some_and(|l| l.sequence != self.next)
            || self.next > self.until
            || (self.more && self.items.is_empty())
            || serde_json::to_vec(self).map_err(|e| e.to_string())?.len() > PAGE_BYTES
        {
            return Err("日志分页响应无效".into());
        }
        Ok(())
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Cursor {
    pub stream_id: String,
    pub sequence: u64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadPage {
    pub stream_id: String,
    pub page: Page,
}
#[derive(Default)]
pub(crate) struct Buffer {
    entries: VecDeque<Log>,
    sequence: u64,
}
impl Buffer {
    fn push(&mut self, source: &str, parts: Vec<Part>) {
        self.sequence += 1;
        self.entries.push_back(Log {
            sequence: self.sequence,
            received_at: now(),
            source: source.into(),
            parts,
        });
        self.trim();
    }
    fn trim(&mut self) {
        while self.entries.len() > RECORDS {
            self.entries.pop_front();
        }
    }
    pub(crate) fn clear(&mut self) {
        *self = Self::default();
    }
    pub(crate) fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
    pub(crate) fn merge(&mut self, page: &Page) -> Result<(), String> {
        page.validate()?;
        let mut entries: Vec<_> = self.entries.drain(..).collect();
        entries.extend(page.items.iter().cloned());
        entries.sort_by_key(|l| l.sequence);
        entries.dedup_by_key(|l| l.sequence);
        self.entries = entries.into();
        self.sequence = self
            .entries
            .back()
            .map(|l| l.sequence)
            .unwrap_or(self.sequence);
        self.trim();
        Ok(())
    }
    pub(crate) fn page(&self, q: Query) -> Result<Page, String> {
        q.validate()?;
        let last = self.entries.back().map(|l| l.sequence).unwrap_or(0);
        let until = q.until.unwrap_or(last).min(last).max(q.after);
        let first = self.entries.front().map(|l| l.sequence).unwrap_or(0);
        let mut page = Page {
            next: q.after,
            until,
            gap: q.after > last || first > q.after.saturating_add(1),
            ..Default::default()
        };
        for log in self
            .entries
            .iter()
            .filter(|l| l.sequence > q.after && l.sequence <= until)
        {
            if page.items.len() == q.limit {
                page.more = true;
                break;
            }
            let previous = page.next;
            page.items.push(log.clone());
            page.next = log.sequence;
            page.more = true;
            page.gap |= previous > 0 && log.sequence > previous.saturating_add(1);
            // Reserve the larger boolean spelling, including the complete page envelope.
            if serde_json::to_vec(&page).map_err(|e| e.to_string())?.len() + 2 > PAGE_CONTENT_BYTES
            {
                page.items.pop();
                page.next = previous;
                if page.items.is_empty() {
                    return Err("单条日志超过分页上限".into());
                }
                break;
            }
            page.more = false;
        }
        page.validate()?;
        Ok(page)
    }
    pub(crate) fn latest(&self) -> Result<Page, String> {
        let mut page = Page {
            until: self.entries.back().map(|l| l.sequence).unwrap_or(0),
            ..Default::default()
        };
        for log in self.entries.iter().rev().take(100) {
            page.items.insert(0, log.clone());
            page.next = page.until;
            if serde_json::to_vec(&page).map_err(|e| e.to_string())?.len() + 2 > PAGE_CONTENT_BYTES
            {
                page.items.remove(0);
                break;
            }
        }
        page.gap = self.entries.len() > page.items.len();
        if page.items.is_empty() {
            page.next = 0;
        }
        page.validate()?;
        Ok(page)
    }
}
#[derive(Clone, Default)]
pub struct Logs {
    buffer: Arc<Mutex<Buffer>>,
    context: Arc<Mutex<Arc<Context>>>,
}
impl Logs {
    pub fn redact(&self, secrets: Vec<String>) {
        *self.context.lock().unwrap() = Arc::new(Context::new(secrets));
    }
    pub(crate) fn release_context(&self) {
        self.redact(Vec::new());
    }
    fn normalizer(&self) -> Normalizer {
        Normalizer::new(self.context.lock().unwrap().clone())
    }
    fn commit(&self, source: &str, records: Vec<Vec<Part>>) {
        let mut buffer = self.buffer.lock().unwrap();
        for parts in records {
            buffer.push(source, parts);
        }
    }
    pub fn push(&self, source: &str, message: impl Into<String>) {
        let message = message.into();
        let mut normalizer = self.normalizer();
        for bytes in message.as_bytes().chunks(2048) {
            self.commit(source, normalizer.feed(bytes));
        }
        self.commit(source, normalizer.finish());
    }
    pub fn snapshot(&self) -> Vec<Log> {
        self.buffer
            .lock()
            .unwrap()
            .entries
            .iter()
            .cloned()
            .collect()
    }
    pub fn page(&self, query: Query) -> Result<Page, String> {
        self.buffer.lock().unwrap().page(query)
    }
    pub fn latest(&self) -> Result<Page, String> {
        self.buffer.lock().unwrap().latest()
    }
    pub fn reader(
        &self,
        mut input: impl Read + Send + 'static,
        source: &'static str,
        capture: Option<Arc<Mutex<Vec<u8>>>>,
    ) -> JoinHandle<()> {
        let logs = self.clone();
        let mut normalizer = self.normalizer();
        thread::spawn(move || {
            let mut bytes = [0; 2048];
            loop {
                let count = match input.read(&mut bytes) {
                    Ok(0) => break,
                    Ok(n) => n,
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(e) => {
                        logs.push("shell", format!("读取 {source} 失败：{e}"));
                        break;
                    }
                };
                if let Some(capture) = &capture {
                    let mut value = capture.lock().unwrap();
                    let remaining = (2 * 1024 * 1024usize).saturating_sub(value.len());
                    value.extend_from_slice(&bytes[..count.min(remaining)]);
                }
                logs.commit(source, normalizer.feed(&bytes[..count]));
            }
            logs.commit(source, normalizer.finish());
        })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn releasing_connection_context_preserves_redacted_history() {
        let logs = Logs::default();
        logs.redact(vec!["private-node-password".into()]);
        let old = Arc::downgrade(&logs.context.lock().unwrap());
        logs.push("core", "private-node-password");
        let history = logs.snapshot();
        logs.release_context();
        assert!(old.upgrade().is_none());
        assert!(!history[0].text().contains("private-node-password"));
        assert_eq!(logs.snapshot()[0].text(), history[0].text());
    }
    #[test]
    fn pages_count_encoded_parts_and_keep_a_fixed_end() {
        let logs = Logs::default();
        for _ in 0..100 {
            logs.push("core", "\"".repeat(RECORD_BYTES));
        }
        let first = logs
            .page(Query {
                after: 0,
                until: None,
                limit: 100,
            })
            .unwrap();
        assert!(first.more && !first.items.is_empty() && first.items.len() < 100);
        assert!(serde_json::to_vec(&first).unwrap().len() <= PAGE_BYTES);
        logs.push("core", "later");
        let second = logs
            .page(Query {
                after: first.next,
                until: Some(first.until),
                limit: 100,
            })
            .unwrap();
        assert_eq!(second.until, first.until);
        assert!(!second.items.iter().any(|l| l.text() == "later"));
        assert!(logs
            .page(Query {
                limit: 0,
                ..Default::default()
            })
            .is_err());
    }
    #[test]
    fn history_and_stop_pages_share_bounds_and_preserve_sequences() {
        let logs = Logs::default();
        for _ in 0..1100 {
            logs.push("core", "\t".repeat(RECORD_BYTES));
        }
        let tail = logs.latest().unwrap();
        assert!(tail.gap);
        let mut history = Buffer::default();
        history.merge(&tail).unwrap();
        history.merge(&tail).unwrap();
        assert_eq!(history.entries.len(), tail.items.len());
        assert!(
            history
                .page(Query {
                    after: 1,
                    until: None,
                    limit: 100
                })
                .unwrap()
                .gap
        );
        assert_eq!(logs.snapshot().len(), RECORDS);
    }
    #[test]
    fn reader_uses_frozen_secrets_and_preserves_the_original_capture() {
        struct InterruptedReader {
            bytes: std::io::Cursor<Vec<u8>>,
            interrupted: bool,
        }
        impl Read for InterruptedReader {
            fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
                if !self.interrupted {
                    self.interrupted = true;
                    return Err(std::io::ErrorKind::Interrupted.into());
                }
                self.bytes.read(&mut buffer[..1])
            }
        }
        let logs = Logs::default();
        logs.redact(vec!["old-secret".into()]);
        let bytes = b"\x1b[31mold-\x1b[0msecret\n".to_vec();
        let capture = Arc::new(Mutex::new(Vec::new()));
        let reader = logs.reader(
            InterruptedReader {
                bytes: std::io::Cursor::new(bytes.clone()),
                interrupted: false,
            },
            "stdout",
            Some(capture.clone()),
        );
        logs.redact(vec!["new-secret".into()]);
        reader.join().unwrap();
        logs.push("shell", "new-secret");
        assert_eq!(*capture.lock().unwrap(), bytes);
        assert!(logs.snapshot().iter().all(|l| l.text() == "[已隐藏]"));
    }
    #[test]
    fn invalid_remote_records_cannot_enter_history() {
        let mut history = Buffer::default();
        let mut page = Page {
            items: vec![Log {
                sequence: 1,
                received_at: 0,
                source: "stderr".into(),
                parts: vec![Part {
                    text: "\x1b[31mraw".into(),
                    color: None,
                }],
            }],
            next: 1,
            until: 1,
            ..Default::default()
        };
        assert!(history.merge(&page).is_err());
        page.items[0].parts[0].text = "safe".into();
        page.items.push(page.items[0].clone());
        assert!(history.merge(&page).is_err());
        assert!(history.is_empty());
    }
    #[test]
    fn long_plain_lines_do_not_emit_tiny_intermediate_records() {
        let logs = Logs::default();
        logs.push("core", "x".repeat(20000));
        assert_eq!(
            logs.snapshot()
                .iter()
                .map(|l| l.text().len())
                .collect::<Vec<_>>(),
            vec![8192, 8192, 3616]
        );
        let read = ReadPage {
            stream_id: "worker-18446744073709551615".into(),
            page: logs
                .page(Query {
                    after: 0,
                    until: None,
                    limit: 100,
                })
                .unwrap(),
        };
        assert!(serde_json::to_vec(&read).unwrap().len() <= PAGE_BYTES);
    }
}
