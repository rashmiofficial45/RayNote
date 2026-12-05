use serde::Deserialize;

#[derive(Deserialize)]
pub struct ClipboardShortcut {
    key: String,
    meta: bool,
    ctrl: bool,
    alt: bool,
    shift: bool,
}

#[derive(Deserialize)]
pub struct ClipboardMenuShortcuts {
    cut: Option<ClipboardShortcut>,
    copy: Option<ClipboardShortcut>,
    paste: Option<ClipboardShortcut>,
}

#[cfg(target_os = "macos")]
pub(crate) fn install_dictation_item() {
    use objc2::{sel, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSMenuItem};
    use tauri_nspanel::objc2_foundation::NSString;

    let Some(main_thread) = MainThreadMarker::new() else {
        return;
    };
    // Tauri's default Edit submenu already contains the system editing commands.
    let Some(edit_menu) = NSApplication::sharedApplication(main_thread)
        .mainMenu()
        .and_then(|menu| menu.itemWithTitle(&NSString::from_str("Edit")))
        .and_then(|item| item.submenu())
    else {
        return;
    };
    let action = sel!(startDictation:);
    if edit_menu
        .itemArray()
        .iter()
        .any(|item| item.action() == Some(action))
    {
        return;
    }

    // AppKit sends its Dictation action through the standard responder chain.
    let dictation_item = unsafe {
        NSMenuItem::initWithTitle_action_keyEquivalent(
            main_thread.alloc(),
            &NSString::from_str("Start Dictation…"),
            Some(action),
            &NSString::from_str(""),
        )
    };
    edit_menu.addItem(&NSMenuItem::separatorItem(main_thread));
    edit_menu.addItem(&dictation_item);
}

#[tauri::command]
pub fn set_clipboard_menu_shortcuts(
    app: tauri::AppHandle,
    shortcuts: ClipboardMenuShortcuts,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    app.run_on_main_thread(move || {
        use objc2::{sel, MainThreadMarker};
        use objc2_app_kit::NSApplication;

        let Some(main_thread) = MainThreadMarker::new() else {
            return;
        };
        let Some(menu) = NSApplication::sharedApplication(main_thread).mainMenu() else {
            return;
        };
        apply_clipboard_shortcuts(
            &menu,
            &[
                (sel!(cut:), shortcuts.cut.as_ref()),
                (sel!(copy:), shortcuts.copy.as_ref()),
                (sel!(paste:), shortcuts.paste.as_ref()),
            ],
        );
    })
    .map_err(|error| error.to_string())?;
    #[cfg(not(target_os = "macos"))]
    let _ = (app, shortcuts);
    Ok(())
}

#[cfg(target_os = "macos")]
fn apply_clipboard_shortcuts(
    menu: &objc2_app_kit::NSMenu,
    bindings: &[(objc2::runtime::Sel, Option<&ClipboardShortcut>)],
) {
    use objc2_app_kit::NSEventModifierFlags as Modifiers;
    use tauri_nspanel::objc2_foundation::NSString;

    for item in menu.itemArray().iter() {
        if let Some(submenu) = item.submenu() {
            apply_clipboard_shortcuts(&submenu, bindings);
        }
        let Some((_, shortcut)) = bindings
            .iter()
            .find(|(selector, _)| item.action() == Some(*selector))
        else {
            continue;
        };
        let mut modifiers = Modifiers::empty();
        let mut key = "";
        if let Some(shortcut) = shortcut {
            modifiers.set(Modifiers::Command, shortcut.meta);
            modifiers.set(Modifiers::Control, shortcut.ctrl);
            modifiers.set(Modifiers::Option, shortcut.alt);
            modifiers.set(Modifiers::Shift, shortcut.shift);
            if !modifiers.is_empty() && shortcut.key.chars().count() == 1 {
                key = &shortcut.key;
            }
        }
        item.setKeyEquivalent(&NSString::from_str(key));
        item.setKeyEquivalentModifierMask(modifiers);
    }
}
