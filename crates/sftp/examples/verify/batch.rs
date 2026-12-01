use super::{connect, data, digest, profile};
use hshell_sftp::{
    start_transfer, wait_for_shutdown, Direction, Transfer, TransferEvent, TransferWorkers,
    UploadPlan, MAX_CONCURRENT_UPLOADS, MAX_TRANSFERS,
};
use std::{
    collections::{HashMap, VecDeque},
    fs,
    path::Path,
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, oneshot};

fn connections(root: &Path) -> usize {
    fs::read_to_string(root.join("ssh-starts"))
        .unwrap_or_default()
        .lines()
        .count()
}

async fn round(root: &Path, source: &Path, files: usize, pooled: bool) -> serde_json::Value {
    let mode = if pooled { "reused" } else { "fresh" };
    let state = root.join(format!("state-batch-{mode}"));
    let remote = root.join("data").join(mode);
    fs::create_dir(&remote).unwrap();
    let connection = connect().await;
    let started = Instant::now();
    let plan = UploadPlan::inspect(
        &connection,
        Path::new("/fixture/data").join(mode),
        vec![source.to_path_buf()],
        None,
    )
    .await
    .unwrap();
    assert_eq!(plan.preview().files, files);
    let prepared = plan
        .prepare(&connection, false, MAX_TRANSFERS)
        .await
        .unwrap();
    let mut pending: VecDeque<_> = prepared.create_transfers(profile(), &state).unwrap().into();
    let prepare_seconds = started.elapsed().as_secs_f64();
    connection.close().await;

    let before = connections(root);
    let profiles = root.join("batch-profiles.json");
    let workers = TransferWorkers::new(profiles.clone());
    let (sender, mut receiver) = mpsc::unbounded_channel();
    let mut running = HashMap::new();
    let mut completed = 0;
    let started = Instant::now();
    while completed < files {
        while running.len() < MAX_CONCURRENT_UPLOADS {
            let Some(transfer) = pending.pop_front() else {
                break;
            };
            let id = transfer.id.clone();
            let sender = sender.clone();
            let sink = move |event| match event {
                TransferEvent::Finished(transfer, result) => {
                    sender.send((transfer, result)).is_ok()
                }
                TransferEvent::Progress(_) => true,
                TransferEvent::Auth { .. } => panic!("批量上传不应再请求认证输入"),
            };
            let control = if pooled {
                workers.start(transfer, sink)
            } else {
                start_transfer(transfer, profiles.clone(), sink)
            };
            running.insert(id, control);
        }
        let (transfer, result) = tokio::time::timeout(Duration::from_secs(45), receiver.recv())
            .await
            .unwrap()
            .unwrap();
        result.unwrap();
        assert!(running.remove(&transfer.id).is_some());
        completed += 1;
    }
    let seconds = started.elapsed().as_secs_f64();
    let opened = connections(root) - before;
    if pooled {
        assert!((1..=MAX_CONCURRENT_UPLOADS).contains(&opened), "{opened}");
    } else {
        assert_eq!(opened, files);
    }
    workers.stop();
    assert!(wait_for_shutdown(Duration::from_secs(4)));
    assert!(Transfer::restore(&state).unwrap().is_empty());
    let destination = remote.join(source.file_name().unwrap());
    assert_eq!(fs::read_dir(&destination).unwrap().count(), files);
    for file in fs::read_dir(source).unwrap() {
        let file = file.unwrap();
        assert_eq!(
            fs::read(file.path()).unwrap(),
            fs::read(destination.join(file.file_name())).unwrap()
        );
    }
    serde_json::json!({"mode": mode, "connections": opened, "prepareSeconds": prepare_seconds,
        "transferSeconds": seconds, "filesPerSecond": files as f64 / seconds})
}

async fn execute(
    workers: &TransferWorkers,
    transfer: Transfer,
    pause_at: Option<u64>,
) -> (Box<Transfer>, Result<(), String>) {
    let (sender, receiver) = oneshot::channel();
    let sender = std::sync::Mutex::new(Some(sender));
    let _control = workers.start(transfer, move |event| match event {
        TransferEvent::Finished(transfer, result) => sender
            .lock()
            .unwrap()
            .take()
            .unwrap()
            .send((transfer, result))
            .is_ok(),
        TransferEvent::Progress(progress) => pause_at.is_none_or(|limit| progress.bytes < limit),
        TransferEvent::Auth { .. } => panic!("批量上传不应再请求认证输入"),
    });
    tokio::time::timeout(Duration::from_secs(30), receiver)
        .await
        .unwrap()
        .unwrap()
}

fn profile_for_isolation(other_login: bool) -> ssh_core::Profile {
    let mut profile = profile();
    if other_login {
        profile.id.push_str("-other");
    }
    profile
}

async fn isolation(root: &Path) {
    let state = root.join("state-batch-isolation");
    let workers = TransferWorkers::new(root.join("batch-profiles.json"));
    let before = connections(root);
    for (name, other_login, missing_source, expected_connections) in [
        ("first", false, false, 1),
        ("different-profile", true, false, 2),
        ("failed", true, true, 2),
        ("after-failure", true, false, 3),
        ("after-idle-timeout", true, false, 4),
    ] {
        let local = root.join(format!("batch-{name}.bin"));
        fs::write(&local, name).unwrap();
        let transfer = Transfer::new(
            Direction::Upload,
            profile_for_isolation(other_login),
            local.clone(),
            Path::new("/fixture/data").join(format!("batch-{name}.bin")),
            &state,
        )
        .unwrap();
        if missing_source {
            fs::remove_file(&local).unwrap();
        }
        let (_, result) = execute(&workers, transfer, None).await;
        assert_eq!(result.is_err(), missing_source, "{name}: {result:?}");
        assert_eq!(connections(root) - before, expected_connections, "{name}");
        if name == "after-failure" {
            assert!(wait_for_shutdown(Duration::from_secs(8)), "空闲连接未回收");
        }
    }
    let local = root.join("batch-paused.local");
    data(&local, 12);
    let transfer = Transfer::new(
        Direction::Upload,
        profile_for_isolation(true),
        local.clone(),
        Path::new("/fixture/data/batch-paused").to_path_buf(),
        &state,
    )
    .unwrap();
    let (paused, result) = execute(&workers, transfer, Some(1)).await;
    assert_eq!(result.unwrap_err(), "已暂停，可继续传输");
    assert!(paused.done > 0 && paused.done < paused.total);
    let remote = root.join("data/batch-paused");
    assert!(!remote.exists());
    assert_eq!(connections(root) - before, 4);
    let (_, result) = execute(&workers, *paused, None).await;
    result.unwrap();
    assert_eq!(connections(root) - before, 5);
    assert_eq!(digest(&local), digest(&remote));
    workers.stop();
    assert!(wait_for_shutdown(Duration::from_secs(4)));
}

pub async fn run(root: &Path) {
    let files = std::env::var("HSHELL_SFTP_BATCH_FILES")
        .unwrap()
        .parse::<usize>()
        .unwrap();
    assert!((12..=MAX_TRANSFERS).contains(&files));
    let source = root.join("batch-input");
    fs::create_dir(&source).unwrap();
    for i in 0..files {
        fs::write(source.join(format!("{i:04}.bin")), [i as u8; 256]).unwrap();
    }
    let fresh = round(root, &source, files, false).await;
    let reused = round(root, &source, files, true).await;
    isolation(root).await;
    println!(
        "{}",
        serde_json::json!({"mode": "batch-upload", "files": files, "slots": MAX_CONCURRENT_UPLOADS,
        "bytesPerFile": 256, "fresh": fresh, "reused": reused, "contentVerified": true,
        "profileIsolation": true, "failureReconnection": true, "idleCleanup": true, "pauseResume": true})
    );
}
