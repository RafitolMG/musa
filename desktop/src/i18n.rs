//! The web's dictionaries (i18n/*.json, written by scripts/i18n.mjs from
//! frontend/src/shared/i18n): same keys, same plural objects, same `{name}`
//! placeholders.

use serde_json::{Map, Value};
use std::sync::OnceLock;

fn dict(lang: &str) -> &'static Map<String, Value> {
    static ES: OnceLock<Map<String, Value>> = OnceLock::new();
    static EN: OnceLock<Map<String, Value>> = OnceLock::new();
    let (cell, src) = match lang {
        "en" => (&EN, include_str!("../i18n/en.json")),
        _ => (&ES, include_str!("../i18n/es.json")),
    };
    cell.get_or_init(|| serde_json::from_str(src).expect("i18n json"))
}

/// The OS language when it's one we have, Spanish otherwise.
pub fn detect() -> &'static str {
    let vars = ["LC_ALL", "LC_MESSAGES", "LANG", "LANGUAGE"];
    let env = vars.iter().filter_map(|v| std::env::var(v).ok()).find(|v| !v.is_empty());
    let locale = env.or_else(system_locale).unwrap_or_default().to_lowercase();
    if locale.starts_with("en") { "en" } else { "es" }
}

#[cfg(target_os = "windows")]
fn system_locale() -> Option<String> {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetUserDefaultLocaleName(name: *mut u16, len: i32) -> i32;
    }
    // LOCALE_NAME_MAX_LENGTH
    let mut buf = [0u16; 85];
    // SAFETY: the buffer is as long as it's said to be.
    let n = unsafe { GetUserDefaultLocaleName(buf.as_mut_ptr(), buf.len() as i32) };
    // the count includes the closing NUL; 0 is a failure
    (n > 1).then(|| String::from_utf16_lossy(&buf[..n as usize - 1]))
}

#[cfg(target_os = "macos")]
fn system_locale() -> Option<String> {
    std::process::Command::new("defaults")
        .args(["read", "-g", "AppleLocale"])
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn system_locale() -> Option<String> {
    None
}

/// Strings only the desktop app needs (i18n/desktop.json).
fn extra(lang: &str) -> &'static Map<String, Value> {
    static EXTRA: OnceLock<Map<String, Value>> = OnceLock::new();
    let all = EXTRA.get_or_init(|| serde_json::from_str(include_str!("../i18n/desktop.json")).expect("desktop i18n"));
    all.get(lang).and_then(Value::as_object).or_else(|| all.get("es").and_then(Value::as_object)).expect("desktop i18n es")
}

fn message(lang: &str, key: &str, n: Option<i64>) -> String {
    let v = dict(lang).get(key).or_else(|| extra(lang).get(key)).or_else(|| dict("es").get(key));
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Object(o)) => {
            let form = if n == Some(1) { "one" } else { "other" };
            o.get(form).and_then(Value::as_str).unwrap_or(key).to_string()
        }
        _ => key.to_string(),
    }
}

/// `t(lang, "common.tracks", &[("n", "3")])`
pub fn t(lang: &str, key: &str, params: &[(&str, &str)]) -> String {
    let n = params.iter().find(|(k, _)| *k == "n").and_then(|(_, v)| v.parse().ok());
    let mut s = message(lang, key, n);
    for (k, v) in params {
        s = s.replace(&format!("{{{k}}}"), v);
    }
    s
}

/// The words of a string that points at a control with ♥ or ⋯ (GlyphText
/// draws those as the like and menu icons); none when it has neither.
pub fn glyph_words(s: &str) -> Vec<String> {
    if !s.contains(['♥', '⋯']) {
        return Vec::new();
    }
    s.split(' ').filter(|w| !w.is_empty()).map(str::to_string).collect()
}

#[cfg(test)]
mod tests {
    use super::{glyph_words, t};

    #[test]
    fn glyphs_are_words_of_their_own() {
        assert_eq!(glyph_words(&t("en", "playlist.emptyHint", &[])), ["Add", "songs", "from", "the", "⋯", "menu", "on", "any", "song."]);
        assert!(glyph_words(&t("es", "playlist.emptyHint", &[])).iter().any(|w| w == "⋯"));
        assert_eq!(glyph_words("Las canciones que guardas con ♥").last().map(String::as_str), Some("♥"));
        assert!(glyph_words(&t("es", "home.emptyHint", &[])).is_empty());
    }

    #[test]
    fn plurals_and_params() {
        assert_eq!(t("es", "common.tracks", &[("n", "1")]), "1 canción");
        assert_eq!(t("en", "common.tracks", &[("n", "3")]), "3 songs");
        assert_eq!(t("en", "nav.home", &[]), "Home");
        assert_eq!(t("en", "no.such.key", &[]), "no.such.key");
    }

    #[test]
    fn no_desktop_string_is_hidden_by_a_web_one() {
        // the web's dictionary is read first: a desktop key it also has with
        // other words would never show
        for lang in ["es", "en"] {
            for (k, v) in super::extra(lang) {
                if let Some(web) = super::dict(lang).get(k) {
                    assert_eq!(web, v, "{lang} {k}: move it to desktop.*");
                }
            }
        }
        assert_eq!(t("es", "desktop.player.offlineStopped", &[]), "Sin conexión: la cola termina aquí");
    }

    #[test]
    fn the_queue_that_couldnt_go_on_has_its_words() {
        assert_eq!(t("es", "player.radioFailed", &[]), "No se ha podido continuar la cola");
        assert_eq!(t("en", "player.radioFailed", &[]), "Couldn't continue the queue");
    }
}
