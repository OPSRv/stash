//! Tauri commands for recorder FX, plus the operations behind them. The agent
//! (`recorder/agent.rs`) calls the same `pub async fn`s, and every mutation
//! emits `recorder:fx:changed` so an open FX panel follows along.

use std::collections::HashMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use super::{FxConfig, FxSlot, FxState, FxTake, DOWNLOAD_URL, MIN_BIN_BYTES};
use crate::modules::recorder::commands::RecorderState;

#[derive(Debug, Clone, Serialize)]
pub struct FxStatus {
    /// The sidecar binary is available.
    pub installed: bool,
    pub host_running: bool,
    /// `{sample_rate, buffer, input, output}` while the engine runs.
    pub engine: Option<Value>,
    pub config: FxConfig,
    pub slot_errors: HashMap<String, String>,
}

pub fn status(app: &AppHandle) -> FxStatus {
    let st = app.state::<FxState>();
    FxStatus {
        installed: st.bin_path().is_some(),
        host_running: st.host_running(),
        engine: st.engine.lock().ok().and_then(|e| e.clone()),
        config: st.config.lock().map(|c| c.clone()).unwrap_or_default(),
        slot_errors: st.slot_errors.lock().map(|e| e.clone()).unwrap_or_default(),
    }
}

fn changed(app: &AppHandle) -> FxStatus {
    let s = status(app);
    let _ = app.emit("recorder:fx:changed", &s);
    s
}

/// Push the configured chain to the running sidecar (no-op when it isn't).
pub async fn sync_chain(app: &AppHandle) -> Result<(), String> {
    let st = app.state::<FxState>();
    if !st.host_running() {
        return Ok(());
    }
    let slots = st.config.lock().map_err(|e| e.to_string())?.chain.clone();
    let res = st.call(app, json!({ "cmd": "set_chain", "slots": slots })).await?;
    let mut errors = HashMap::new();
    for r in res.get("slots").and_then(Value::as_array).into_iter().flatten() {
        if r.get("ok").and_then(Value::as_bool) == Some(false) {
            let key = r.get("key").and_then(Value::as_str).unwrap_or_default().to_string();
            let msg = r.get("error").and_then(Value::as_str).unwrap_or("failed to load").to_string();
            errors.insert(key, msg);
        }
    }
    *st.slot_errors.lock().map_err(|e| e.to_string())? = errors;
    Ok(())
}

/// Turn the FX engine on (spawn host, load chain, open devices) or off
/// (save plugin states, stop the host).
pub async fn enable(app: &AppHandle, on: bool) -> Result<FxStatus, String> {
    let st = app.state::<FxState>();
    if on {
        if st.bin_path().is_none() {
            return Err("the plugin host isn't installed yet — install it from the FX panel".into());
        }
        // Make sure the host exists before pushing the chain.
        st.call(app, json!({ "cmd": "ping" })).await?;
        sync_chain(app).await?;
        let args = st.config.lock().map_err(|e| e.to_string())?.start_args();
        let info = st.call(app, args).await?;
        *st.engine.lock().map_err(|e| e.to_string())? = Some(info);
    } else {
        if st.take.lock().map(|t| t.is_some()).unwrap_or(false) {
            return Err("can't turn FX off while recording".into());
        }
        let _ = st.refresh_states(app).await;
        st.shutdown();
    }
    st.config.lock().map_err(|e| e.to_string())?.enabled = on;
    st.save_config()?;
    Ok(changed(app))
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct FxPatch {
    /// Device name; `""` = system default.
    pub input: Option<String>,
    pub output: Option<String>,
    pub channel: Option<String>,
    pub buffer: Option<u32>,
    pub monitor: Option<bool>,
    pub monitor_gain: Option<f32>,
    pub input_gain: Option<f32>,
    pub sync_offset_ms: Option<i64>,
}

pub async fn set_config(app: &AppHandle, patch: FxPatch) -> Result<FxStatus, String> {
    let st = app.state::<FxState>();
    let (restart, live) = {
        let mut c = st.config.lock().map_err(|e| e.to_string())?;
        let before = c.clone();
        if let Some(v) = patch.input {
            c.input = Some(v).filter(|s| !s.is_empty());
        }
        if let Some(v) = patch.output {
            c.output = Some(v).filter(|s| !s.is_empty());
        }
        if let Some(v) = patch.channel {
            c.channel = v;
        }
        if let Some(v) = patch.buffer {
            c.buffer = v;
        }
        if let Some(v) = patch.monitor {
            c.monitor = v;
        }
        if let Some(v) = patch.monitor_gain {
            c.monitor_gain = v;
        }
        if let Some(v) = patch.input_gain {
            c.input_gain = v;
        }
        if let Some(v) = patch.sync_offset_ms {
            c.sync_offset_ms = v;
        }
        c.normalize();
        let restart = c.input != before.input || c.output != before.output || c.buffer != before.buffer;
        let live = c.monitor != before.monitor
            || c.monitor_gain != before.monitor_gain
            || c.input_gain != before.input_gain
            || c.channel != before.channel;
        (restart.then(|| c.start_args()), live.then(|| {
            json!({
                "cmd": "configure",
                "monitor": c.monitor,
                "monitor_gain": c.monitor_gain,
                "input_gain": c.input_gain,
                "channel": c.channel,
            })
        }))
    };
    st.save_config()?;
    if st.engine_running() {
        if let Some(args) = restart {
            let info = st.call(app, args).await?;
            *st.engine.lock().map_err(|e| e.to_string())? = Some(info);
        } else if let Some(cmd) = live {
            st.call(app, cmd).await?;
        }
    }
    Ok(changed(app))
}

/// A scanned plugin, as listed by `recorder_fx_plugins`.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct PluginRef {
    pub format: String,
    #[serde(default)]
    pub path: String,
    pub uid: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub vendor: String,
}

/// Best match for `query` among scanned plugins: exact name, then
/// "vendor name" containing every word of the query.
pub fn find_plugin(list: &[Value], query: &str) -> Option<PluginRef> {
    let q = query.trim().to_lowercase();
    let label = |v: &Value| {
        format!(
            "{} {}",
            v.get("vendor").and_then(Value::as_str).unwrap_or(""),
            v.get("name").and_then(Value::as_str).unwrap_or("")
        )
        .to_lowercase()
    };
    let words: Vec<&str> = q.split_whitespace().collect();
    list.iter()
        .find(|v| v.get("name").and_then(Value::as_str).map(str::to_lowercase).as_deref() == Some(q.as_str()))
        .or_else(|| list.iter().find(|v| { let l = label(v); words.iter().all(|w| l.contains(w)) }))
        .and_then(|v| serde_json::from_value(v.clone()).ok())
}

pub async fn add_plugin(app: &AppHandle, p: PluginRef) -> Result<FxStatus, String> {
    let st = app.state::<FxState>();
    {
        let mut c = st.config.lock().map_err(|e| e.to_string())?;
        if c.chain.len() >= 16 {
            return Err("the chain is full (16 plugins)".into());
        }
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        c.chain.push(FxSlot {
            key: format!("fx-{nonce:x}"),
            format: p.format,
            path: p.path,
            uid: p.uid,
            name: p.name,
            vendor: p.vendor,
            state: None,
            bypass: false,
        });
        c.normalize();
    }
    st.save_config()?;
    sync_chain(app).await?;
    Ok(changed(app))
}

/// Edit the chain in place, then persist + push. Plugin states are pulled
/// first so a reorder never forgets an unsaved GUI tweak.
pub async fn edit_chain(
    app: &AppHandle,
    f: impl FnOnce(&mut Vec<FxSlot>) -> Result<(), String>,
) -> Result<FxStatus, String> {
    let st = app.state::<FxState>();
    let _ = st.refresh_states(app).await;
    f(&mut st.config.lock().map_err(|e| e.to_string())?.chain)?;
    st.save_config()?;
    sync_chain(app).await?;
    Ok(changed(app))
}

pub async fn set_bypass(app: &AppHandle, key: &str, on: bool) -> Result<FxStatus, String> {
    let st = app.state::<FxState>();
    {
        let mut c = st.config.lock().map_err(|e| e.to_string())?;
        let slot = c.chain.iter_mut().find(|s| s.key == key).ok_or("no such plugin in the chain")?;
        slot.bypass = on;
    }
    st.save_config()?;
    if st.host_running() {
        st.call(app, json!({ "cmd": "bypass", "key": key, "on": on })).await?;
    }
    Ok(changed(app))
}

pub fn plugins_cache(st: &FxState) -> PathBuf {
    st.dir.join("plugins.json")
}

pub async fn list_plugins(app: &AppHandle, rescan: bool) -> Result<Vec<Value>, String> {
    let st = app.state::<FxState>();
    let cache = plugins_cache(&st);
    if !rescan {
        if let Some(v) = std::fs::read(&cache).ok().and_then(|b| serde_json::from_slice::<Vec<Value>>(&b).ok()) {
            return Ok(v);
        }
    }
    let res = st.call(app, json!({ "cmd": "scan" })).await?;
    let list = res.get("plugins").and_then(Value::as_array).cloned().unwrap_or_default();
    std::fs::create_dir_all(&st.dir).map_err(|e| e.to_string())?;
    let _ = std::fs::write(&cache, serde_json::to_vec(&list).unwrap_or_default());
    Ok(list)
}

/// Stop the FX capture started by `recorder_fx_record_start`.
pub struct StoppedTake {
    pub path: PathBuf,
    pub start_unix_ms: f64,
}

pub async fn stop_recording(app: &AppHandle, take_id: &str) -> Result<Option<StoppedTake>, String> {
    let st = app.state::<FxState>();
    let take = {
        let mut g = st.take.lock().map_err(|e| e.to_string())?;
        if g.as_ref().is_some_and(|t| t.take_id == take_id) {
            g.take()
        } else {
            None
        }
    };
    let Some(take) = take else { return Ok(None) };
    let info = st.call(app, json!({ "cmd": "record_stop" })).await?;
    Ok(Some(StoppedTake {
        path: take.path,
        start_unix_ms: info.get("start_unix_ms").and_then(Value::as_f64).unwrap_or(0.0),
    }))
}

// ------------------------------------------------------------------ commands

#[tauri::command]
pub fn recorder_fx_status(app: AppHandle) -> FxStatus {
    status(&app)
}

#[tauri::command]
pub async fn recorder_fx_install(app: AppHandle, state: State<'_, FxState>) -> Result<FxStatus, String> {
    let dest = state.installed_bin();
    download_bin(&app, &dest).await?;
    Ok(changed(&app))
}

#[tauri::command]
pub async fn recorder_fx_plugins(app: AppHandle, rescan: bool) -> Result<Vec<Value>, String> {
    list_plugins(&app, rescan).await
}

#[tauri::command]
pub async fn recorder_fx_devices(app: AppHandle, state: State<'_, FxState>) -> Result<Value, String> {
    state.call(&app, json!({ "cmd": "devices" })).await
}

#[tauri::command]
pub async fn recorder_fx_enable(app: AppHandle, enabled: bool) -> Result<FxStatus, String> {
    enable(&app, enabled).await
}

#[tauri::command]
pub async fn recorder_fx_set_config(app: AppHandle, patch: FxPatch) -> Result<FxStatus, String> {
    set_config(&app, patch).await
}

#[tauri::command]
pub async fn recorder_fx_add(app: AppHandle, plugin: PluginRef) -> Result<FxStatus, String> {
    add_plugin(&app, plugin).await
}

#[tauri::command]
pub async fn recorder_fx_remove(app: AppHandle, key: String) -> Result<FxStatus, String> {
    edit_chain(&app, |c| {
        let before = c.len();
        c.retain(|s| s.key != key);
        if c.len() == before {
            return Err("no such plugin in the chain".into());
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn recorder_fx_move(app: AppHandle, key: String, to: usize) -> Result<FxStatus, String> {
    edit_chain(&app, |c| {
        let from = c.iter().position(|s| s.key == key).ok_or("no such plugin in the chain")?;
        let slot = c.remove(from);
        c.insert(to.min(c.len()), slot);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn recorder_fx_bypass(app: AppHandle, key: String, on: bool) -> Result<FxStatus, String> {
    set_bypass(&app, &key, on).await
}

#[tauri::command]
pub async fn recorder_fx_open_editor(app: AppHandle, state: State<'_, FxState>, key: String) -> Result<(), String> {
    if !state.host_running() {
        return Err("turn FX on to open plugin windows".into());
    }
    state.call(&app, json!({ "cmd": "open_editor", "key": key })).await.map(|_| ())
}

#[tauri::command]
pub async fn recorder_fx_params(app: AppHandle, state: State<'_, FxState>, key: String) -> Result<Value, String> {
    let res = state.call(&app, json!({ "cmd": "params", "key": key })).await?;
    Ok(res.get("params").cloned().unwrap_or(Value::Array(vec![])))
}

#[tauri::command]
pub async fn recorder_fx_set_param(
    app: AppHandle,
    state: State<'_, FxState>,
    key: String,
    id: u32,
    value: f64,
) -> Result<(), String> {
    state
        .call(&app, json!({ "cmd": "set_param", "key": key, "id": id, "value": value }))
        .await
        .map(|_| ())
}

/// Start capturing the processed signal for an open take (`recorder_begin`).
#[tauri::command]
pub async fn recorder_fx_record_start(
    app: AppHandle,
    state: State<'_, FxState>,
    rec: State<'_, RecorderState>,
    take_id: String,
) -> Result<(), String> {
    if !state.engine_running() {
        return Err("the FX engine is off".into());
    }
    if !take_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("bad take id".into());
    }
    let path = rec.audio_dir.join(format!("{take_id}.fx.wav"));
    state
        .call(&app, json!({ "cmd": "record_start", "path": path.to_string_lossy() }))
        .await?;
    *state.take.lock().map_err(|e| e.to_string())? = Some(FxTake { take_id, path });
    Ok(())
}

// ------------------------------------------------------------------ install

async fn download_bin(app: &AppHandle, dest: &std::path::Path) -> Result<(), String> {
    use futures_util::StreamExt;
    use std::io::Write;

    let dir = dest.parent().ok_or("bad install path")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let client = reqwest::Client::builder()
        .user_agent("stash-app/fxhost-downloader")
        .redirect(reqwest::redirect::Policy::limited(10))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .get(DOWNLOAD_URL)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("download plugin host: {e}"))?;
    let total = resp.content_length().unwrap_or(0);
    let tmp = dest.with_extension("part");
    let mut file = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
    let mut stream = resp.bytes_stream();
    let mut received = 0u64;
    let mut last = std::time::Instant::now();
    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            e.to_string()
        })?;
        file.write_all(&bytes).map_err(|e| e.to_string())?;
        received += bytes.len() as u64;
        if last.elapsed().as_millis() >= 100 {
            last = std::time::Instant::now();
            let _ = app.emit("recorder:fx:install", json!({ "received": received, "total": total }));
        }
    }
    drop(file);
    if received < MIN_BIN_BYTES {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("the download looks incomplete ({received} bytes)"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
    }
    std::fs::rename(&tmp, dest).map_err(|e| e.to_string())?;
    let _ = app.emit("recorder:fx:install", json!({ "received": received, "total": received, "done": true }));
    Ok(())
}
