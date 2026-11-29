use std::path::Path;
use tauri::{utils::config::WindowConfig, webview::NewWindowResponse, Url};
use tauri_plugin_prevent_default::{Flags, KeyboardShortcut, ModifierKey};

fn flags(mac: bool, debug: bool) -> Flags {
    if mac {
        return Flags::empty();
    }
    let mut flags = Flags::FIND
        | Flags::CARET_BROWSING
        | Flags::DOWNLOADS
        | Flags::SOURCE
        | Flags::OPEN
        | Flags::PRINT;
    if !debug {
        flags |= Flags::RELOAD | Flags::DEV_TOOLS;
    }
    flags
}

pub fn prevent_defaults() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    use ModifierKey::{AltKey, CtrlKey, MetaKey, ShiftKey};
    let debug = cfg!(debug_assertions);
    let mut plugin = tauri_plugin_prevent_default::Builder::new()
        .with_flags(flags(cfg!(target_os = "macos"), debug))
        .shortcut(KeyboardShortcut::with_shift("F3"));
    if !cfg!(target_os = "macos") {
        for key in ["-", "=", "0"] {
            plugin = plugin.shortcut(KeyboardShortcut::with_ctrl(key));
        }
        plugin = plugin.shortcut(KeyboardShortcut::with_ctrl_shift("+"));
    }
    if cfg!(target_os = "macos") {
        for key in ["f", "g", "p", "o", "-", "=", "0"] {
            plugin = plugin.shortcut(KeyboardShortcut::with_meta(key));
        }
        for key in ["g", "p", "+"] {
            plugin = plugin.shortcut(KeyboardShortcut::with_modifiers(key, &[MetaKey, ShiftKey]));
        }
        plugin = plugin.shortcut(KeyboardShortcut::with_modifiers("u", &[MetaKey, AltKey]));
        if !debug {
            plugin = plugin
                .shortcut(KeyboardShortcut::with_meta("r"))
                .shortcut(KeyboardShortcut::with_modifiers("r", &[MetaKey, ShiftKey]))
                .shortcut(KeyboardShortcut::new("F5"));
            for key in ["i", "j", "c"] {
                plugin = plugin.shortcut(KeyboardShortcut::with_modifiers(key, &[MetaKey, AltKey]));
            }
        }
    } else if !debug {
        for key in ["j", "c"] {
            plugin = plugin.shortcut(KeyboardShortcut::with_modifiers(key, &[CtrlKey, ShiftKey]));
        }
    }
    if !debug {
        plugin = plugin.shortcut(KeyboardShortcut::new("F12"));
    }
    #[cfg(target_os = "windows")]
    {
        plugin = plugin.platform(
            tauri_plugin_prevent_default::PlatformOptions::new()
                .browser_accelerator_keys(debug)
                .pinch_zoom(false)
                .swipe_navigation(false),
        );
    }
    plugin.build()
}

fn main_config(windows: &[WindowConfig]) -> Result<&WindowConfig, String> {
    windows
        .iter()
        .find(|w| w.label == "main")
        .ok_or("主窗口配置缺失".into())
}

fn entry_url(config: &tauri::Config, window: &WindowConfig, dev: bool) -> Result<Url, String> {
    let tauri::WebviewUrl::App(path) = &window.url else {
        return Err("主窗口必须加载应用资源".into());
    };
    let base = if dev {
        config.build.dev_url.clone()
    } else {
        None
    };
    let base = base.unwrap_or_else(|| {
        let origin = if cfg!(target_os = "windows") {
            if window.use_https_scheme {
                "https://tauri.localhost/"
            } else {
                "http://tauri.localhost/"
            }
        } else {
            "tauri://localhost/"
        };
        Url::parse(origin).expect("固定应用源有效")
    });
    if path == Path::new("index.html") {
        Ok(base)
    } else {
        base.join(path.to_str().ok_or("应用入口路径无效")?)
            .map_err(|e| e.to_string())
    }
}

fn allows(entry: &Url, target: &Url) -> bool {
    entry.scheme() == target.scheme()
        && entry.host_str() == target.host_str()
        && entry.port_or_known_default() == target.port_or_known_default()
        && target.username().is_empty()
        && target.password().is_none()
        && entry.query() == target.query()
        && (entry.path() == target.path()
            || matches!(entry.path(), "" | "/")
                && matches!(target.path(), "" | "/" | "/index.html"))
}

pub fn create_main(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let config = main_config(&app.config().app.windows)?;
    let entry = entry_url(app.config(), config, tauri::is_dev())?;
    tauri::WebviewWindowBuilder::from_config(app, config)?
        .zoom_hotkeys_enabled(false)
        .devtools(cfg!(debug_assertions))
        .on_navigation(move |target| allows(&entry, target))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .build()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_flags_preserve_editing_and_mac_control_keys() {
        for mac in [false, true] {
            for debug in [false, true] {
                let flags = flags(mac, debug);
                assert!(!flags.intersects(Flags::CONTEXT_MENU | Flags::FOCUS_MOVE));
                assert_eq!(flags.contains(Flags::RELOAD), !mac && !debug);
                if mac {
                    assert!(flags.is_empty());
                }
            }
        }
    }

    #[test]
    fn navigation_is_limited_to_the_exact_entry() {
        for origin in [
            "http://localhost:1421/",
            "http://tauri.localhost/",
            "tauri://localhost/",
        ] {
            let entry = Url::parse(origin).unwrap();
            for path in ["", "index.html", "#local"] {
                assert!(allows(&entry, &entry.join(path).unwrap()));
            }
            for url in [
                "https://example.com/",
                "http://localhost:1422/",
                "http://localhost.evil/",
                "http://user@localhost:1421/",
                "file:///index.html",
                "data:text/html,test",
                "javascript:void(0)",
            ] {
                assert!(!allows(&entry, &Url::parse(url).unwrap()), "{url}");
            }
            assert!(!allows(&entry, &entry.join("other.html").unwrap()));
            assert!(!allows(&entry, &entry.join("?redirect=other").unwrap()));
        }
    }

    #[test]
    fn main_is_found_by_label_and_dev_is_not_a_debug_build_guess() {
        let config: tauri::Config =
            serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        let main = main_config(&config.app.windows).unwrap();
        assert_eq!(
            entry_url(&config, main, true).unwrap(),
            config.build.dev_url.clone().unwrap()
        );
        assert_ne!(
            entry_url(&config, main, false).unwrap(),
            config.build.dev_url.unwrap()
        );
        assert!(main_config(&[]).is_err());
    }
}
