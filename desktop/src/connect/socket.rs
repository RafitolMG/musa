//! The /ws/connect socket, on the network runtime. It says hello, keeps the
//! clock and the presence with pings, and opens again with backoff when it
//! drops, until the server's close code says not to or the app hangs up.

use super::proto::{self, Clock};
use crate::api::{self, Api};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::{self, Message};

const PING_EVERY: Duration = Duration::from_secs(20);
/// Between the three pings that follow a welcome, for a first estimate.
const PING_BURST: Duration = Duration::from_millis(300);
/// Not one of the protocol's: the server has no /ws/connect (one from
/// before it), so there's no point in asking again.
const NOT_THERE: u16 = 4404;

pub enum Event {
    Msg(Value),
    /// The server's clock minus this one's, in ms.
    Offset(f64),
    /// Closed; `stopped` when it won't open again by itself.
    Down { code: Option<u16>, stopped: bool },
}

enum Out {
    Text(String),
    Close,
}

enum End {
    Closed(Option<u16>),
    /// The app hung up.
    Hangup,
}

pub struct Link {
    out: UnboundedSender<Out>,
    task: tokio::task::JoinHandle<()>,
    closing: bool,
}

impl Link {
    pub fn send(&self, v: &Value) {
        let _ = self.out.send(Out::Text(v.to_string()));
    }

    /// What was sent before goes out first; then it closes.
    pub fn close(mut self) {
        self.closing = self.out.send(Out::Close).is_ok();
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        if !self.closing {
            self.task.abort();
        }
    }
}

pub fn open(api: Api, hello: Value) -> (Link, UnboundedReceiver<Event>) {
    let (out, out_rx) = unbounded_channel();
    let (events, events_rx) = unbounded_channel();
    let task = crate::rt().spawn(run(api, hello.to_string(), out_rx, events));
    (Link { out, task, closing: false }, events_rx)
}

async fn run(api: Api, hello: String, mut out: UnboundedReceiver<Out>, events: UnboundedSender<Event>) {
    let mut clock = Clock::default();
    let mut attempt = 0u32;
    loop {
        let code = match connection(&api, &hello, &mut out, &events, &mut clock, &mut attempt).await {
            End::Hangup => return,
            End::Closed(code) => code,
        };
        let stopped = code.is_some_and(|c| proto::stops(c) || c == NOT_THERE);
        if events.send(Event::Down { code, stopped }).is_err() || stopped {
            return;
        }
        let until = Instant::now() + proto::backoff(attempt, rand::random::<f64>());
        attempt = attempt.saturating_add(1);
        // what's asked meanwhile was for the socket that went
        loop {
            tokio::select! {
                _ = tokio::time::sleep_until(until) => break,
                o = out.recv() => match o {
                    Some(Out::Text(_)) => {}
                    Some(Out::Close) | None => return,
                },
            }
        }
    }
}

fn request(api: &Api) -> Option<tungstenite::handshake::client::Request> {
    use tungstenite::client::IntoClientRequest;
    let mut url = api.base.clone();
    url.set_scheme(if api.base.scheme() == "https" { "wss" } else { "ws" }).ok()?;
    url.set_path("/ws/connect");
    let mut req = url.as_str().into_client_request().ok()?;
    // as /ws/progress: the session cookie, and no Origin
    if let Some(c) = api.session().and_then(|s| format!("{}={s}", api::SESSION_COOKIE).parse().ok()) {
        req.headers_mut().insert("Cookie", c);
    }
    Some(req)
}

async fn connection(api: &Api, hello: &str, out: &mut UnboundedReceiver<Out>, events: &UnboundedSender<Event>, clock: &mut Clock, attempt: &mut u32) -> End {
    let Some(req) = request(api) else { return End::Closed(None) };
    let connector = crate::downloads::tls().map(tokio_tungstenite::Connector::Rustls);
    let opened = tokio::time::timeout(Duration::from_secs(15), tokio_tungstenite::connect_async_tls_with_config(req, None, false, connector)).await;
    let ws = match opened {
        Ok(Ok((ws, _))) => ws,
        // turned away before the upgrade: as the close codes say it
        Ok(Err(tungstenite::Error::Http(res))) => {
            return End::Closed(match res.status().as_u16() {
                401 => Some(4401),
                403 => Some(4403),
                404 => Some(NOT_THERE),
                _ => None,
            })
        }
        _ => return End::Closed(None),
    };
    let (mut tx, mut rx) = ws.split();
    if tx.send(Message::Text(hello.into())).await.is_err() {
        return End::Closed(None);
    }
    let mut next_ping = Instant::now() + PING_EVERY;
    let mut burst = 0u8;
    loop {
        tokio::select! {
            msg = rx.next() => match msg {
                Some(Ok(Message::Text(text))) => {
                    let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
                    match v.get("type").and_then(Value::as_str) {
                        // answered here, where the time it came back is truest
                        Some("pong") => {
                            if let (Some(t), Some(now)) = (v.get("t").and_then(Value::as_f64), v.get("now").and_then(Value::as_f64)) {
                                clock.pong(t, now, proto::client_ms());
                                if let Some(o) = clock.offset() {
                                    let _ = events.send(Event::Offset(o));
                                }
                            }
                            continue;
                        }
                        Some("welcome") => {
                            *attempt = 0;
                            burst = 2;
                            next_ping = Instant::now();
                        }
                        _ => {}
                    }
                    if events.send(Event::Msg(v)).is_err() {
                        return End::Hangup;
                    }
                }
                Some(Ok(Message::Close(frame))) => return End::Closed(frame.map(|f| u16::from(f.code))),
                Some(Ok(_)) => {}
                Some(Err(_)) | None => return End::Closed(None),
            },
            o = out.recv() => match o {
                Some(Out::Text(s)) => {
                    if tx.send(Message::Text(s.into())).await.is_err() {
                        return End::Closed(None);
                    }
                }
                Some(Out::Close) | None => {
                    let _ = tokio::time::timeout(Duration::from_secs(2), tx.send(Message::Close(None))).await;
                    return End::Hangup;
                }
            },
            _ = tokio::time::sleep_until(next_ping) => {
                let ping = json!({ "type": "ping", "t": proto::client_ms().round() as i64 });
                if tx.send(Message::Text(ping.to_string().into())).await.is_err() {
                    return End::Closed(None);
                }
                next_ping = Instant::now() + if burst > 0 { PING_BURST } else { PING_EVERY };
                burst = burst.saturating_sub(1);
            }
        }
    }
}
