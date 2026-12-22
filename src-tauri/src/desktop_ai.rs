// Product guidance + pinned Claude IDs. Account routes, API keys, permissions,
// and executable paths are local policy and cannot be supplied by the feed.
use base64::{engine::general_purpose::STANDARD, Engine};
use ring::signature;
use serde::Deserialize;
use std::{
    collections::HashSet,
    path::PathBuf,
    sync::{OnceLock, RwLock},
    time::Duration,
};

const URL: &str = "https://lingcode.dev/desktop/ai-v1.json";
const PUBLIC: &str = "KCrB3WZkDTWwh/Kdj/MWCw88XEhICLaT8OvJ8aLj0qE=";
const BUNDLED: &[u8] = include_bytes!("../desktop-ai.json");
const LIMIT: usize = 32768;

#[derive(Deserialize)]
struct Envelope {
    payload: String,
    signature: String,
}
#[derive(Deserialize)]
struct Row {
    id: String,
    name: String,
    detail: String,
}
#[derive(Deserialize)]
struct Document {
    schema: u8,
    revision: u64,
    instructions: String,
    models: Vec<Row>,
}

fn verified(bytes: &[u8]) -> Option<Document> {
    if bytes.len() > LIMIT {
        return None;
    }
    let envelope: Envelope = serde_json::from_slice(bytes).ok()?;
    let key = signature::UnparsedPublicKey::new(&signature::ED25519, STANDARD.decode(PUBLIC).ok()?);
    key.verify(
        envelope.payload.as_bytes(),
        &STANDARD.decode(envelope.signature).ok()?,
    )
    .ok()?;
    let doc: Document = serde_json::from_str(&envelope.payload).ok()?;
    if doc.schema != 1
        || doc.revision == 0
        || !(1..=4096).contains(&doc.instructions.len())
        || doc.instructions.chars().any(char::is_control)
        || !(1..=32).contains(&doc.models.len())
    {
        return None;
    }
    let mut ids = HashSet::new();
    for row in &doc.models {
        let (_, rest) = row
            .id
            .strip_prefix("claude-")?
            .split_once('-')
            .filter(|(family, _)| {
                matches!(*family, "opus" | "sonnet" | "haiku" | "fable" | "mythos")
            })?;
        if !ids.insert(&row.id)
            || !(1..=60).contains(&rest.len())
            || !rest
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            || [&row.name, &row.detail].iter().any(|s| {
                !(1..=64).contains(&s.len())
                    || !s
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b" .()-".contains(&b))
            })
        {
            return None;
        }
    }
    Some(doc)
}

fn cache() -> Option<PathBuf> {
    Some(
        dirs::config_dir()?
            .join("com.lingcodebaby.app")
            .join("desktop-ai-v1.json"),
    )
}

fn catalog() -> &'static RwLock<Document> {
    static DOC: OnceLock<RwLock<Document>> = OnceLock::new();
    DOC.get_or_init(|| {
        let bundled = verified(BUNDLED).expect("signed built-in desktop configuration");
        let cached = cache().and_then(|path| {
            if std::fs::metadata(&path).ok()?.len() > LIMIT as u64 {
                return None;
            }
            verified(&std::fs::read(path).ok()?)
        });
        RwLock::new(
            cached
                .filter(|d| d.revision >= bundled.revision)
                .unwrap_or(bundled),
        )
    })
}

pub fn guidance() -> String {
    catalog().read().unwrap().instructions.clone()
}

// Keep existing saved conversations, preferences and keyboard menu IDs stable.
fn tag(id: &str) -> &str {
    match id {
        "claude-opus-5-5" => "opus55",
        "claude-fable-5-2" => "fable52",
        "claude-fable-5-1" => "fable51",
        "claude-fable-5" => "fable",
        _ => id,
    }
}

#[tauri::command]
pub fn desktop_models() -> Vec<(String, String)> {
    catalog()
        .read()
        .unwrap()
        .models
        .iter()
        .map(|m| (tag(&m.id).to_string(), m.name.clone()))
        .collect()
}

pub async fn refresh() -> Option<()> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(6))
        .build()
        .ok()?;
    let mut response = client.get(URL).send().await.ok()?;
    if response.status() != reqwest::StatusCode::OK {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > LIMIT {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    let next = verified(&bytes)?;
    let mut current = catalog().write().unwrap();
    if next.revision <= current.revision {
        return None;
    }
    if let Some(path) = cache() {
        if let Some(dir) = path.parent() {
            if let Ok(mut temp) = tempfile::NamedTempFile::new_in(dir) {
                use std::io::Write;
                if temp.write_all(&bytes).is_ok() {
                    let _ = temp.persist(&path);
                }
            }
        }
    }
    *current = next;
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn signed_defaults_and_tampered_guidance() {
        let doc = verified(BUNDLED).unwrap();
        assert_eq!(doc.models[0].id, "claude-opus-5-6");
        assert_eq!(doc.models[1].id, "claude-sonnet-5-6");
        assert!(doc.instructions.contains("ctx.model.generate"));
        assert_eq!(tag("claude-opus-5-5"), "opus55");
        let changed = std::str::from_utf8(BUNDLED).unwrap().replace("$5", "$9");
        assert!(verified(changed.as_bytes()).is_none());
        assert!(verified(b"{}").is_none());
        assert!(verified(&vec![0; LIMIT + 1]).is_none());
    }
}
