use std::collections::VecDeque;
use std::ffi::OsStr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::{commands::AppState, models::HostProtocol};
use tauri::{App, AppHandle, Emitter, Manager, RunEvent, Runtime, State, WebviewWindow};
use uuid::Uuid;

const LAUNCH_PREFIX: &str = "hopslate://open?profile=";
const LAUNCH_EVENT: &str = "hopslate://desktop-launch";
const MAX_PENDING_LAUNCHES: usize = 8;
const PENDING_LIFETIME: Duration = Duration::from_secs(120);

struct PendingLaunch {
    profile_id: Uuid,
    received: Instant,
}

#[derive(Default)]
pub struct DesktopLaunchQueue(Mutex<VecDeque<PendingLaunch>>);

impl DesktopLaunchQueue {
    fn enqueue_at(&self, profile_id: Uuid, now: Instant) -> bool {
        let Ok(mut pending) = self.0.lock() else {
            return false;
        };
        pending
            .retain(|request| now.saturating_duration_since(request.received) < PENDING_LIFETIME);
        if pending.len() >= MAX_PENDING_LAUNCHES
            || pending
                .iter()
                .any(|request| request.profile_id == profile_id)
        {
            return false;
        }
        pending.push_back(PendingLaunch {
            profile_id,
            received: now,
        });
        true
    }

    fn take_at(&self, now: Instant) -> Result<Vec<String>, &'static str> {
        let mut pending = self
            .0
            .lock()
            .map_err(|_| "Desktop launch queue unavailable")?;
        Ok(pending
            .drain(..)
            .filter(|request| now.saturating_duration_since(request.received) < PENDING_LIFETIME)
            .map(|request| request.profile_id.to_string())
            .collect())
    }
}

fn parse_profile_link(raw: &str) -> Option<Uuid> {
    let value = raw
        .strip_prefix("qeush://open?profile=")
        .or_else(|| raw.strip_prefix(LAUNCH_PREFIX))?;
    if value.len() != 36 {
        return None;
    }
    let profile_id = Uuid::parse_str(value).ok()?;
    (profile_id.hyphenated().to_string() == value).then_some(profile_id)
}

fn profile_from_arguments<I, S>(mut args: I) -> Option<Uuid>
where
    I: Iterator<Item = S>,
    S: AsRef<OsStr>,
{
    args.next()?; // Executable name.
    let argument = args.next()?;
    if args.next().is_some() {
        return None;
    }
    parse_profile_link(argument.as_ref().to_str()?)
}

fn queue_profiles<R: Runtime>(app: &AppHandle<R>, profiles: impl IntoIterator<Item = Uuid>) {
    let Some(queue) = app.try_state::<DesktopLaunchQueue>() else {
        return;
    };
    let mut added = Vec::new();
    for profile_id in profiles {
        if queue.enqueue_at(profile_id, Instant::now()) {
            added.push(profile_id.to_string());
        }
    }
    if added.is_empty() {
        return;
    }

    if let (Some(window), Some(state)) =
        (app.get_webview_window("main"), app.try_state::<AppState>())
    {
        let known_ssh_profile = state.host_store.list_hosts().is_ok_and(|hosts| {
            hosts
                .iter()
                .any(|host| host.protocol == HostProtocol::Ssh && added.contains(&host.id))
        });
        if known_ssh_profile {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }
    let _ = app.emit_to("main", LAUNCH_EVENT, ());
}

pub fn register<R: Runtime>(app: &App<R>) {
    // Windows and Linux supply the link as the only argument on cold launch.
    queue_profiles(app.handle(), profile_from_arguments(std::env::args_os()));
}

pub fn on_second_instance<R: Runtime>(app: &AppHandle<R>, args: Vec<String>, _cwd: String) {
    queue_profiles(app, profile_from_arguments(args.into_iter()));
}

pub fn on_run_event<R: Runtime>(app: &AppHandle<R>, event: RunEvent) {
    #[cfg(target_os = "macos")]
    if let RunEvent::Opened { urls } = event {
        // Launch Services sends parsed URLs on macOS. Inspect the serialized form
        // without forwarding URL data to the webview.
        queue_profiles(
            app,
            urls.iter()
                .filter_map(|url| parse_profile_link(url.as_str())),
        );
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, event);
}

#[tauri::command]
pub fn take_desktop_launches(
    window: WebviewWindow,
    queue: State<'_, DesktopLaunchQueue>,
) -> Result<Vec<String>, &'static str> {
    if window.label() != "main" {
        return Err("Desktop launches are only available in the main window");
    }
    queue.take_at(Instant::now())
}

#[cfg(test)]
mod tests {
    use super::*;

    const PROFILE: &str = "12345678-abcd-4567-8912-123456789abc";

    #[test]
    fn accepts_the_exact_profile_link_and_only_one_startup_argument() {
        let link = format!("{LAUNCH_PREFIX}{PROFILE}");
        let profile_id = Some(Uuid::parse_str(PROFILE).unwrap());
        assert_eq!(parse_profile_link(&link), profile_id);
        let native_url = tauri::Url::parse(&link).unwrap();
        assert_eq!(parse_profile_link(native_url.as_str()), profile_id);
        assert_eq!(
            profile_from_arguments(["hopslate", &link].into_iter()),
            profile_id
        );
        assert_eq!(profile_from_arguments(["hopslate"].into_iter()), None);
        assert_eq!(
            profile_from_arguments(["hopslate", "--flag", &link].into_iter()),
            None
        );
        assert_eq!(
            profile_from_arguments(["hopslate", &link, "--flag"].into_iter()),
            None
        );
    }

    #[test]
    fn rejects_noncanonical_or_additional_link_data() {
        let invalid = [
            format!("usmsso://open?profile={PROFILE}"),
            format!("hopslate://open/?profile={PROFILE}"),
            format!("hopslate://OPEN?profile={PROFILE}"),
            format!("hopslate://open:443?profile={PROFILE}"),
            format!("{LAUNCH_PREFIX}{}", PROFILE.to_ascii_uppercase()),
            format!("{LAUNCH_PREFIX}{}", PROFILE.replace('-', "")),
            format!("{LAUNCH_PREFIX} {PROFILE}"),
            format!("{LAUNCH_PREFIX}{PROFILE}#preview"),
            format!("{LAUNCH_PREFIX}{PROFILE}&profile={PROFILE}"),
            format!("{LAUNCH_PREFIX}{PROFILE}&host=example.test"),
            format!("{LAUNCH_PREFIX}{}", PROFILE.replace('a', "%61")),
            format!("hopslate://open?uri=profile={PROFILE}"),
        ];
        for link in invalid {
            assert_eq!(parse_profile_link(&link), None, "accepted {link:?}");
        }
    }

    #[test]
    fn pending_requests_are_bounded_unique_and_drained_in_order() {
        let queue = DesktopLaunchQueue::default();
        let now = Instant::now();
        for id in 1..=MAX_PENDING_LAUNCHES {
            assert!(queue.enqueue_at(Uuid::from_u128(id as u128), now));
        }
        assert!(!queue.enqueue_at(Uuid::from_u128(1), now));
        assert!(!queue.enqueue_at(Uuid::from_u128(99), now));
        let expected = (1..=MAX_PENDING_LAUNCHES)
            .map(|id| Uuid::from_u128(id as u128).to_string())
            .collect::<Vec<_>>();
        assert_eq!(queue.take_at(now).unwrap(), expected);
        assert!(queue.take_at(now).unwrap().is_empty());
        assert!(queue.enqueue_at(Uuid::from_u128(1), now));
        assert!(!queue.enqueue_at(Uuid::from_u128(1), now));
    }

    #[test]
    fn stale_requests_clear_space_and_are_not_delivered() {
        let queue = DesktopLaunchQueue::default();
        let now = Instant::now();
        let newer = Uuid::from_u128(20);
        for id in 1..=MAX_PENDING_LAUNCHES {
            assert!(queue.enqueue_at(Uuid::from_u128(id as u128), now));
        }
        assert!(queue.enqueue_at(newer, now + PENDING_LIFETIME));
        assert_eq!(
            queue.take_at(now + PENDING_LIFETIME).unwrap(),
            [newer.to_string()]
        );

        assert!(queue.enqueue_at(newer, now));
        assert!(queue.take_at(now + PENDING_LIFETIME).unwrap().is_empty());
    }
}
