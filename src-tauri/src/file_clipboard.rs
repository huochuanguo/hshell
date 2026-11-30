use std::{ffi::OsString, os::windows::ffi::OsStringExt, path::PathBuf, ptr};
use windows_sys::Win32::{
    System::DataExchange::{
        CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    },
    UI::Shell::DragQueryFileW,
};

// CF_HDROP 是资源管理器复制实际文件或目录时提供的标准剪贴板格式。
const CF_HDROP: u32 = 15;
const MAX_PATH_UNITS: usize = 4 * 1024 * 1024;

struct Clipboard;
impl Drop for Clipboard {
    fn drop(&mut self) {
        unsafe { CloseClipboard() };
    }
}

pub fn read_paths() -> Result<Vec<PathBuf>, String> {
    unsafe {
        if OpenClipboard(ptr::null_mut()) == 0 {
            return Err(format!(
                "无法读取剪贴板：{}",
                std::io::Error::last_os_error()
            ));
        }
        let _clipboard = Clipboard;
        if IsClipboardFormatAvailable(CF_HDROP) == 0 {
            return Ok(Vec::new());
        }
        let handle = GetClipboardData(CF_HDROP);
        if handle.is_null() {
            return Err(format!(
                "无法读取剪贴板文件：{}",
                std::io::Error::last_os_error()
            ));
        }
        let count = DragQueryFileW(handle, u32::MAX, ptr::null_mut(), 0);
        if count as usize > hshell_sftp::MAX_UPLOAD_ENTRIES {
            return Err(format!(
                "每次最多选择 {} 个文件和目录",
                hshell_sftp::MAX_UPLOAD_ENTRIES
            ));
        }
        let mut units = 0;
        (0..count)
            .map(|index| {
                let len = DragQueryFileW(handle, index, ptr::null_mut(), 0);
                if len == 0 || len > 32767 {
                    return Err("剪贴板中的文件路径无效".into());
                }
                units += len as usize;
                if units > MAX_PATH_UNITS {
                    return Err("剪贴板文件列表过大".into());
                }
                let mut buffer = vec![0; len as usize + 1];
                if DragQueryFileW(handle, index, buffer.as_mut_ptr(), len + 1) != len {
                    return Err("剪贴板中的文件路径无法读取".into());
                }
                let path = PathBuf::from(OsString::from_wide(&buffer[..len as usize]));
                if !path.is_absolute() || path.to_str().is_none() {
                    return Err("剪贴板中含有无法上传的文件路径".into());
                }
                Ok(path)
            })
            .collect()
    }
}
