use serde::Serialize;
use std::{
    sync::{Mutex, MutexGuard},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_updater::{Update, UpdaterExt};

const STATE_EVENT: &str = "app-update-state";
pub const UPDATE_EXIT_CODE: i32 = 76;
const CHECK_ERROR: &str = "Could not check for an update. Try again.";
const SAVE_ERROR: &str = "Your notes could not be saved. The update was canceled.";
const INSTALL_ERROR: &str = "Could not install the update. Check that RayNote is in an Applications folder you can write to, then try again.";

pub struct Updates(Mutex<UpdateState>);

enum UpdateState {
    Unavailable,
    Idle,
    Checking,
    Current,
    Available(Update),
    Downloading { version: String, percent: Option<u8> },
    Verifying(String),
    Ready(Update, Vec<u8>),
    Installing(String),
    Failed(&'static str),
}

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum UpdateStatus {
    Unavailable,
    Idle,
    Checking,
    Current,
    Available { version: String, notes: Option<String> },
    Downloading { version: String, percent: Option<u8> },
    Verifying { version: String },
    Installing { version: String },
    Failed { message: &'static str },
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSnapshot {
    installed_version: String,
    status: UpdateStatus,
}

impl Updates {
    pub fn new(config: Option<&serde_json::Value>) -> Self {
        let configured = config.is_some_and(|config| {
            config["pubkey"].as_str().is_some_and(|key| !key.is_empty())
                && config["endpoints"]
                    .as_array()
                    .is_some_and(|urls| !urls.is_empty())
                && config["requireSignedVersion"].as_bool() == Some(true)
        });
        Self(Mutex::new(if configured {
            UpdateState::Idle
        } else {
            UpdateState::Unavailable
        }))
    }

    fn lock(&self) -> MutexGuard<'_, UpdateState> {
        self.0.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn set(&self, app: &AppHandle, state: UpdateState) -> UpdateSnapshot {
        *self.lock() = state;
        self.publish(app)
    }

    fn publish(&self, app: &AppHandle) -> UpdateSnapshot {
        let snapshot = self.snapshot(app);
        let _ = app.emit(STATE_EVENT, &snapshot);
        snapshot
    }

    fn snapshot(&self, app: &AppHandle) -> UpdateSnapshot {
        let status = match &*self.lock() {
            UpdateState::Unavailable => UpdateStatus::Unavailable,
            UpdateState::Idle => UpdateStatus::Idle,
            UpdateState::Checking => UpdateStatus::Checking,
            UpdateState::Current => UpdateStatus::Current,
            UpdateState::Available(update) => UpdateStatus::Available {
                version: update.version.clone(),
                notes: update.body.as_deref().map(|notes| notes.chars().take(16000).collect()),
            },
            UpdateState::Downloading { version, percent } => UpdateStatus::Downloading {
                version: version.clone(),
                percent: *percent,
            },
            UpdateState::Verifying(version) => UpdateStatus::Verifying {
                version: version.clone(),
            },
            UpdateState::Ready(update, _) => UpdateStatus::Installing {
                version: update.version.clone(),
            },
            UpdateState::Installing(version) => UpdateStatus::Installing {
                version: version.clone(),
            },
            UpdateState::Failed(message) => UpdateStatus::Failed { message },
        };
        UpdateSnapshot {
            installed_version: app.package_info().version.to_string(),
            status,
        }
    }
}

#[tauri::command]
pub fn get_app_update_state(app: AppHandle, updates: State<'_, Updates>) -> UpdateSnapshot {
    updates.snapshot(&app)
}

#[tauri::command]
pub async fn check_for_app_update(
    app: AppHandle,
    updates: State<'_, Updates>,
) -> Result<UpdateSnapshot, String> {
    let checking = {
        let mut state = updates.lock();
        if matches!(
            *state,
            UpdateState::Idle
                | UpdateState::Current
                | UpdateState::Available(_)
                | UpdateState::Failed(_)
        ) {
            *state = UpdateState::Checking;
            true
        } else {
            false
        }
    };
    if !checking {
        return Ok(updates.snapshot(&app));
    }

    updates.publish(&app);
    let result = match app
        .updater_builder()
        .timeout(Duration::from_secs(30))
        .configure_client(|client| client.https_only(true))
        .build()
    {
        Ok(updater) => updater.check().await,
        Err(error) => Err(error),
    };
    let state = match result {
        Ok(Some(update)) if update.download_url.scheme() == "https" => {
            UpdateState::Available(update)
        }
        Ok(Some(_)) => UpdateState::Failed(CHECK_ERROR),
        Ok(None) => UpdateState::Current,
        Err(error) => {
            eprintln!("RayNote update check failed: {error}");
            UpdateState::Failed(CHECK_ERROR)
        }
    };
    Ok(updates.set(&app, state))
}

#[tauri::command]
pub async fn install_app_update(
    window: WebviewWindow,
    app: AppHandle,
    updates: State<'_, Updates>,
) -> Result<UpdateSnapshot, String> {
    if window.label() != "settings" {
        return Err("Updates can only be installed from Settings.".into());
    }

    let candidate = {
        let mut state = updates.lock();
        if let UpdateState::Available(update) = &*state {
            let new_state = UpdateState::Downloading { version: update.version.clone(), percent: None };
            match std::mem::replace(&mut *state, new_state) {
                UpdateState::Available(update) => Some(update),
                _ => unreachable!(),
            }
        } else {
            None
        }
    };
    let Some(mut candidate) = candidate else {
        return Ok(updates.snapshot(&app));
    };

    updates.publish(&app);
    candidate.timeout = Some(Duration::from_secs(300));
    let mut downloaded = 0u64;
    let mut last_report = Instant::now();
    let mut last_percent = None;
    let version = &candidate.version;
    let download = candidate.download(
        |chunk, total| {
            downloaded = downloaded.saturating_add(chunk as u64);
            let percent = total.filter(|total| *total > 0)
                .map(|total| (downloaded.saturating_mul(100) / total).min(100) as u8);
            if percent != last_percent
                && (last_percent.is_none() || last_report.elapsed() >= Duration::from_millis(150))
            {
                last_report = Instant::now();
                last_percent = percent;
                updates.set(&app, UpdateState::Downloading { version: version.clone(), percent });
            }
        },
        || { updates.set(&app, UpdateState::Verifying(version.clone())); },
    ).await;
    match download {
        Ok(bytes) => {
            let snapshot = updates.set(&app, UpdateState::Ready(candidate, bytes));
            app.exit(UPDATE_EXIT_CODE);
            Ok(snapshot)
        }
        Err(error) => {
            eprintln!("RayNote update download failed: {error}");
            Ok(updates.set(
                &app,
                UpdateState::Failed("Could not download or verify the update. Try again."),
            ))
        }
    }
}

pub fn is_ready(app: &AppHandle) -> bool {
    matches!(*app.state::<Updates>().lock(), UpdateState::Ready(_, _))
}

pub fn cancel_install_if_ready(app: &AppHandle) -> bool {
    let updates = app.state::<Updates>();
    {
        let mut state = updates.lock();
        if !matches!(*state, UpdateState::Ready(_, _)) {
            return false;
        }
        *state = UpdateState::Failed(SAVE_ERROR);
    }
    updates.publish(app);
    true
}

pub fn install_ready(app: &AppHandle) -> bool {
    let updates = app.state::<Updates>();
    let (candidate, bytes) = {
        let mut state = updates.lock();
        let UpdateState::Ready(candidate, _) = &*state else {
            return false;
        };
        let installing = UpdateState::Installing(candidate.version.clone());
        let UpdateState::Ready(candidate, bytes) = std::mem::replace(&mut *state, installing)
        else {
            unreachable!()
        };
        (candidate, bytes)
    };
    // Called only after the editor has acknowledged the final save.
    let db = app.state::<std::sync::Arc<crate::database::Database>>();
    let writer = db.writer.lock().unwrap_or_else(|e| e.into_inner());
    if let Err(error) = crate::database::recovery::checkpoint(&writer) {
        eprintln!("RayNote upgrade backup failed: {error}");
        drop(writer);
        updates.set(app, UpdateState::Failed(
            "Update canceled. RayNote couldn't verify a backup of your notes. Check free space and folder permissions, then try again.",
        ));
        return false;
    }
    if let Err(error) = candidate.install(bytes) {
        eprintln!("RayNote update installation failed: {error}");
        updates.set(app, UpdateState::Failed(INSTALL_ERROR));
        return false;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_build_uses_the_signed_release_feed() {
        let app: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let config = &app["plugins"]["updater"];
        let plugin: tauri_plugin_updater::Config = serde_json::from_value(config.clone()).unwrap();

        assert_eq!(plugin.endpoints.len(), 1);
        assert_eq!(
            plugin.endpoints[0].as_str(),
            "https://github.com/rashmiofficial45/RayNote/releases/latest/download/latest.json"
        );
        assert!(matches!(*Updates::new(Some(config)).lock(), UpdateState::Idle));
    }

    #[test]
    fn incomplete_configuration_disables_updates() {
        let config = serde_json::json!({"pubkey": "test", "endpoints": ["https://example.com"]});
        assert!(matches!(*Updates::new(Some(&config)).lock(), UpdateState::Unavailable));
    }
}
