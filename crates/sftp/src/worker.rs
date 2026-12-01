use crate::{
    Connection, Direction, Entry, PreparedUpload, Progress, Transfer, UploadPlan, UploadPreview,
    MAX_CONCURRENT_UPLOADS,
};
use ssh_core::{Profile, SessionEvent, SubsystemAuthentication};
use std::{
    cell::Cell,
    path::PathBuf,
    sync::{Arc, Condvar, Mutex, Weak},
    thread::ThreadId,
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

static WORKERS: (Mutex<usize>, Condvar) = (Mutex::new(0), Condvar::new());
struct ActiveWorker;
impl ActiveWorker {
    fn new() -> Self {
        *WORKERS.0.lock().unwrap() += 1;
        Self
    }
}
impl Drop for ActiveWorker {
    fn drop(&mut self) {
        *WORKERS.0.lock().unwrap() -= 1;
        WORKERS.1.notify_all();
    }
}
/// Call after stopping controls and dropping receivers, after the GUI loop.
/// This gives independent SSH children time to close and be reaped.
pub fn wait_for_shutdown(timeout: Duration) -> bool {
    let (count, _) = WORKERS
        .1
        .wait_timeout_while(WORKERS.0.lock().unwrap(), timeout, |n| *n != 0)
        .unwrap();
    *count == 0
}

pub struct WorkerControl {
    cancel: CancellationToken,
    auth: Arc<Mutex<Option<SubsystemAuthentication>>>,
}
impl WorkerControl {
    fn new() -> Self {
        Self {
            cancel: CancellationToken::new(),
            auth: Arc::default(),
        }
    }
    pub fn stop(&self) {
        self.cancel.cancel();
        self.auth.lock().unwrap().take();
    }
    pub fn respond(&self, id: &str, answer: Option<String>) -> Result<(), String> {
        self.auth
            .lock()
            .unwrap()
            .as_ref()
            .ok_or("SFTP 认证已结束")?
            .respond(id, answer)
    }
    pub fn authentication(&self) -> Option<SubsystemAuthentication> {
        self.auth.lock().unwrap().clone()
    }
}
impl Drop for WorkerControl {
    fn drop(&mut self) {
        self.stop();
    }
}

pub enum BrowseRequest {
    List {
        generation: u64,
        path: PathBuf,
    },
    Mkdir(PathBuf),
    Rename(PathBuf, PathBuf),
    Remove(PathBuf, bool),
    InspectUpload {
        directory: PathBuf,
        paths: Vec<PathBuf>,
        name: Option<String>,
        answer: oneshot::Sender<Result<UploadPreview, String>>,
    },
    PrepareUpload {
        id: String,
        replace: bool,
        capacity: usize,
        answer: oneshot::Sender<Result<PreparedUpload, String>>,
    },
}
pub enum BrowserEvent {
    Ready,
    Entries(u64, Vec<Entry>),
    Listed(u64, Result<PathBuf, String>),
    Changed(Result<(), String>),
    Auth {
        id: String,
        prompt: String,
        confirm: bool,
    },
    Closed(String),
}

pub struct Browser {
    pub control: WorkerControl,
    sender: mpsc::Sender<BrowseRequest>,
    pub profile: Profile,
}

fn runtime() -> Result<tokio::runtime::Runtime, String> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(2)
        .build()
        .map_err(|e| e.to_string())
}
fn password(
    profile: &Profile,
    path: &std::path::Path,
) -> Result<Option<Zeroizing<String>>, String> {
    let saved = ssh_core::load_profiles(path)?.into_iter().find(|saved| {
        saved.id == profile.id
            && saved.host == profile.host
            && saved.port == profile.port
            && saved.username == profile.username
    });
    saved
        .filter(|saved| saved.password_saved)
        .map(|saved| ssh_core::password_for(&ssh_core::SystemCredentials, &saved))
        .transpose()
}

impl Browser {
    pub fn start(
        profile: Profile,
        profiles_path: PathBuf,
        sink: impl Fn(BrowserEvent) -> bool + Send + Sync + 'static,
    ) -> Self {
        let control = WorkerControl::new();
        let cancel = control.cancel.clone();
        let auth_slot = control.auth.clone();
        let (sender, mut receiver) = mpsc::channel(4);
        let sink = Arc::new(sink);
        let active = ActiveWorker::new();
        let browser_profile = profile.clone();
        std::thread::spawn(move || {
            let _active = active;
            let setup = (|| {
                let auth_sink = sink.clone();
                let (command, auth) = ssh_core::sftp_command(
                    &profile,
                    password(&profile, &profiles_path)?,
                    move |event| {
                        if let SessionEvent::Auth {
                            request_id,
                            prompt,
                            confirm,
                        } = event
                        {
                            auth_sink(BrowserEvent::Auth {
                                id: request_id,
                                prompt,
                                confirm,
                            })
                        } else {
                            false
                        }
                    },
                )?;
                *auth_slot.lock().unwrap() = Some(auth.clone());
                Ok::<_, String>((runtime()?, command, auth))
            })();
            match setup {
                Err(error) => { sink(BrowserEvent::Closed(error)); },
                Ok((runtime,command,auth)) => runtime.block_on(async {
                    let connection = tokio::select! { _=cancel.cancelled()=>return, result=Connection::open(command,auth)=>match result {Ok(connection)=>connection,Err(error)=>{sink(BrowserEvent::Closed(error));return;}} };
                    if !sink(BrowserEvent::Ready) { connection.close().await; return; }
                    let mut upload = None::<UploadPlan>;
                    loop {
                        let request = tokio::select! { _=cancel.cancelled()=>break, request=receiver.recv()=>match request {Some(request)=>request,None=>break} };
                        let timeout = if matches!(&request, BrowseRequest::InspectUpload {..} | BrowseRequest::PrepareUpload {..}) {
                            Duration::from_secs(180)
                        } else {
                            Duration::from_secs(30)
                        };
                        let operation = async {
                            match request {
                                BrowseRequest::List {generation,path} => {
                                    let result=connection.list(&path,|batch| if sink(BrowserEvent::Entries(generation,batch)) {Ok(())} else {Err("文件栏已关闭".into())}).await;
                                    sink(BrowserEvent::Listed(generation,result));
                                },
                                BrowseRequest::Mkdir(path)=>{sink(BrowserEvent::Changed(connection.mkdir(&path).await));},
                                BrowseRequest::Rename(from,to)=>{sink(BrowserEvent::Changed(connection.rename(&from,&to).await));},
                                BrowseRequest::Remove(path,directory)=>{sink(BrowserEvent::Changed(connection.remove(&path,directory).await));},
                                BrowseRequest::InspectUpload { directory, paths, name, answer } => {
                                    upload = None;
                                    let result = UploadPlan::inspect(&connection, directory, paths, name).await.map(|plan| {
                                        let preview = plan.preview().clone();
                                        upload = Some(plan);
                                        preview
                                    });
                                    let _ = answer.send(result);
                                }
                                BrowseRequest::PrepareUpload { id, replace, capacity, answer } => {
                                    let result = match upload.take() {
                                        Some(plan) if plan.preview().id == id => plan.prepare(&connection, replace, capacity).await,
                                        _ => Err("上传计划已失效，请重新选择文件或目录".into()),
                                    };
                                    let _ = answer.send(result);
                                }
                            }
                        };
                        let timed_out=tokio::select! { _=cancel.cancelled()=>break, result=tokio::time::timeout(timeout,operation)=>result.is_err() };
                        if timed_out {sink(BrowserEvent::Closed("文件操作超时，请重新连接；传输任务不受影响".into()));break;}
                    }
                    connection.close().await;
                }),
            }
            auth_slot.lock().unwrap().take();
        });
        Self {
            control,
            sender,
            profile: browser_profile,
        }
    }
    pub fn inspect_upload(
        &self,
        directory: PathBuf,
        paths: Vec<PathBuf>,
        name: Option<String>,
    ) -> Result<oneshot::Receiver<Result<UploadPreview, String>>, String> {
        let (answer, receiver) = oneshot::channel();
        self.request(BrowseRequest::InspectUpload {
            directory,
            paths,
            name,
            answer,
        })?;
        Ok(receiver)
    }
    pub fn prepare_upload(
        &self,
        id: String,
        replace: bool,
        capacity: usize,
    ) -> Result<oneshot::Receiver<Result<PreparedUpload, String>>, String> {
        let (answer, receiver) = oneshot::channel();
        self.request(BrowseRequest::PrepareUpload {
            id,
            replace,
            capacity,
            answer,
        })?;
        Ok(receiver)
    }
    pub fn request(&self, request: BrowseRequest) -> Result<(), String> {
        self.sender
            .try_send(request)
            .map_err(|_| "文件操作仍在进行，请稍后重试".into())
    }
}

pub enum TransferEvent {
    Auth {
        id: String,
        prompt: String,
        confirm: bool,
    },
    Progress(Progress),
    Finished(Box<Transfer>, Result<(), String>),
}

const UPLOAD_IDLE_TIMEOUT: Duration = Duration::from_secs(5);
const PAUSED: &str = "已暂停，可继续传输";

struct TransferJob {
    transfer: Transfer,
    cancel: CancellationToken,
    auth: Arc<Mutex<Option<SubsystemAuthentication>>>,
    sink: Arc<dyn Fn(TransferEvent) -> bool + Send + Sync>,
}

impl TransferJob {
    fn finish(self, result: Result<(), String>) {
        self.auth.lock().unwrap().take();
        (self.sink)(TransferEvent::Finished(Box::new(self.transfer), result));
    }
}

struct IdleUpload {
    thread: ThreadId,
    profile: Profile,
    expires_at: tokio::time::Instant,
    sender: oneshot::Sender<TransferJob>,
}

struct UploadPool {
    profiles_path: PathBuf,
    idle: Mutex<Vec<IdleUpload>>,
    stopped: CancellationToken,
}

fn same_login(left: &Profile, right: &Profile) -> bool {
    left.id == right.id
        && left.host == right.host
        && left.port == right.port
        && left.username == right.username
        && left.identity_file == right.identity_file
        && left.password_saved == right.password_saved
}

/// 客户端调度器继续控制并发，连接池只在同一登录配置的上传之间交接空闲连接。
#[derive(Clone)]
pub struct TransferWorkers(Arc<UploadPool>);

impl TransferWorkers {
    pub fn new(profiles_path: PathBuf) -> Self {
        Self(Arc::new(UploadPool {
            profiles_path,
            idle: Mutex::default(),
            stopped: CancellationToken::new(),
        }))
    }

    pub fn start(
        &self,
        transfer: Transfer,
        sink: impl Fn(TransferEvent) -> bool + Send + Sync + 'static,
    ) -> WorkerControl {
        let (control, mut job) = transfer_job(transfer, sink, self.0.stopped.child_token());
        let pool = if job.transfer.direction == Direction::Upload {
            let mut idle = self.0.idle.lock().unwrap();
            let now = tokio::time::Instant::now();
            idle.retain(|entry| entry.expires_at > now);
            if let Some(index) = idle
                .iter()
                .rposition(|entry| same_login(&entry.profile, &job.transfer.profile))
            {
                match idle.remove(index).sender.send(job) {
                    Ok(()) => return control,
                    Err(returned) => job = returned,
                }
            } else if !idle.is_empty() {
                // 切换目标时优先回收一条旧连接，不为闲置主机继续保留名额。
                idle.remove(0);
            }
            Arc::downgrade(&self.0)
        } else {
            Weak::new()
        };
        spawn_transfer(job, self.0.profiles_path.clone(), pool);
        control
    }

    pub fn stop(&self) {
        self.0.stopped.cancel();
        self.0.idle.lock().unwrap().clear();
    }
}

fn transfer_job(
    transfer: Transfer,
    sink: impl Fn(TransferEvent) -> bool + Send + Sync + 'static,
    cancel: CancellationToken,
) -> (WorkerControl, TransferJob) {
    let control = WorkerControl {
        cancel,
        auth: Arc::default(),
    };
    let job = TransferJob {
        transfer,
        cancel: control.cancel.clone(),
        auth: control.auth.clone(),
        sink: Arc::new(sink),
    };
    (control, job)
}

pub fn start_transfer(
    transfer: Transfer,
    profiles_path: PathBuf,
    sink: impl Fn(TransferEvent) -> bool + Send + Sync + 'static,
) -> WorkerControl {
    let (control, job) = transfer_job(transfer, sink, CancellationToken::new());
    spawn_transfer(job, profiles_path, Weak::new());
    control
}

fn register_idle_upload(
    pool: &Weak<UploadPool>,
    profile: &Profile,
    thread: ThreadId,
    expires_at: tokio::time::Instant,
) -> Option<oneshot::Receiver<TransferJob>> {
    let pool = pool.upgrade()?;
    let mut idle = pool.idle.lock().unwrap();
    if pool.stopped.is_cancelled() {
        return None;
    }
    let (sender, receiver) = oneshot::channel();
    if idle.len() == MAX_CONCURRENT_UPLOADS {
        idle.remove(0);
    }
    idle.push(IdleUpload {
        thread,
        profile: profile.clone(),
        expires_at,
        sender,
    });
    Some(receiver)
}

async fn next_upload(
    pool: &Weak<UploadPool>,
    thread: ThreadId,
    mut receiver: oneshot::Receiver<TransferJob>,
    deadline: tokio::time::Instant,
) -> Option<TransferJob> {
    match tokio::time::timeout_at(deadline, &mut receiver).await {
        Ok(job) => job.ok(),
        Err(_) => {
            // 超时与调度同时发生时，已交接的任务必须继续完成，不能丢失任务事件。
            receiver.close();
            if let Some(pool) = pool.upgrade() {
                pool.idle
                    .lock()
                    .unwrap()
                    .retain(|entry| entry.thread != thread);
            }
            receiver.try_recv().ok()
        }
    }
}

fn spawn_transfer(job: TransferJob, profiles_path: PathBuf, pool: Weak<UploadPool>) {
    let active = ActiveWorker::new();
    std::thread::spawn(move || {
        let _active = active;
        match runtime() {
            Ok(runtime) => runtime.block_on(run_transfers(job, &profiles_path, pool)),
            Err(error) => job.finish(Err(error)),
        }
    });
}

async fn run_transfers(
    mut job: TransferJob,
    profiles_path: &std::path::Path,
    pool: Weak<UploadPool>,
) {
    let thread = std::thread::current().id();
    let mut connection: Option<Connection> = None;
    loop {
        let result = async {
            if job.cancel.is_cancelled() {
                return Err(PAUSED.into());
            }
            job.transfer.profile.validate()?;
            if connection
                .as_mut()
                .is_some_and(|connection| !connection.is_running())
            {
                connection.take().unwrap().close().await;
            }
            if connection.is_none() {
                connection = Some(open_transfer_connection(&job, profiles_path).await?);
            }
            run_transfer(&mut job, connection.as_ref().unwrap()).await
        }
        .await;
        // 失败、超时和暂停都可能遗留未完成的 SFTP 请求，下一个任务不得复用该连接。
        let deadline = tokio::time::Instant::now() + UPLOAD_IDLE_TIMEOUT;
        let idle = if result.is_ok() && !job.cancel.is_cancelled() {
            register_idle_upload(&pool, &job.transfer.profile, thread, deadline)
        } else {
            None
        };
        if let Some(receiver) = idle {
            // 先登记空闲连接，再通知结束；结束回调会立即调度队列中的下一个任务。
            job.finish(result);
            if let Some(next) = next_upload(&pool, thread, receiver, deadline).await {
                job = next;
                continue;
            }
            connection.take().unwrap().close().await;
        } else {
            if let Some(connection) = connection.take() {
                connection.close().await;
            }
            job.finish(result);
        }
        break;
    }
}

async fn open_transfer_connection(
    job: &TransferJob,
    profiles_path: &std::path::Path,
) -> Result<Connection, String> {
    let sink = job.sink.clone();
    let (command, auth) = ssh_core::sftp_command(
        &job.transfer.profile,
        password(&job.transfer.profile, profiles_path)?,
        move |event| match event {
            SessionEvent::Auth {
                request_id,
                prompt,
                confirm,
            } => sink(TransferEvent::Auth {
                id: request_id,
                prompt,
                confirm,
            }),
            _ => false,
        },
    )?;
    *job.auth.lock().unwrap() = Some(auth.clone());
    let result = tokio::select! {
        _ = job.cancel.cancelled() => Err(PAUSED.into()),
        result = Connection::open(command, auth) => result,
    };
    job.auth.lock().unwrap().take();
    result
}

async fn run_transfer(job: &mut TransferJob, connection: &Connection) -> Result<(), String> {
    let last_activity = Cell::new(Instant::now());
    let mut last_report = Instant::now() - Duration::from_secs(1);
    let transfer = job.transfer.run(connection, |progress| {
        last_activity.set(Instant::now());
        if last_report.elapsed() >= Duration::from_millis(200) || progress.bytes == progress.total {
            if !(job.sink)(TransferEvent::Progress(progress)) {
                job.cancel.cancel();
            }
            last_report = Instant::now();
        }
    });
    let watchdog = async {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            if last_activity.get().elapsed() > Duration::from_secs(30) {
                break;
            }
        }
    };
    tokio::select! {
        result = transfer => result,
        _ = job.cancel.cancelled() => Err(PAUSED.into()),
        _ = watchdog => Err("传输超过 30 秒无响应，已保留断点，请恢复传输".into()),
    }
}
