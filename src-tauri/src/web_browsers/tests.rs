use super::declares_browser_role;
use tauri_nspanel::objc2_foundation::{NSBundle, NSString};

fn is_browser_bundle(category: &str, html_rank: &str) -> bool {
    let id = uuid::Uuid::new_v4();
    let path = std::env::temp_dir().join(format!("raynote-browser-test-{id}.app"));
    let contents = path.join("Contents");
    std::fs::create_dir_all(&contents).unwrap();
    std::fs::write(
        contents.join("Info.plist"),
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.raynote.test.{id}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSApplicationCategoryType</key><string>{category}</string>
  <key>CFBundleURLTypes</key><array><dict>
    <key>CFBundleTypeRole</key><string>Viewer</string>
    <key>CFBundleURLSchemes</key><array><string>http</string><string>https</string></array>
  </dict></array>
  <key>CFBundleDocumentTypes</key><array><dict>
    <key>CFBundleTypeRole</key><string>Viewer</string>
    <key>LSItemContentTypes</key><array><string>public.html</string><string>public.xhtml</string></array>
    <key>LSHandlerRank</key><string>{html_rank}</string>
  </dict></array>
</dict></plist>"#,
        ),
    )
    .unwrap();
    let bundle = NSBundle::bundleWithPath(&NSString::from_str(path.to_str().unwrap())).unwrap();
    let is_browser = declares_browser_role(&bundle);
    std::fs::remove_dir_all(path).unwrap();
    is_browser
}

#[test]
fn excludes_developer_tool_with_only_alternate_html_handling() {
    assert!(!is_browser_bundle(
        "public.app-category.developer-tools",
        "Alternate"
    ));
}

#[test]
fn allows_browsers_with_alternate_html_handling_or_developer_category() {
    assert!(is_browser_bundle(
        "public.app-category.productivity",
        "Alternate"
    ));
    assert!(is_browser_bundle(
        "public.app-category.developer-tools",
        "Default"
    ));
}
