//! The web's formatters (shared/lib/format.ts, i18n fmtNumber/fmtRelative).

use std::time::{SystemTime, UNIX_EPOCH};

/// m:ss, or h:mm:ss from an hour up. Whole seconds, rounded down.
pub fn duration(sec: f64) -> String {
    let sec = if sec.is_finite() { sec.max(0.0).floor() as i64 } else { 0 };
    let (h, m, s) = (sec / 3600, (sec % 3600) / 60, sec % 60);
    if h > 0 { format!("{h}:{m:02}:{s:02}") } else { format!("{m}:{s:02}") }
}

pub fn opt_duration(sec: Option<f64>) -> String {
    sec.map(duration).unwrap_or_default()
}

/// "45 %" in Spanish (with a no-break space), "45%" in English.
pub fn percent(lang: &str, n: impl std::fmt::Display) -> String {
    if lang == "en" { format!("{n}%") } else { format!("{n}\u{a0}%") }
}

/// Thousands grouped the way Intl does it: es-ES leaves 4 digits alone.
pub fn number(lang: &str, n: i64) -> String {
    let digits = n.abs().to_string();
    let sep = if lang == "en" { ',' } else { '.' };
    let grouped = if lang != "en" && digits.len() <= 4 {
        digits
    } else {
        let mut out = String::new();
        for (i, c) in digits.chars().enumerate() {
            if i > 0 && (digits.len() - i) % 3 == 0 {
                out.push(sep);
            }
            out.push(c);
        }
        out
    };
    if n < 0 { format!("-{grouped}") } else { grouped }
}

/// A file's size: "1,4 GB" / "1.4 GB", one decimal under 100.
pub fn size(lang: &str, bytes: u64) -> String {
    if bytes < 1024 {
        return format!("{bytes} B");
    }
    let units = ["KB", "MB", "GB", "TB"];
    let mut v = bytes as f64 / 1024.0;
    let mut i = 0;
    while v >= 1024.0 && i < units.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    let n = if v >= 100.0 { format!("{v:.0}") } else { format!("{v:.1}") };
    let n = if lang == "en" { n } else { n.replace('.', ",") };
    format!("{n} {}", units[i])
}

pub const MONTHS_ES: [&str; 12] = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
pub const MONTHS_EN: [&str; 12] = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/// "14 de septiembre de 2026" / "September 14, 2026", like Intl with
/// day numeric, month long, year numeric. Empty if it isn't a date.
pub fn long_date(lang: &str, iso: &str) -> String {
    let mut d = iso.trim().get(..10).unwrap_or("").split('-').map(|p| p.parse::<usize>().ok());
    let (Some(Some(y)), Some(Some(m)), Some(Some(day))) = (d.next(), d.next(), d.next()) else { return String::new() };
    if !(1..=12).contains(&m) || !(1..=31).contains(&day) {
        return String::new();
    }
    if lang == "en" { format!("{} {day}, {y}", MONTHS_EN[m - 1]) } else { format!("{day} de {} de {y}", MONTHS_ES[m - 1]) }
}

/// Seconds since the epoch of an ISO 8601 timestamp (naive ones are UTC).
pub fn epoch(iso: &str) -> Option<i64> {
    let s = iso.trim();
    let (date, time) = s.split_once(['T', ' '])?;
    let mut d = date.split('-').map(|p| p.parse::<i64>());
    let (y, mo, da) = (d.next()?.ok()?, d.next()?.ok()?, d.next()?.ok()?);
    let (clock, offset) = match time.find(['+', 'Z']).or_else(|| time.rfind('-').filter(|i| *i > 5)) {
        Some(i) => (&time[..i], &time[i..]),
        None => (time, ""),
    };
    let mut c = clock.split(':');
    let h: i64 = c.next()?.parse().ok()?;
    let mi: i64 = c.next().unwrap_or("0").parse().ok()?;
    let se: f64 = c.next().unwrap_or("0").parse().ok()?;
    let off = if offset.len() >= 6 {
        let sign = if offset.starts_with('-') { -1 } else { 1 };
        let oh: i64 = offset[1..3].parse().ok()?;
        let om: i64 = offset[4..6].parse().ok()?;
        sign * (oh * 3600 + om * 60)
    } else {
        0
    };
    // days from civil (Howard Hinnant)
    let yy = if mo <= 2 { y - 1 } else { y };
    let era = yy.div_euclid(400);
    let yoe = yy - era * 400;
    let mp = (mo + 9) % 12;
    let doy = (153 * mp + 2) / 5 + da - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    Some(days * 86400 + h * 3600 + mi * 60 + se as i64 - off)
}

/// IANA zone name for the stats buckets; UTC when the OS won't say. Asked
/// once (on Windows it takes starting PowerShell).
pub fn timezone() -> String {
    static ZONE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    ZONE.get_or_init(zone).clone()
}

#[cfg(target_os = "windows")]
fn windows_zone_id() -> std::io::Result<std::process::Output> {
    use std::os::windows::process::CommandExt;
    // CREATE_NO_WINDOW: a GUI app's child would get a console of its own
    std::process::Command::new("powershell")
        .args(["-NoProfile", "-Command", "[System.TimeZoneInfo]::Local.Id"])
        .creation_flags(0x0800_0000)
        .output()
}

fn zone() -> String {
    if let Ok(tz) = std::env::var("TZ") {
        if !tz.is_empty() {
            return tz.trim_start_matches(':').to_string();
        }
    }
    #[cfg(unix)]
    if let Ok(target) = std::fs::read_link("/etc/localtime") {
        let s = target.to_string_lossy().to_string();
        if let Some(i) = s.find("zoneinfo/") {
            return s[i + 9..].to_string();
        }
    }
    #[cfg(target_os = "windows")]
    if let Ok(o) = windows_zone_id() {
        // Windows ids ("Romance Standard Time") aren't IANA; the server falls
        // back to UTC for names it doesn't know.
        let id = String::from_utf8_lossy(&o.stdout).trim().to_string();
        if let Some(iana) = windows_zone(&id) {
            return iana.to_string();
        }
    }
    "UTC".into()
}

#[cfg(target_os = "windows")]
fn windows_zone(id: &str) -> Option<&'static str> {
    Some(match id {
        "Romance Standard Time" => "Europe/Madrid",
        "W. Europe Standard Time" => "Europe/Berlin",
        "Central Europe Standard Time" => "Europe/Budapest",
        "GMT Standard Time" => "Europe/London",
        "Eastern Standard Time" => "America/New_York",
        "Central Standard Time" => "America/Chicago",
        "Mountain Standard Time" => "America/Denver",
        "Pacific Standard Time" => "America/Los_Angeles",
        "Canary Standard Time" => "Atlantic/Canary",
        "SA Pacific Standard Time" => "America/Bogota",
        "Central Standard Time (Mexico)" => "America/Mexico_City",
        "Argentina Standard Time" => "America/Argentina/Buenos_Aires",
        _ => return None,
    })
}

pub fn local_hour() -> u32 {
    use chrono::Timelike;
    chrono::Local::now().hour()
}

pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// "hace 3 días" / "3 days ago", like Intl.RelativeTimeFormat with numeric: auto.
pub fn relative(lang: &str, iso: &str) -> String {
    let Some(then) = epoch(iso) else { return String::new() };
    let diff = then - now();
    let abs = diff.abs();
    let (n, unit) = if abs < 60 {
        (diff, 0)
    } else if abs < 3600 {
        ((diff as f64 / 60.0).round() as i64, 1)
    } else if abs < 86400 {
        ((diff as f64 / 3600.0).round() as i64, 2)
    } else if abs < 86400 * 30 {
        ((diff as f64 / 86400.0).round() as i64, 3)
    } else if abs < 86400 * 365 {
        ((diff as f64 / (86400.0 * 30.0)).round() as i64, 4)
    } else {
        ((diff as f64 / (86400.0 * 365.0)).round() as i64, 5)
    };
    let en = lang == "en";
    match (unit, n) {
        (0, 0) => return if en { "now".into() } else { "ahora".into() },
        (3, -1) => return if en { "yesterday".into() } else { "ayer".into() },
        (3, 1) => return if en { "tomorrow".into() } else { "mañana".into() },
        (3, -2) if !en => return "anteayer".into(),
        (3, 2) if !en => return "pasado mañana".into(),
        (4, -1) => return if en { "last month".into() } else { "el mes pasado".into() },
        (5, -1) => return if en { "last year".into() } else { "el año pasado".into() },
        _ => {}
    }
    let k = n.abs();
    let one = k == 1;
    let word = if en {
        ["second", "minute", "hour", "day", "month", "year"][unit].to_string() + if one { "" } else { "s" }
    } else {
        let (s, p) = [("segundo", "segundos"), ("minuto", "minutos"), ("hora", "horas"), ("día", "días"), ("mes", "meses"), ("año", "años")][unit];
        (if one { s } else { p }).to_string()
    };
    match (en, n < 0) {
        (true, true) => format!("{k} {word} ago"),
        (true, false) => format!("in {k} {word}"),
        (false, true) => format!("hace {k} {word}"),
        (false, false) => format!("dentro de {k} {word}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn durations() {
        assert_eq!(duration(0.0), "0:00");
        assert_eq!(duration(65.0), "1:05");
        assert_eq!(duration(65.9), "1:05");
        assert_eq!(duration(59.999), "0:59");
        assert_eq!(duration(3599.9), "59:59");
        assert_eq!(duration(3600.0), "1:00:00");
        assert_eq!(duration(3725.0), "1:02:05");
        assert_eq!(duration(36125.4), "10:02:05");
        assert_eq!(duration(-3.0), "0:00");
        assert_eq!(duration(f64::NAN), "0:00");
        assert_eq!(opt_duration(None), "");
        assert_eq!(opt_duration(Some(125.7)), "2:05");
    }

    #[test]
    fn percents() {
        assert_eq!(percent("es", 45), "45\u{a0}%");
        assert_eq!(percent("en", 45), "45%");
        assert_eq!(percent("es", "1234"), "1234\u{a0}%");
    }

    #[test]
    fn formats() {
        assert_eq!(duration(65.0), "1:05");
        assert_eq!(duration(3725.0), "1:02:05");
        assert_eq!(number("es", 1234), "1234");
        assert_eq!(number("es", 12345), "12.345");
        assert_eq!(number("en", 1234), "1,234");
        assert_eq!(epoch("1970-01-02T00:00:00Z"), Some(86400));
        assert_eq!(epoch("1970-01-01T01:00:00+01:00"), Some(0));
        assert_eq!(epoch("2026-12-09 10:00:00"), epoch("2026-12-09T10:00:00Z"));
    }

    #[test]
    fn sizes() {
        assert_eq!(size("es", 900), "900 B");
        assert_eq!(size("es", 1536), "1,5 KB");
        assert_eq!(size("en", 1536), "1.5 KB");
        assert_eq!(size("en", 250 * 1024 * 1024), "250 MB");
        assert_eq!(size("es", 1_503_238_554), "1,4 GB");
    }
}
