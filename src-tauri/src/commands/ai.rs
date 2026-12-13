use std::time::Duration;

use serde_json::{json, Value};
use tauri::State;

use crate::error::AppError;
use crate::types::{
    AiConfigStatus, AiProvider, AiQueryRequest, AiQueryResponse, Engine, SecretKind,
    StoredAiConfig,
};
use crate::AppState;

fn ai_secret_profile_id(provider: AiProvider) -> &'static str {
    match provider {
        AiProvider::Ollama => "__ai__:ollama",
        AiProvider::Openai => "__ai__:openai",
        AiProvider::Anthropic => "__ai__:anthropic",
        AiProvider::Gemini => "__ai__:gemini",
    }
}

fn default_base_url(provider: AiProvider) -> &'static str {
    match provider {
        AiProvider::Ollama => "http://127.0.0.1:11434",
        AiProvider::Openai => "https://api.openai.com/v1",
        AiProvider::Anthropic => "https://api.anthropic.com",
        AiProvider::Gemini => "https://generativelanguage.googleapis.com",
    }
}

fn engine_label(engine: Engine) -> &'static str {
    match engine {
        Engine::Postgres => "PostgreSQL SQL",
        Engine::Mysql => "MySQL / MariaDB SQL",
        Engine::Sqlite => "SQLite SQL",
        Engine::Duckdb => "DuckDB SQL",
        Engine::Redis => "Redis CLI commands",
        Engine::Mongo => "MongoDB JSON command",
    }
}

pub(crate) fn extract_code_and_explanation(raw: &str) -> (String, String) {
    let trimmed = raw.trim();
    if let Some(fence_start) = trimmed.find("```") {
        let after_start = &trimmed[fence_start + 3..];
        let body_start = after_start.find('\n').map(|i| i + 1).unwrap_or(0);
        let rest = &after_start[body_start..];
        if let Some(fence_end) = rest.find("```") {
            let code = rest[..fence_end].trim().to_string();
            let before = trimmed[..fence_start].trim();
            let after = rest[fence_end + 3..].trim();
            let explanation = [before, after]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n\n");
            return (code, explanation);
        }
    }
    (trimmed.to_string(), String::new())
}

fn build_prompts(req: &AiQueryRequest) -> (String, String) {
    let dialect = engine_label(req.engine);
    let system = format!(
        "You are an expert {dialect} assistant embedded in a local desktop database client.\n\
         Return a concise, accurate {dialect} query wrapped inside a single fenced code block (```sql ... ``` or ```json ... ``` or ```redis ... ```), \
         followed by a brief 1-2 sentence explanation.\n\
         Use ONLY the provided schema metadata (tables/columns/collections). Do not invent tables or columns that are not listed unless explicitly asked."
    );

    let mut parts = Vec::new();
    if let Some(schema) = req.schema_context.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("Schema metadata:\n{schema}"));
    }
    if let Some(current) = req.current_query.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("Current query:\n{current}"));
    }
    if let Some(err) = req.error_message.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("Database error / plan:\n{err}"));
    }
    let task_line = match req.mode.as_str() {
        "fix" => format!("Fix the query error above. {}", req.prompt.trim()),
        "optimize" => format!(
            "Analyze and optimize the query above (suggest indexes in comments if helpful). {}",
            req.prompt.trim()
        ),
        _ => req.prompt.trim().to_string(),
    };
    parts.push(format!("Task:\n{task_line}"));
    (system, parts.join("\n\n"))
}

fn call_provider_blocking(
    config: &StoredAiConfig,
    api_key: Option<String>,
    system: String,
    user: String,
) -> Result<String, AppError> {
    let base = config
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default_base_url(config.provider))
        .trim_end_matches('/');
    let agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(45)))
        .build()
        .new_agent();

    match config.provider {
        AiProvider::Ollama => {
            let url = format!("{base}/api/chat");
            let body = json!({
                "model": config.model,
                "stream": false,
                "messages": [
                    { "role": "system", "content": system },
                    { "role": "user", "content": user }
                ]
            });
            let mut resp = agent
                .post(&url)
                .send_json(body)
                .map_err(|e| AppError::Connection(format!("Ollama request failed ({url}): {e}")))?;
            let data: Value = resp
                .body_mut()
                .read_json()
                .map_err(|e| AppError::Connection(format!("Invalid Ollama response: {e}")))?;
            data.pointer("/message/content")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .ok_or_else(|| AppError::Connection("Ollama returned an empty response".into()))
        }
        AiProvider::Openai => {
            let key = api_key
                .filter(|k| !k.trim().is_empty())
                .ok_or_else(|| AppError::Validation("OpenAI API key is not configured. Open Settings → AI Assistant.".into()))?;
            let url = format!("{base}/chat/completions");
            let body = json!({
                "model": config.model,
                "temperature": 0.1,
                "messages": [
                    { "role": "system", "content": system },
                    { "role": "user", "content": user }
                ]
            });
            let mut resp = agent
                .post(&url)
                .header("Authorization", &format!("Bearer {key}"))
                .send_json(body)
                .map_err(|e| AppError::Connection(format!("OpenAI request failed: {e}")))?;
            let data: Value = resp
                .body_mut()
                .read_json()
                .map_err(|e| AppError::Connection(format!("Invalid OpenAI response: {e}")))?;
            data.pointer("/choices/0/message/content")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .ok_or_else(|| AppError::Connection("OpenAI returned an empty response".into()))
        }
        AiProvider::Anthropic => {
            let key = api_key
                .filter(|k| !k.trim().is_empty())
                .ok_or_else(|| AppError::Validation("Anthropic API key is not configured. Open Settings → AI Assistant.".into()))?;
            let url = format!("{base}/v1/messages");
            let body = json!({
                "model": config.model,
                "max_tokens": 1024,
                "system": system,
                "messages": [
                    { "role": "user", "content": user }
                ]
            });
            let mut resp = agent
                .post(&url)
                .header("x-api-key", &key)
                .header("anthropic-version", "2023-06-01")
                .send_json(body)
                .map_err(|e| AppError::Connection(format!("Anthropic request failed: {e}")))?;
            let data: Value = resp
                .body_mut()
                .read_json()
                .map_err(|e| AppError::Connection(format!("Invalid Anthropic response: {e}")))?;
            data.pointer("/content/0/text")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .ok_or_else(|| AppError::Connection("Anthropic returned an empty response".into()))
        }
        AiProvider::Gemini => {
            let key = api_key
                .filter(|k| !k.trim().is_empty())
                .ok_or_else(|| AppError::Validation("Gemini API key is not configured. Open Settings → AI Assistant.".into()))?;
            let url = format!(
                "{base}/v1beta/models/{}:generateContent?key={key}",
                config.model
            );
            let body = json!({
                "systemInstruction": { "parts": [{ "text": system }] },
                "contents": [{ "role": "user", "parts": [{ "text": user }] }]
            });
            let mut resp = agent
                .post(&url)
                .send_json(body)
                .map_err(|e| AppError::Connection(format!("Gemini request failed: {e}")))?;
            let data: Value = resp
                .body_mut()
                .read_json()
                .map_err(|e| AppError::Connection(format!("Invalid Gemini response: {e}")))?;
            data.pointer("/candidates/0/content/parts/0/text")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .ok_or_else(|| AppError::Connection("Gemini returned an empty response".into()))
        }
    }
}

#[tauri::command]
pub(crate) fn ai_get_config(state: State<'_, AppState>) -> Result<AiConfigStatus, AppError> {
    let _lock = state.storage_lock()?;
    let stored = state.storage.load_ai_config()?;
    let has_api_key = state
        .secrets
        .get(ai_secret_profile_id(stored.provider), SecretKind::DbPassword)
        .ok()
        .flatten()
        .is_some_and(|s| !s.trim().is_empty());
    Ok(AiConfigStatus {
        provider: stored.provider,
        model: stored.model,
        base_url: stored.base_url,
        has_api_key,
    })
}

#[tauri::command]
pub(crate) fn ai_save_config(
    state: State<'_, AppState>,
    provider: AiProvider,
    model: String,
    base_url: Option<String>,
    api_key: Option<String>,
    clear_api_key: Option<bool>,
) -> Result<AiConfigStatus, AppError> {
    let trimmed_model = model.trim().to_string();
    if trimmed_model.is_empty() {
        return Err(AppError::Validation("Model name must not be empty".into()));
    }
    let clean_url = base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let secret_id = ai_secret_profile_id(provider);
    if clear_api_key == Some(true) {
        let _ = state.secrets.delete(secret_id, SecretKind::DbPassword);
    } else if let Some(key) = api_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        state
            .secrets
            .set(secret_id, SecretKind::DbPassword, key)?;
    }

    let stored = StoredAiConfig {
        provider,
        model: trimmed_model,
        base_url: clean_url,
    };
    {
        let _lock = state.storage_lock()?;
        state.storage.save_ai_config(&stored)?;
    }
    let has_api_key = state
        .secrets
        .get(secret_id, SecretKind::DbPassword)
        .ok()
        .flatten()
        .is_some_and(|s| !s.trim().is_empty());

    Ok(AiConfigStatus {
        provider: stored.provider,
        model: stored.model,
        base_url: stored.base_url,
        has_api_key,
    })
}

#[tauri::command]
pub(crate) async fn ai_generate_query(
    state: State<'_, AppState>,
    request: AiQueryRequest,
) -> Result<AiQueryResponse, AppError> {
    if request.prompt.trim().is_empty() && request.mode == "generate" {
        return Err(AppError::Validation("Enter a prompt for the AI assistant".into()));
    }
    let config = {
        let _lock = state.storage_lock()?;
        state.storage.load_ai_config()?
    };
    let api_key = state
        .secrets
        .get(ai_secret_profile_id(config.provider), SecretKind::DbPassword)
        .ok()
        .flatten();

    let (system, user) = build_prompts(&request);
    let provider = config.provider;
    let model = config.model.clone();
    let raw = tokio::task::spawn_blocking(move || {
        call_provider_blocking(&config, api_key, system, user)
    })
    .await
    .map_err(|e| AppError::Connection(format!("AI worker failed: {e}")))??;

    let (query, explanation) = extract_code_and_explanation(&raw);
    Ok(AiQueryResponse {
        query,
        explanation,
        provider,
        model,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_fenced_sql_and_explanation_cleanly() {
        let sample = "Here is the query:\n```sql\nSELECT id, name FROM users LIMIT 10;\n```\nUses the primary key index.";
        let (code, expl) = extract_code_and_explanation(sample);
        assert_eq!(code, "SELECT id, name FROM users LIMIT 10;");
        assert!(expl.contains("primary key index"));
    }

    #[test]
    fn handles_plain_unfenced_sql() {
        let (code, expl) = extract_code_and_explanation("SELECT 1;");
        assert_eq!(code, "SELECT 1;");
        assert!(expl.is_empty());
    }
}
