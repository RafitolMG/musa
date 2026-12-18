//! The sound device and what plays on it. Nothing here makes the UI thread
//! wait for the audio thread: rodio's `clear` and `try_seek` block until it
//! answers, and it may be stuck on the network or gone with the device.

use rodio::Source;
use std::cell::Cell;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Longer than this without the device asking for samples, and with nothing
/// waiting on the network, the device is gone.
const STILL: Duration = Duration::from_secs(2);
/// Samples between looks at the seek slot (about 10 ms of stereo audio).
const CHECK: u32 = 1024;

pub struct Device {
    sink: rodio::MixerDeviceSink,
    /// Which opening this is: a late error from an older one changes nothing.
    pub id: u64,
    beat: Arc<AtomicU64>,
    /// The count last seen, since when, and when it was last looked at.
    seen: Cell<(u64, Instant, Instant)>,
}

impl Device {
    /// The default device; `lost` runs on the audio thread when it fails.
    pub fn open(id: u64, lost: impl Fn() + Send + Clone + 'static) -> Result<Device, String> {
        let on_error = move |e: rodio::CpalError| {
            use rodio::CpalErrorKind as K;
            eprintln!("audio output: {e}");
            if !matches!(e.kind(), K::Xrun | K::DeviceChanged | K::RealtimeDenied) {
                lost();
            }
        };
        // ~90 ms of buffer: fewer wake-ups than rodio's 50 ms, still a
        // pause that feels instant.
        let opened = rodio::DeviceSinkBuilder::from_default_device()
            .map(|b| b.with_buffer_size(rodio::cpal::BufferSize::Fixed(4096)).with_error_callback(on_error.clone()))
            .and_then(|b| b.open_stream())
            .or_else(|_| rodio::DeviceSinkBuilder::from_default_device().and_then(|b| b.with_error_callback(on_error).open_sink_or_fallback()));
        let mut sink = opened.map_err(|e| e.to_string())?;
        sink.log_on_drop(false);
        let beat = Arc::new(AtomicU64::new(0));
        let cfg = sink.config();
        sink.mixer().add(Beat { n: beat.clone(), local: 0, channels: cfg.channel_count(), rate: cfg.sample_rate() });
        let now = Instant::now();
        Ok(Device { sink, id, beat, seen: Cell::new((0, now, now)) })
    }

    /// Closed on a thread of its own: closing waits for the audio thread,
    /// and a device that went away may keep it a while.
    pub fn close(self) {
        let _ = std::thread::Builder::new().name("ytdl-audio-close".into()).spawn(move || drop(self));
    }

    /// A player of its own for each track: dropping the last one never waits.
    pub fn player(&self) -> rodio::Player {
        rodio::Player::connect_new(self.sink.mixer())
    }

    /// How many times it has asked for samples (in blocks).
    pub fn beat(&self) -> u64 {
        self.beat.load(Ordering::Relaxed)
    }

    /// False once the device has stopped asking for samples. A read waiting
    /// on the network holds the audio thread too, so then it can't tell.
    pub fn alive(&self) -> bool {
        let n = self.beat.load(Ordering::Relaxed);
        let (seen, at, looked) = self.seen.get();
        let now = Instant::now();
        // not watched for a while (paused, or the computer slept): from now
        if n != seen || looked.elapsed() >= STILL {
            self.seen.set((n, now, now));
            return true;
        }
        self.seen.set((seen, at, now));
        at.elapsed() < STILL || super::stream::waiting()
    }
}

/// Silence that counts how often the device asks for it.
struct Beat {
    n: Arc<AtomicU64>,
    local: u32,
    channels: rodio::ChannelCount,
    rate: rodio::SampleRate,
}

impl Iterator for Beat {
    type Item = rodio::Sample;

    fn next(&mut self) -> Option<rodio::Sample> {
        self.local += 1;
        if self.local == CHECK {
            self.local = 0;
            self.n.fetch_add(1, Ordering::Relaxed);
        }
        Some(0.0)
    }
}

impl Source for Beat {
    fn current_span_len(&self) -> Option<usize> {
        None
    }
    fn channels(&self) -> rodio::ChannelCount {
        self.channels
    }
    fn sample_rate(&self) -> rodio::SampleRate {
        self.rate
    }
    fn total_duration(&self) -> Option<Duration> {
        None
    }
}

/// The track's seek slot and the position the audio thread has reached.
#[derive(Default)]
pub struct Ctl {
    seek: Mutex<Option<Duration>>,
    at_ms: AtomicU64,
}

impl Ctl {
    /// Done by the audio thread when it next plays (on resume, if paused).
    pub fn seek(&self, to: Duration) {
        *self.seek.lock().unwrap_or_else(|e| e.into_inner()) = Some(to);
        self.at_ms.store(to.as_millis() as u64, Ordering::Relaxed);
    }

    pub fn position(&self) -> f64 {
        self.at_ms.load(Ordering::Relaxed) as f64 / 1000.0
    }
}

/// The decoder as the player gets it: it seeks when told and says where it is.
pub struct Controlled<S> {
    inner: S,
    ctl: Arc<Ctl>,
    at: f64,
    played: u64,
    left: u32,
}

impl<S: Source> Controlled<S> {
    pub fn new(inner: S, ctl: Arc<Ctl>) -> Self {
        Controlled { inner, ctl, at: 0.0, played: 0, left: 0 }
    }

    /// One whose decoder was already taken to `at`.
    pub fn starting_at(inner: S, ctl: Arc<Ctl>, at: f64) -> Self {
        ctl.at_ms.store((at * 1000.0) as u64, Ordering::Relaxed);
        Controlled { inner, ctl, at, played: 0, left: 0 }
    }

    fn check(&mut self) {
        let per_sec = self.inner.sample_rate().get() as f64 * self.inner.channels().get() as f64;
        self.at += self.played as f64 / per_sec;
        self.played = 0;
        let order = self.ctl.seek.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(to) = order {
            match self.inner.try_seek(to) {
                Ok(()) => self.at = to.as_secs_f64(),
                Err(e) => eprintln!("seek: {e}"),
            }
        }
        self.ctl.at_ms.store((self.at * 1000.0) as u64, Ordering::Relaxed);
    }
}

impl<S: Source> Iterator for Controlled<S> {
    type Item = rodio::Sample;

    fn next(&mut self) -> Option<rodio::Sample> {
        if self.left == 0 {
            self.left = CHECK;
            self.check();
        }
        self.left -= 1;
        let s = self.inner.next();
        if s.is_some() {
            self.played += 1;
        }
        s
    }
}

impl<S: Source> Source for Controlled<S> {
    fn current_span_len(&self) -> Option<usize> {
        self.inner.current_span_len()
    }
    fn channels(&self) -> rodio::ChannelCount {
        self.inner.channels()
    }
    fn sample_rate(&self) -> rodio::SampleRate {
        self.inner.sample_rate()
    }
    fn total_duration(&self) -> Option<Duration> {
        self.inner.total_duration()
    }
    fn try_seek(&mut self, to: Duration) -> Result<(), rodio::source::SeekError> {
        self.inner.try_seek(to)?;
        self.at = to.as_secs_f64();
        self.played = 0;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rodio::buffer::SamplesBuffer;
    use std::num::NonZero;

    #[test]
    fn counts_the_position_and_seeks_when_told() {
        // two seconds of stereo at 1 kHz
        let src = SamplesBuffer::new(NonZero::new(2).unwrap(), NonZero::new(1000).unwrap(), vec![0.5; 4000]);
        let ctl = Arc::new(Ctl::default());
        let mut c = Controlled::new(src, ctl.clone());
        for _ in 0..2049 {
            c.next();
        }
        // looked at every 1024 samples: 2048 are 1.024 s
        assert!((ctl.position() - 1.024).abs() < 0.001, "{}", ctl.position());
        ctl.seek(Duration::from_millis(250));
        assert!((ctl.position() - 0.25).abs() < 0.001);
        let left = (&mut c).count();
        // the seek happens at the next look, and the rest of 0.25 s on plays
        assert!(left > 0);
        assert!(ctl.position() >= 0.25);
    }
}
