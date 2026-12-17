//! Whether the system asks for less motion, as the web's
//! prefers-reduced-motion. Read once at start; when it can't be told, the
//! answer is no.

#[cfg(all(unix, not(target_os = "macos")))]
pub fn reduced() -> bool {
    // GNOME's switch, which GTK and most desktops follow; then GTK's own,
    // for desktops that only write settings.ini
    let gsettings = std::process::Command::new("gsettings")
        .args(["get", "org.gnome.desktop.interface", "enable-animations"])
        .stderr(std::process::Stdio::null())
        .output()
        .ok()
        .filter(|o| o.status.success())
        .is_some_and(|o| String::from_utf8_lossy(&o.stdout).trim() == "false");
    gsettings
        || ["gtk-3.0", "gtk-4.0"].iter().any(|v| {
            dirs::config_dir().and_then(|d| std::fs::read_to_string(d.join(v).join("settings.ini")).ok()).is_some_and(|ini| gtk_off(&ini))
        })
}

/// `gtk-enable-animations` turned off in a GTK settings.ini.
#[cfg(any(test, all(unix, not(target_os = "macos"))))]
fn gtk_off(ini: &str) -> bool {
    ini.lines().filter_map(|l| l.split_once('=')).any(|(k, v)| k.trim() == "gtk-enable-animations" && matches!(v.trim(), "0" | "false" | "FALSE"))
}

#[cfg(target_os = "windows")]
pub fn reduced() -> bool {
    #[link(name = "user32")]
    extern "system" {
        fn SystemParametersInfoW(action: u32, param: u32, out: *mut std::ffi::c_void, ini: u32) -> i32;
    }
    // SPI_GETCLIENTAREAANIMATION: Settings' "Animation effects"
    const SPI_GETCLIENTAREAANIMATION: u32 = 0x1042;
    let mut on: i32 = 1;
    // SAFETY: the call writes one BOOL where it's told.
    let ok = unsafe { SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, (&mut on as *mut i32).cast(), 0) };
    ok != 0 && on == 0
}

#[cfg(target_os = "macos")]
pub fn reduced() -> bool {
    // Accessibility › Display › Reduce motion
    std::process::Command::new("defaults")
        .args(["read", "com.apple.universalaccess", "reduceMotion"])
        .stderr(std::process::Stdio::null())
        .output()
        .ok()
        .is_some_and(|o| String::from_utf8_lossy(&o.stdout).trim() == "1")
}

#[cfg(test)]
mod tests {
    use super::gtk_off;

    #[test]
    fn reads_gtk_settings() {
        assert!(gtk_off("[Settings]\ngtk-theme-name = Adwaita\ngtk-enable-animations = 0\n"));
        assert!(gtk_off("[Settings]\ngtk-enable-animations=false"));
        assert!(!gtk_off("[Settings]\ngtk-enable-animations = 1\n"));
        assert!(!gtk_off("[Settings]\ngtk-tooltip-timeout = 150\n"));
    }
}
