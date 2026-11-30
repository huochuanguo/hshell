use crate::Direction;

pub const MAX_CONCURRENT_UPLOADS: usize = 6;
pub const MAX_CONCURRENT_DOWNLOADS: usize = 2;

/// 上传和下载使用独立配额，批量上传不能占用下载名额。
#[derive(Default)]
pub struct TransferSlots {
    uploads: usize,
    downloads: usize,
}

impl TransferSlots {
    pub fn from_running(directions: impl IntoIterator<Item = Direction>) -> Self {
        let mut slots = Self::default();
        for direction in directions {
            match direction {
                Direction::Upload => slots.uploads += 1,
                Direction::Download => slots.downloads += 1,
            }
        }
        slots
    }

    pub fn try_reserve(&mut self, direction: Direction) -> bool {
        let (used, limit) = match direction {
            Direction::Upload => (&mut self.uploads, MAX_CONCURRENT_UPLOADS),
            Direction::Download => (&mut self.downloads, MAX_CONCURRENT_DOWNLOADS),
        };
        if *used >= limit {
            return false;
        }
        *used += 1;
        true
    }

    pub fn running(&self) -> usize {
        self.uploads + self.downloads
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Direction::{Download, Upload};

    #[test]
    fn upload_and_download_have_independent_limits() {
        let mut slots = TransferSlots::default();
        for _ in 0..6 {
            assert!(slots.try_reserve(Upload));
        }
        assert!(!slots.try_reserve(Upload));
        assert!(slots.try_reserve(Download));
        assert!(slots.try_reserve(Download));
        assert!(!slots.try_reserve(Download));
        assert_eq!(slots.running(), 8);
    }

    #[test]
    fn freeing_one_upload_slot_only_admits_one_waiting_upload() {
        let mut slots = TransferSlots::from_running([
            Upload, Upload, Upload, Upload, Upload, Download, Download,
        ]);
        assert!(!slots.try_reserve(Download));
        assert!(slots.try_reserve(Upload));
        assert!(!slots.try_reserve(Upload));
        assert_eq!(slots.running(), 8);
    }
}
