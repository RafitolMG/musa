fn main() {
    slint_build::compile("ui/app.slint").expect("slint compile");

    // What Explorer, the taskbar and Task Manager show for ytdl.exe
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let mut res = winresource::WindowsResource::new();
        res.set_icon("assets/icons/icon.ico");
        res.set("ProductName", "MUSA");
        res.set("FileDescription", "MUSA");
        res.compile().expect("windows resources");
    }
}
