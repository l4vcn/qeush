use anyhow::{Context, Result};
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Emitter, EventTarget, WebviewWindow};
use tokio::sync::oneshot;
use uuid::Uuid;

const MAX_PENDING: usize = 16;
pub(super) const MAX_PROMPTS: usize = 8;
const MAX_ANSWER_BYTES: usize = 4096;
const PROMPT_TIMEOUT: Duration = Duration::from_secs(60);
const CANCELLED_ATTEMPT_TTL: Duration = Duration::from_secs(15);
const MAX_CONNECTION_ATTEMPTS: usize = 128;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthQuestion {
    pub text: String,
    pub echo: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthPrompt {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub hop: usize,
    pub total: usize,
    pub name: String,
    pub instructions: String,
    pub prompts: Vec<AuthQuestion>,
}

#[derive(Clone, Serialize)]
struct PromptRequest {
    id: String,
    #[serde(flatten)]
    prompt: AuthPrompt,
}

type Answers = Option<Vec<String>>;
type ReplyReceiver = oneshot::Receiver<Answers>;
struct PendingPrompt {
    window: String,
    expected_answers: usize,
    send: oneshot::Sender<Answers>,
}

#[derive(Default)]
pub struct AuthPrompts {
    pending: Mutex<HashMap<String, PendingPrompt>>,
    attempts: Mutex<ConnectionAttempts>,
}

type AttemptKey = (String, Uuid);

#[derive(Default)]
struct ConnectionAttempts {
    active: HashMap<AttemptKey, oneshot::Sender<()>>,
    cancelled: VecDeque<(AttemptKey, Instant)>,
}

impl ConnectionAttempts {
    fn forget_expired_cancellations(&mut self) {
        while self
            .cancelled
            .front()
            .is_some_and(|(_, time)| time.elapsed() >= CANCELLED_ATTEMPT_TTL)
        {
            self.cancelled.pop_front();
        }
    }
}

impl AuthPrompts {
    fn register(&self, window: &str, expected_answers: usize) -> Result<(String, ReplyReceiver)> {
        anyhow::ensure!(
            expected_answers <= MAX_PROMPTS,
            "Too many questions in SSH prompt"
        );
        let mut pending = self
            .pending
            .lock()
            .map_err(|_| anyhow::anyhow!("SSH prompt state unavailable"))?;
        anyhow::ensure!(pending.len() < MAX_PENDING, "Too many pending SSH prompts");
        let (send, receive) = oneshot::channel();
        let id = Uuid::new_v4().to_string();
        pending.insert(
            id.clone(),
            PendingPrompt {
                window: window.to_owned(),
                expected_answers,
                send,
            },
        );
        Ok((id, receive))
    }

    pub fn respond(&self, window: &str, id: &str, answers: Answers) -> Result<()> {
        let mut pending = self
            .pending
            .lock()
            .map_err(|_| anyhow::anyhow!("SSH prompt state unavailable"))?;
        let entry = pending
            .get(id)
            .filter(|entry| entry.window == window)
            .context("SSH prompt is no longer available")?;
        if let Some(answers) = &answers {
            anyhow::ensure!(
                answers.len() == entry.expected_answers,
                "Incorrect number of SSH prompt answers"
            );
            anyhow::ensure!(
                answers
                    .iter()
                    .all(|answer| answer.len() <= MAX_ANSWER_BYTES),
                "SSH prompt answer is too long"
            );
        }
        let entry = pending
            .remove(id)
            .context("SSH prompt is no longer available")?;
        drop(pending);
        entry
            .send
            .send(answers)
            .map_err(|_| anyhow::anyhow!("SSH prompt is no longer available"))
    }

    pub fn cancel_attempt(&self, window: &str, id: Uuid) -> Result<()> {
        let key = (window.to_owned(), id);
        let mut attempts = self
            .attempts
            .lock()
            .map_err(|_| anyhow::anyhow!("SSH prompt state unavailable"))?;
        attempts.forget_expired_cancellations();
        if let Some(cancel) = attempts.active.remove(&key) {
            let _ = cancel.send(());
        }
        // An async connect command may not have started executing when its tab is closed.
        if !attempts
            .cancelled
            .iter()
            .any(|(cancelled, _)| cancelled == &key)
        {
            if attempts.cancelled.len() >= MAX_CONNECTION_ATTEMPTS {
                attempts.cancelled.pop_front();
            }
            attempts.cancelled.push_back((key, Instant::now()));
        }
        Ok(())
    }
}

enum PromptEvent {
    Show(PromptRequest),
    Dismiss(String),
}

pub struct AuthPromptContext {
    prompts: Arc<AuthPrompts>,
    window: String,
    notify: Box<dyn Fn(PromptEvent) -> Result<()> + Send + Sync>,
}

impl AuthPromptContext {
    pub fn for_window(prompts: Arc<AuthPrompts>, window: WebviewWindow) -> Self {
        let label = window.label().to_owned();
        Self {
            prompts,
            window: label.clone(),
            notify: Box::new(move |event| {
                let target = EventTarget::webview_window(&label);
                match event {
                    PromptEvent::Show(prompt) => {
                        window.emit_to(target, "ssh-auth-prompt", prompt)?
                    }
                    PromptEvent::Dismiss(id) => window.emit_to(target, "ssh-auth-dismiss", id)?,
                }
                Ok(())
            }),
        }
    }

    #[cfg(test)]
    pub(super) fn mock(handler: impl Fn(AuthPrompt) -> Answers + Send + Sync + 'static) -> Self {
        let prompts = Arc::new(AuthPrompts::default());
        Self {
            prompts: prompts.clone(),
            window: "test".to_owned(),
            notify: Box::new(move |event| {
                if let PromptEvent::Show(request) = event {
                    prompts.respond("test", &request.id, handler(request.prompt))?;
                }
                Ok(())
            }),
        }
    }

    pub(super) async fn request(&self, prompt: AuthPrompt) -> Result<Vec<String>> {
        let (id, receive) = self.prompts.register(&self.window, prompt.prompts.len())?;
        let registration = Registration { id, context: self };
        (self.notify)(PromptEvent::Show(PromptRequest {
            id: registration.id.clone(),
            prompt,
        }))?;
        tokio::time::timeout(PROMPT_TIMEOUT, receive)
            .await
            .context("SSH authentication prompt expired")?
            .context("SSH authentication prompt closed")?
            .context("SSH authentication was cancelled")
    }

    pub async fn run_attempt<T>(
        &self,
        id: Option<Uuid>,
        connect: impl Future<Output = Result<T>>,
    ) -> Result<T> {
        let Some(id) = id else {
            return connect.await;
        };
        let key = (self.window.clone(), id);
        let (send, cancel) = oneshot::channel();
        {
            let mut attempts = self
                .prompts
                .attempts
                .lock()
                .map_err(|_| anyhow::anyhow!("SSH prompt state unavailable"))?;
            attempts.forget_expired_cancellations();
            anyhow::ensure!(
                !attempts
                    .cancelled
                    .iter()
                    .any(|(cancelled, _)| cancelled == &key),
                "Connection attempt was cancelled"
            );
            anyhow::ensure!(
                attempts.active.len() < MAX_CONNECTION_ATTEMPTS,
                "Too many connection attempts"
            );
            anyhow::ensure!(
                !attempts.active.contains_key(&key),
                "Connection attempt is already active"
            );
            attempts.active.insert(key.clone(), send);
        }
        let _registration = AttemptRegistration {
            key,
            prompts: &self.prompts,
        };
        tokio::select! {
            biased;
            _ = cancel => anyhow::bail!("Connection attempt was cancelled"),
            result = connect => result,
        }
    }
}

struct AttemptRegistration<'a> {
    key: AttemptKey,
    prompts: &'a AuthPrompts,
}

impl Drop for AttemptRegistration<'_> {
    fn drop(&mut self) {
        if let Ok(mut attempts) = self.prompts.attempts.lock() {
            attempts.active.remove(&self.key);
        }
    }
}

struct Registration<'a> {
    id: String,
    context: &'a AuthPromptContext,
}

impl Drop for Registration<'_> {
    fn drop(&mut self) {
        if let Ok(mut pending) = self.context.prompts.pending.lock() {
            pending.remove(&self.id);
        }
        let _ = (self.context.notify)(PromptEvent::Dismiss(std::mem::take(&mut self.id)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn example_prompt() -> AuthPrompt {
        AuthPrompt {
            host: "test.invalid".into(),
            port: 22,
            username: "user".into(),
            hop: 1,
            total: 1,
            name: String::new(),
            instructions: String::new(),
            prompts: vec![],
        }
    }

    #[tokio::test]
    async fn validates_owner_shape_and_one_time_reply() {
        let prompts = AuthPrompts::default();
        let (id, receive) = prompts.register("main", 2).unwrap();
        assert!(prompts.respond("another", &id, None).is_err());
        assert!(prompts
            .respond("main", &id, Some(vec![String::new()]))
            .is_err());
        assert!(prompts
            .respond(
                "main",
                &id,
                Some(vec!["a".repeat(MAX_ANSWER_BYTES + 1), String::new()])
            )
            .is_err());
        prompts
            .respond("main", &id, Some(vec!["example".to_owned(), String::new()]))
            .unwrap();
        assert_eq!(
            receive.await.unwrap(),
            Some(vec!["example".to_owned(), String::new()])
        );
        assert!(prompts.respond("main", &id, None).is_err());
    }

    #[tokio::test]
    async fn cancelling_removes_pending_prompt() {
        let context = AuthPromptContext::mock(|_| None);
        assert!(context
            .request(example_prompt())
            .await
            .unwrap_err()
            .to_string()
            .contains("cancelled"));
        assert!(context.prompts.pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn dropping_the_connection_dismisses_its_prompt() {
        let dismissed = Arc::new(Mutex::new(None));
        let observed = dismissed.clone();
        let context = AuthPromptContext {
            prompts: Arc::new(AuthPrompts::default()),
            window: "test".into(),
            notify: Box::new(move |event| {
                if let PromptEvent::Dismiss(id) = event {
                    *observed.lock().unwrap() = Some(id);
                }
                Ok(())
            }),
        };
        assert!(
            tokio::time::timeout(Duration::from_millis(10), context.request(example_prompt()))
                .await
                .is_err()
        );
        let id = dismissed
            .lock()
            .unwrap()
            .take()
            .expect("prompt was dismissed");
        assert!(context
            .prompts
            .respond("test", &id, Some(Vec::new()))
            .is_err());
        assert!(context.prompts.pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn closing_an_in_flight_attempt_cancels_and_dismisses_auth() {
        let (shown_tx, shown_rx) = oneshot::channel::<String>();
        let shown = Mutex::new(Some(shown_tx));
        let dismissed = Arc::new(Mutex::new(None));
        let observed = dismissed.clone();
        let context = AuthPromptContext {
            prompts: Arc::new(AuthPrompts::default()),
            window: "test".into(),
            notify: Box::new(move |event| {
                match event {
                    PromptEvent::Show(request) => {
                        let _ = shown.lock().unwrap().take().unwrap().send(request.id);
                    }
                    PromptEvent::Dismiss(id) => *observed.lock().unwrap() = Some(id),
                }
                Ok(())
            }),
        };
        let id = Uuid::new_v4();
        let operation = context.run_attempt(Some(id), context.request(example_prompt()));
        let cancel = async {
            let prompt_id = shown_rx.await.unwrap();
            context.prompts.cancel_attempt("test", id).unwrap();
            prompt_id
        };
        let (result, prompt_id) = tokio::join!(operation, cancel);
        assert!(result.unwrap_err().to_string().contains("cancelled"));
        assert_eq!(
            dismissed.lock().unwrap().as_deref(),
            Some(prompt_id.as_str())
        );
        assert!(context.prompts.pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn cancelling_before_registration_is_safe_and_legacy_attempts_still_work() {
        let context =
            AuthPromptContext::mock(|_| panic!("cancelled attempt must not show a prompt"));
        let id = Uuid::new_v4();
        context.prompts.cancel_attempt("test", id).unwrap();
        let result = context
            .run_attempt(Some(id), context.request(example_prompt()))
            .await;
        assert!(result.unwrap_err().to_string().contains("cancelled"));
        assert_eq!(context.run_attempt(None, async { Ok(7) }).await.unwrap(), 7);
    }
}
