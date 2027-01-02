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
const CHECK_TIMEOUT: Duration = Duration::from_secs(90);
// GitHub serves release files from four addresses, tried one after another.
// Without a limit, one unreachable address stalls for the system's TCP timeout
// (over a minute). The limit is shared between them, so each gets 2.5 seconds.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

// The updater keeps this configuration for both the check and the download.
fn configure_connection(client: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    client.read_timeout(CHECK_TIMEOUT).connect_timeout(CONNECT_TIMEOUT)
}

fn is_connection_failure(error: &tauri_plugin_updater::Error) -> bool {
    matches!(error, tauri_plugin_updater::Error::Reqwest(e) if e.is_connect())
}

async fn check_with_retry<T, E, F: std::future::Future<Output = Result<T, E>>>(
    mut check: impl FnMut() -> F,
    transient: impl FnOnce(&E) -> bool,
) -> Result<T, E> {
    match check().await {
        Err(error) if transient(&error) => check().await,
        result => result,
    }
}
const SAVE_ERROR: &str = "Your notes could not be saved. The update was canceled.";
const INSTALL_ERROR: &str = "Could not install the update. Check that RayNote is in an Applications folder you can write to, then try again.";

pub struct Updates(Mutex<UpdateState>);

enum UpdateState {
    Unavailable,
    Idle,
    Checking,
    Current,
    Available(Update),
    Downloading { version: String, total: Option<u64>, downloaded: u64 },
    Verifying(String),
    /// Verified and waiting for the user to restart or quit.
    Downloaded(Update, Vec<u8>),
    /// The app is exiting to install this update.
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
    Downloading { version: String, total: Option<u64>, percent: Option<u8>, downloaded: u64 },
    Verifying { version: String },
    Ready { version: String, notes: Option<String> },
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
                notes: display_notes(update),
            },
            UpdateState::Downloaded(update, _) => UpdateStatus::Ready {
                version: update.version.clone(),
                notes: display_notes(update),
            },
            UpdateState::Downloading { version, total, downloaded } => UpdateStatus::Downloading {
                version: version.clone(),
                percent: download_percent(*downloaded, *total),
                total: *total,
                downloaded: *downloaded,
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

fn display_notes(update: &Update) -> Option<String> {
    update.body.as_deref().map(|notes| notes.chars().take(16000).collect())
}

/// Replacing the app swaps its bundle, which needs write access to it and its
/// folder. Without that macOS asks for an administrator, which should only
/// happen after the user chooses to update.
fn can_replace_without_prompt() -> bool {
    std::env::current_exe()
        .ok()
        .and_then(|exe| tauri_plugin_updater::extract_path_from_executable(&exe).ok())
        .is_some_and(|bundle| is_replaceable(&bundle))
}

fn is_replaceable(bundle: &std::path::Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    extern "C" {
        fn access(path: *const std::ffi::c_char, mode: std::ffi::c_int) -> std::ffi::c_int;
    }
    const W_OK: std::ffi::c_int = 2;
    let writable = |path: &std::path::Path| {
        std::ffi::CString::new(path.as_os_str().as_bytes())
            // SAFETY: the pointer is a valid NUL-terminated string for the call.
            .is_ok_and(|path| unsafe { access(path.as_ptr(), W_OK) } == 0)
    };
    bundle.extension().is_some_and(|extension| extension == "app")
        && writable(bundle)
        && bundle.parent().is_some_and(writable)
}

#[tauri::command]
pub fn get_app_update_state(app: AppHandle, updates: State<'_, Updates>) -> UpdateSnapshot {
    updates.snapshot(&app)
}

#[tauri::command]
pub async fn check_for_app_update(
    app: AppHandle,
    updates: State<'_, Updates>,
    automatic: Option<bool>,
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
        .timeout(CHECK_TIMEOUT)
        .configure_client(|client| configure_connection(client).https_only(true))
        .build()
    {
        Ok(updater) => check_with_retry(
            || updater.check(),
            |error| matches!(error, tauri_plugin_updater::Error::Reqwest(e)
                if e.is_timeout() || e.is_connect()),
        ).await,
        Err(error) => Err(error),
    };
    let state = match result {
        Ok(Some(update)) if update.download_url.scheme() == "https" => {
            if automatic == Some(true) && can_replace_without_prompt() {
                match download(&app, &updates, &update).await {
                    Ok(bytes) => UpdateState::Downloaded(update, bytes),
                    // Offer it instead, so the user can start the download.
                    Err(error) => {
                        eprintln!("RayNote automatic update download failed: {error}");
                        UpdateState::Available(update)
                    }
                }
            } else {
                UpdateState::Available(update)
            }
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

// The universal updater archive is shared by both Mac architectures.
// Older manifests lack this field. It is a display hint only, never used for verification.
fn archive_size(manifest: &serde_json::Value) -> Option<u64> {
    manifest.get("archive_size")?.as_u64().filter(|n| *n > 0)
}

fn download_percent(downloaded: u64, total: Option<u64>) -> Option<u8> {
    if downloaded == 0 {
        return Some(0);
    }
    total.filter(|size| *size >= downloaded)
        .map(|size| (u128::from(downloaded) * 100 / u128::from(size)) as u8)
}

/// Downloads and verifies `update`, publishing progress. Nothing is installed.
async fn download(
    app: &AppHandle,
    updates: &Updates,
    update: &Update,
) -> Result<Vec<u8>, tauri_plugin_updater::Error> {
    let mut candidate = update.clone();
    candidate.timeout = Some(Duration::from_secs(300));
    let expected_size = archive_size(&candidate.raw_json);
    let version = &candidate.version;
    updates.set(app, UpdateState::Downloading {
        version: version.clone(), total: expected_size, downloaded: 0,
    });
    let mut retried = false;
    loop {
        let mut downloaded = 0u64;
        let mut last_report: Option<Instant> = None;
        let result = candidate.download(
            |chunk, total| {
                downloaded = downloaded.saturating_add(chunk as u64);
                // A chunked response may never include a Content-Length. Report
                // bytes from the first chunk and throttle subsequent IPC events.
                let total = total.filter(|n| *n > 0).or(expected_size).filter(|n| *n >= downloaded);
                if total == Some(downloaded) || last_report.is_none_or(|last| last.elapsed() >= Duration::from_millis(200)) {
                    last_report = Some(Instant::now());
                    updates.set(app, UpdateState::Downloading {
                        version: version.clone(),
                        total,
                        downloaded,
                    });
                }
            },
            || { updates.set(app, UpdateState::Verifying(version.clone())); },
        ).await;
        match result {
            // Nothing has been received yet, so starting again is safe.
            Err(error) if !retried && is_connection_failure(&error) => retried = true,
            result => return result,
        }
    }
}

#[tauri::command]
pub async fn install_app_update(
    window: WebviewWindow,
    app: AppHandle,
    updates: State<'_, Updates>,
) -> Result<UpdateSnapshot, String> {
    // Already downloaded and verified: only the restart is left.
    if begin_install(&updates) {
        let snapshot = updates.publish(&app);
        app.exit(UPDATE_EXIT_CODE);
        return Ok(snapshot);
    }
    if window.label() != "settings" {
        return Err("Updates can only be installed from Settings.".into());
    }

    let candidate = {
        let mut state = updates.lock();
        if let UpdateState::Available(update) = &*state {
            let new_state = UpdateState::Downloading {
                version: update.version.clone(), total: archive_size(&update.raw_json), downloaded: 0,
            };
            match std::mem::replace(&mut *state, new_state) {
                UpdateState::Available(update) => Some(update),
                _ => unreachable!(),
            }
        } else {
            None
        }
    };
    let Some(candidate) = candidate else {
        return Ok(updates.snapshot(&app));
    };

    match download(&app, &updates, &candidate).await {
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

fn begin_install(updates: &Updates) -> bool {
    let mut state = updates.lock();
    if !matches!(*state, UpdateState::Downloaded(_, _)) {
        return false;
    }
    let UpdateState::Downloaded(update, bytes) = std::mem::replace(&mut *state, UpdateState::Idle) else {
        unreachable!()
    };
    *state = UpdateState::Ready(update, bytes);
    true
}

/// Installs an update that is already downloaded while RayNote quits. Notes are
/// saved by then. A failure never blocks quitting: the next launch offers it again.
pub fn install_on_quit(app: &AppHandle) {
    if can_replace_without_prompt() && begin_install(&app.state::<Updates>()) {
        install_ready(app);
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

    #[allow(deprecated)] // The updater installs this same provider.
    fn test_client(host: &str, addresses: &[std::net::SocketAddr]) -> reqwest::ClientBuilder {
        let _ = rustls::crypto::ring::default_provider().install_default();
        reqwest::Client::builder().no_proxy().resolve_to_addrs(host, addresses)
    }

    #[test]
    fn an_unreachable_download_address_is_skipped_quickly() {
        use std::io::{Read, Write};

        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = server.local_addr().unwrap().port();
        std::thread::spawn(move || {
            // Other local programs may probe a new port, so answer every connection.
            for mut stream in server.incoming().flatten() {
                std::thread::spawn(move || {
                    let _ = stream.read(&mut [0; 1024]);
                    let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
                });
            }
        });
        // 192.0.2.0/24 is reserved for documentation and never answers.
        let addresses = ["192.0.2.1", "192.0.2.2", "192.0.2.3", "127.0.0.1"]
            .map(|ip| std::net::SocketAddr::new(ip.parse().unwrap(), port));
        let client = configure_connection(test_client("download.test", &addresses)).build().unwrap();
        let started = Instant::now();
        let response = tauri::async_runtime::block_on(async {
            client.get(format!("http://download.test:{port}/")).send().await
        }).unwrap();

        assert!(response.status().is_success());
        assert!(started.elapsed() < CONNECT_TIMEOUT, "took {:?}", started.elapsed());
    }

    #[test]
    fn only_a_writable_app_bundle_is_replaced_without_asking() {
        use std::os::unix::fs::PermissionsExt;

        let folder = std::env::temp_dir().join(format!("raynote-replace-{}", uuid::Uuid::new_v4()));
        let bundle = folder.join("rayNote.app");
        std::fs::create_dir_all(&bundle).unwrap();
        let allow = |path: &std::path::Path, mode| {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
        };

        assert!(is_replaceable(&bundle));
        // A development binary is not in an app bundle.
        assert!(!is_replaceable(&folder));
        allow(&bundle, 0o555);
        assert!(!is_replaceable(&bundle));
        allow(&bundle, 0o755);
        allow(&folder, 0o555);
        assert!(!is_replaceable(&bundle));
        allow(&folder, 0o755);
        std::fs::remove_dir_all(&folder).unwrap();
        assert!(!is_replaceable(&bundle));
    }

    /// Updates a real installed app the way RayNote does: same feed format, key,
    /// connection settings, signature check and installer, on this Mac's processor.
    /// `scripts/test-update.sh` prepares the app and feed, then checks the result.
    #[test]
    #[ignore = "run scripts/test-update.sh"]
    fn updates_an_installed_app() {
        let setting = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("set {name}"));
        let executable = std::path::PathBuf::from(setting("RAYNOTE_TEST_APP")).join("Contents/MacOS/raynote");
        let (from, to) = (setting("RAYNOTE_TEST_FROM"), setting("RAYNOTE_TEST_TO"));
        let feed = setting("RAYNOTE_TEST_FEED").parse().unwrap();
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();

        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().plugins.0.insert("updater".into(), config["plugins"]["updater"].clone());
        context.package_info_mut().version = from.parse().unwrap();
        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(context)
            .unwrap();
        let updater = app.updater_builder()
            .endpoints(vec![feed]).unwrap()
            .executable_path(executable)
            .timeout(CHECK_TIMEOUT)
            .configure_client(configure_connection)
            .build()
            .unwrap();

        tauri::async_runtime::block_on(async {
            let update = check_with_retry(|| updater.check(), is_connection_failure)
                .await.unwrap().expect("the older version should be offered this update");
            assert_eq!(update.version, to);
            let bytes = update.download(|_, _| {}, || {}).await.unwrap();
            update.install(bytes).unwrap();
        });
    }

    #[test]
    fn slow_feed_allows_one_transport_retry_only() {
        assert!(CHECK_TIMEOUT > Duration::from_secs(46));
        for (first, second, expected, attempts) in [
            (Ok(1), Ok(2), Ok(1), 1),
            (Err("timeout"), Ok(2), Ok(2), 2),
            (Err("timeout"), Err("timeout"), Err("timeout"), 2),
            (Err("invalid feed"), Ok(2), Err("invalid feed"), 1),
        ] {
            let mut count = 0;
            let result = tauri::async_runtime::block_on(check_with_retry(
                || {
                    count += 1;
                    std::future::ready(if count == 1 { first } else { second })
                },
                |e| *e == "timeout",
            ));
            assert_eq!((result, count), (expected, attempts));
        }
    }

    #[test]
    fn reports_bytes_without_inventing_a_download_percentage() {
        assert_eq!(download_percent(512, None), None);
        assert_eq!(download_percent(512, Some(0)), None);
        assert_eq!(download_percent(512, Some(1024)), Some(50));
        assert_eq!(download_percent(1025, Some(1024)), None);
        assert_eq!(download_percent(0, None), Some(0));
        assert_eq!(download_percent(1024, Some(1024)), Some(100));
        assert_eq!(download_percent(1023, Some(1024)), Some(99));
        assert_eq!(archive_size(&serde_json::json!({})), None);
        assert_eq!(archive_size(&serde_json::json!({"archive_size": 0})), None);
        let size = archive_size(&serde_json::json!({"archive_size": 15454025}));
        assert_eq!(download_percent(9900000, size), Some(64));
        let status = UpdateStatus::Downloading {
            version: "1.0.0".into(), total: None, percent: None, downloaded: 512,
        };
        let payload = serde_json::to_value(status).unwrap();
        assert_eq!(payload["downloaded"], 512);
        assert!(payload["percent"].is_null());
    }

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
