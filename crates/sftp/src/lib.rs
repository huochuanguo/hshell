//! Bounded background SFTP browsing and durable, verified file resumption.
mod connection;
mod local_picker;
mod remote_path;
mod slots;
mod transfer;
mod upload;
mod worker;

pub use connection::{Connection, Entry};
pub use local_picker::{list_local_upload, LocalDirectory, LocalEntry};
pub use remote_path::{remote_absolute, remote_join, remote_name, remote_parent};
pub use slots::{TransferSlots, MAX_CONCURRENT_DOWNLOADS, MAX_CONCURRENT_UPLOADS};
pub use transfer::{Direction, Progress, Transfer, UploadGroup};
pub use upload::{PreparedUpload, UploadPlan, UploadPreview, MAX_UPLOAD_ENTRIES};
pub const MAX_TRANSFERS: usize = 1024;
pub use worker::{
    start_transfer, wait_for_shutdown, BrowseRequest, Browser, BrowserEvent, TransferEvent,
    TransferWorkers, WorkerControl,
};
