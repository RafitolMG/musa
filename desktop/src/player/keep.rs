//! A preview heard for as long as a play takes to count is kept, as on the
//! web (previewKeep.ts): the server downloads the song into the catalog (in
//! nobody's library) and counts the play once it's there. This asks for it,
//! follows the download on its job's progress socket, and when the song has
//! landed the queue has it from the catalog, the one playing included,
//! which goes on as it is, and every list shows it as any other song here.
//! A refusal or a failure just leaves the song a preview.

use crate::app::App;
use crate::downloads::SOCKET_LOST;
use crate::model::{PreviewKeep, Track};
use crate::*;
use serde_json::Value;
use std::rc::Rc;
use std::time::Duration;

const RETRIES: u32 = 5;
const RETRY_MS: u64 = 3000;

fn keep_path(video_id: &str) -> String {
    format!("/api/preview/{}/keep", api::enc(video_id))
}

impl App {
    /// Ask for this play of the preview to be kept. Its listen is sent only
    /// if the server takes it (the song is in the catalog or on its way).
    pub fn keep_preview(self: &Rc<Self>, video_id: &str) {
        let (tx, rx) = tokio::sync::watch::channel(None);
        self.player.borrow_mut().kept = Some((video_id.to_string(), rx));
        let api = self.api();
        let path = keep_path(video_id);
        let id = video_id.to_string();
        self.fetch(
            async move {
                let v = api.call(reqwest::Method::POST, &path, None).await?;
                Ok(serde_json::from_value::<PreviewKeep>(v).unwrap_or_default())
            },
            move |app, r| {
                let k = r.unwrap_or_default();
                let _ = tx.send(Some(matches!(k.status.as_str(), "ready" | "pending")));
                match k.status.as_str() {
                    "ready" => {
                        if let Some(track) = k.track {
                            app.preview_landed(&id, track);
                        }
                    }
                    "pending" => app.follow_keep(id, k.job_id, 0),
                    _ => {}
                }
            },
        );
    }

    /// Wait for the download on its progress socket, then fetch the song.
    fn follow_keep(self: &Rc<Self>, video_id: String, job: String, attempt: u32) {
        if job.is_empty() {
            return;
        }
        {
            let mut p = self.player.borrow_mut();
            if p.keeps.get(&video_id) == Some(&job) {
                return;
            }
            p.keeps.insert(video_id.clone(), job.clone());
        }
        let (task, mut rx) = self.job_socket(&job);
        let weak = Rc::downgrade(self);
        let _ = slint::spawn_local(async move {
            // how it ended, if the socket said
            let mut end = None;
            while let Some(ev) = rx.recv().await {
                let kind = ev.get("type").and_then(Value::as_str).unwrap_or_default();
                if kind == SOCKET_LOST {
                    break;
                }
                let status = if kind == "snapshot" { ev.get("job").and_then(|j| j.get("status")).and_then(Value::as_str).unwrap_or_default() } else { kind };
                if matches!(status, "done" | "error" | "cancelled" | "interrupted") {
                    end = Some(status == "done");
                    break;
                }
            }
            task.abort();
            let Some(app) = weak.upgrade() else { return };
            {
                let mut p = app.player.borrow_mut();
                if p.keeps.get(&video_id) == Some(&job) {
                    p.keeps.remove(&video_id);
                }
            }
            match end {
                Some(false) => {}
                Some(true) => app.ask_keep(video_id, None),
                // closed without saying how it ended (the connection
                // dropped, or it was over before the socket opened): ask
                None => app.ask_keep(video_id, Some(attempt)),
            }
        });
    }

    /// How keeping it went: landed, or still on its way (followed again,
    /// `attempt` times at most, when given).
    fn ask_keep(self: &Rc<Self>, video_id: String, attempt: Option<u32>) {
        let api = self.api();
        let path = keep_path(&video_id);
        self.fetch(async move { api.get::<PreviewKeep>(&path).await }, move |app, r| {
            let Ok(k) = r else { return };
            match (k.status.as_str(), attempt) {
                ("ready", _) => {
                    if let Some(track) = k.track {
                        app.preview_landed(&video_id, track);
                    }
                }
                ("pending", Some(n)) if n < RETRIES => {
                    let weak = Rc::downgrade(app);
                    slint::Timer::single_shot(Duration::from_millis(RETRY_MS), move || {
                        if let Some(app) = weak.upgrade() {
                            app.follow_keep(video_id, k.job_id, n + 1);
                        }
                    });
                }
                _ => {}
            }
        });
    }

    /// A song downloaded on its own is in the catalog too: every list has
    /// it from there, like a kept preview.
    pub fn download_landed(self: &Rc<Self>, video_id: &str) {
        self.ask_keep(video_id.to_string(), None);
    }

    /// A preview got into the catalog: the lists and the queue have it from
    /// there from now on. The one playing goes on as it sounds, its play now
    /// the catalog song's (a reload or a repeat opens the catalog's file).
    pub fn preview_landed(self: &Rc<Self>, video_id: &str, track: Track) {
        if !track.playable() || track.video_id != video_id {
            return;
        }
        self.landed.borrow_mut().insert(video_id.to_string(), track.clone());
        self.land_lists(&track);
        self.coll_landed(&track);
        let changed = {
            let mut p = self.player.borrow_mut();
            let mut changed = false;
            for t in p.queue.tracks.iter_mut().filter(|t| t.video_id == video_id && !t.playable()) {
                *t = track.clone();
                changed = true;
            }
            if let Some(prev) = p.prev.as_mut().filter(|prev| prev.0.video_id == video_id && !prev.0.playable()) {
                prev.0 = track.clone();
            }
            changed
        };
        if changed {
            self.player_changed();
        }
        self.artist_landed(video_id, &track);
        self.album_landed(&track);
        self.search_landed(video_id);
        // it shows among what was played lately
        if self.current().page == "home" {
            self.refresh_page();
        }
    }
}
