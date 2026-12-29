//! 宿主机文件系统安全辅助：写入 / 清理 / 读取会话目录时拒绝或替换符号链接、阻断路径穿越，
//! 防止容器内生成的符号链接把宿主机操作引向会话目录之外。

use std::ffi::{CStr, CString};
use std::fs;
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path, PathBuf};

fn io_err(action: &str, path: &Path, err: std::io::Error) -> String {
    format!("{action}失败（{}）：{err}", path.display())
}

/// 把相对路径拆成安全分段：跳过空段与 `.`，遇到 `..` 或 NUL 直接拒绝。
fn relative_segments(rel: &str) -> Result<Vec<String>, String> {
    if rel.contains('\0') {
        return Err("路径包含非法字符".to_string());
    }
    let normalized = rel.replace('\\', "/");
    let mut segments = Vec::new();
    for segment in normalized.split('/') {
        let segment = segment.trim();
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            return Err("路径不允许包含 ..".to_string());
        }
        segments.push(segment.to_string());
    }
    Ok(segments)
}

/// 确保 `current` 是真实目录：不存在则创建；被符号链接替换则只移除链接本身并重建目录。
fn ensure_real_dir(current: &Path) -> Result<(), String> {
    match fs::symlink_metadata(current) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                tracing::warn!("目录被符号链接替换，移除链接并重建：{}", current.display());
                fs::remove_file(current).map_err(|e| io_err("移除符号链接", current, e))?;
                fs::create_dir(current).map_err(|e| io_err("创建目录", current, e))?;
            } else if !meta.is_dir() {
                return Err(format!("路径不是目录：{}", current.display()));
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir(current).map_err(|e| io_err("创建目录", current, e))?;
        }
        Err(err) => return Err(io_err("读取目录信息", current, err)),
    }
    Ok(())
}

/// 在 `base` 内创建 / 校验目录 `root`，逐段拒绝并替换符号链接，返回 canonical 路径。
pub fn ensure_dir_within(base: &Path, root: &Path) -> Result<PathBuf, String> {
    fs::create_dir_all(base).map_err(|e| io_err("创建基础目录", base, e))?;
    let base_canon = fs::canonicalize(base).map_err(|e| io_err("解析基础目录", base, e))?;
    let rel = root
        .strip_prefix(base)
        .map_err(|_| format!("目标目录不在允许范围内：{}", root.display()))?;
    let mut current = base_canon.clone();
    for segment in rel.components() {
        let name = match segment {
            std::path::Component::Normal(name) => name,
            std::path::Component::CurDir => continue,
            _ => return Err(format!("目标目录包含非法路径段：{}", root.display())),
        };
        current.push(name);
        ensure_real_dir(&current)?;
    }
    let canon = fs::canonicalize(&current).map_err(|e| io_err("解析目录", &current, e))?;
    if !canon.starts_with(&base_canon) {
        return Err(format!("目录越界：{}", canon.display()));
    }
    Ok(canon)
}

enum EntryKind {
    Dir,
    Symlink,
    Other,
}

fn cstring_segment(segment: &str) -> Result<CString, String> {
    CString::new(segment).map_err(|_| "路径包含非法字符".to_string())
}

fn open_dir_path(path: &Path) -> std::io::Result<OwnedFd> {
    let c = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "路径包含非法字符"))?;
    let fd = unsafe {
        libc::open(
            c.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(unsafe { OwnedFd::from_raw_fd(fd) })
    }
}

fn open_dir_at(parent: &OwnedFd, name: &CString) -> std::io::Result<OwnedFd> {
    let fd = unsafe {
        libc::openat(
            parent.as_raw_fd(),
            name.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(unsafe { OwnedFd::from_raw_fd(fd) })
    }
}

fn entry_kind_at(parent: &OwnedFd, name: &CString) -> std::io::Result<Option<EntryKind>> {
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    let rc = unsafe {
        libc::fstatat(
            parent.as_raw_fd(),
            name.as_ptr(),
            &mut stat,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if rc != 0 {
        let err = std::io::Error::last_os_error();
        if err.kind() == std::io::ErrorKind::NotFound {
            return Ok(None);
        }
        return Err(err);
    }
    let format = stat.st_mode & libc::S_IFMT;
    let kind = if format == libc::S_IFDIR {
        EntryKind::Dir
    } else if format == libc::S_IFLNK {
        EntryKind::Symlink
    } else {
        EntryKind::Other
    };
    Ok(Some(kind))
}

fn unlink_at(parent: &OwnedFd, name: &CString) -> std::io::Result<()> {
    let rc = unsafe { libc::unlinkat(parent.as_raw_fd(), name.as_ptr(), 0) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

fn mkdir_at(parent: &OwnedFd, name: &CString) -> std::io::Result<()> {
    let rc = unsafe { libc::mkdirat(parent.as_raw_fd(), name.as_ptr(), 0o755) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

/// 以目录 fd 为锚点逐段打开或创建真实目录；符号链接只移除链接本身，绝不跟随。
fn open_or_create_dir_no_follow(
    parent: &OwnedFd,
    name: &CString,
    display_path: &Path,
) -> Result<OwnedFd, String> {
    for _ in 0..8 {
        match open_dir_at(parent, name) {
            Ok(fd) => return Ok(fd),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                match mkdir_at(parent, name) {
                    Ok(()) => continue,
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(e) => return Err(io_err("创建目录", display_path, e)),
                }
            }
            Err(err)
                if err.raw_os_error() == Some(libc::ELOOP)
                    || err.kind() == std::io::ErrorKind::NotADirectory =>
            {
                match entry_kind_at(parent, name) {
                    Ok(Some(EntryKind::Symlink)) => {
                        tracing::warn!(
                            "目录被符号链接替换，移除链接并重建：{}",
                            display_path.display()
                        );
                        match unlink_at(parent, name) {
                            Ok(()) => continue,
                            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                            Err(e) => return Err(io_err("移除符号链接", display_path, e)),
                        }
                    }
                    Ok(Some(EntryKind::Dir)) => continue,
                    Ok(Some(EntryKind::Other)) => {
                        return Err(format!("路径不是目录：{}", display_path.display()));
                    }
                    Ok(None) => continue,
                    Err(e) => return Err(io_err("读取目录信息", display_path, e)),
                }
            }
            Err(err) => return Err(io_err("创建目录", display_path, err)),
        }
    }
    Err(format!("目录创建重试次数过多：{}", display_path.display()))
}

/// 在 `base` 内的 `root` 下安全写入相对路径 `rel`：基于目录 fd + `openat` 逐段推进，
/// 中间目录遇到符号链接时只移除链接并重建目录，目标文件使用 `O_CREAT|O_EXCL|O_NOFOLLOW`，
/// 避免检查与打开之间的符号链接替换（TOCTOU）把写入引向宿主机其他位置。
pub fn write_file_under(base: &Path, root: &Path, rel: &str, content: &[u8]) -> Result<(), String> {
    let segments = relative_segments(rel)?;
    let Some((file_name, dirs)) = segments.split_last() else {
        return Err("文件路径为空".to_string());
    };
    fs::create_dir_all(base).map_err(|e| io_err("创建基础目录", base, e))?;
    let base_canon = fs::canonicalize(base).map_err(|e| io_err("解析基础目录", base, e))?;
    let rel_root = root
        .strip_prefix(base)
        .map_err(|_| format!("目标目录不在允许范围内：{}", root.display()))?;
    let mut dir_names: Vec<String> = Vec::new();
    for component in rel_root.components() {
        match component {
            Component::Normal(name) => dir_names.push(name.to_string_lossy().into_owned()),
            Component::CurDir => {}
            _ => return Err(format!("目标目录包含非法路径段：{}", root.display())),
        }
    }
    dir_names.extend(dirs.iter().cloned());
    let mut dir_fd = open_dir_path(&base_canon).map_err(|e| io_err("打开基础目录", base, e))?;
    let mut display_dir = base_canon.clone();
    for dir in &dir_names {
        let name = cstring_segment(dir)?;
        display_dir.push(dir);
        dir_fd = open_or_create_dir_no_follow(&dir_fd, &name, &display_dir)?;
    }
    let target_display = display_dir.join(file_name);
    let file_c = cstring_segment(file_name)?;
    for _ in 0..8 {
        let fd = unsafe {
            libc::openat(
                dir_fd.as_raw_fd(),
                file_c.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o644 as libc::c_uint,
            )
        };
        if fd >= 0 {
            let mut file = unsafe { fs::File::from_raw_fd(fd) };
            file.write_all(content)
                .map_err(|e| io_err("写入文件", &target_display, e))?;
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        if err.kind() != std::io::ErrorKind::AlreadyExists {
            return Err(io_err("创建文件", &target_display, err));
        }
        match entry_kind_at(&dir_fd, &file_c) {
            Ok(Some(EntryKind::Dir)) => {
                return Err(format!("目标路径是目录：{}", target_display.display()));
            }
            Ok(Some(EntryKind::Symlink)) => {
                tracing::warn!(
                    "目标文件是符号链接，移除链接后重建：{}",
                    target_display.display()
                );
            }
            Ok(Some(EntryKind::Other)) | Ok(None) => {}
            Err(e) => return Err(io_err("读取文件信息", &target_display, e)),
        }
        match unlink_at(&dir_fd, &file_c) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(io_err("清理旧文件", &target_display, e)),
        }
    }
    Err(format!(
        "文件创建重试次数过多：{}",
        target_display.display()
    ))
}

/// 从根目录（或当前目录）逐段 `openat` + `O_NOFOLLOW` 打开文件，避免路径中任一段被替换为符号链接。
pub fn open_no_follow(path: &Path) -> std::io::Result<fs::File> {
    let mut names: Vec<CString> = Vec::new();
    for component in path.components() {
        match component {
            Component::RootDir | Component::CurDir => {}
            Component::Normal(name) => {
                let c = CString::new(name.as_bytes()).map_err(|_| {
                    std::io::Error::new(std::io::ErrorKind::InvalidInput, "路径包含非法字符")
                })?;
                names.push(c);
            }
            _ => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "路径不允许包含 ..",
                ));
            }
        }
    }
    let Some((last, dirs)) = names.split_last() else {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "路径为空",
        ));
    };
    let mut current = if path.is_absolute() {
        open_dir_path(Path::new("/"))?
    } else {
        open_dir_path(Path::new("."))?
    };
    for name in dirs {
        current = open_dir_at(&current, name)?;
    }
    let fd = unsafe {
        libc::openat(
            current.as_raw_fd(),
            last.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(unsafe { fs::File::from_raw_fd(fd) })
    }
}

/// 读取普通文件；路径是符号链接 / 目录 / 不存在时返回错误，打开过程不跟随路径中的符号链接。
pub fn read_to_string_no_follow(path: &Path) -> Result<String, String> {
    let meta = fs::symlink_metadata(path).map_err(|e| io_err("读取文件信息", path, e))?;
    if meta.file_type().is_symlink() {
        return Err(format!("拒绝读取符号链接：{}", path.display()));
    }
    if !meta.is_file() {
        return Err(format!("路径不是普通文件：{}", path.display()));
    }
    let parent = path.parent().filter(|dir| !dir.as_os_str().is_empty());
    let parent_name = path
        .file_name()
        .ok_or_else(|| "路径缺少文件名".to_string())?;
    let canon_parent = match parent {
        Some(dir) => fs::canonicalize(dir).map_err(|e| io_err("解析所在目录", dir, e))?,
        None => fs::canonicalize(".").map_err(|e| io_err("解析当前目录", Path::new("."), e))?,
    };
    let resolved = canon_parent.join(parent_name);
    let mut file = open_no_follow(&resolved).map_err(|e| io_err("打开文件", path, e))?;
    let mut content = String::new();
    file.read_to_string(&mut content)
        .map_err(|e| io_err("读取文件", path, e))?;
    Ok(content)
}

/// 不跟随符号链接地逐段打开已存在的目录（`path` 需为绝对路径或相对当前目录路径）。
#[cfg(test)]
fn open_dir_no_follow(path: &Path) -> Result<OwnedFd, std::io::Error> {
    let mut names: Vec<CString> = Vec::new();
    for component in path.components() {
        match component {
            Component::RootDir | Component::CurDir => {}
            Component::Normal(name) => {
                let c = CString::new(name.as_bytes()).map_err(|_| {
                    std::io::Error::new(std::io::ErrorKind::InvalidInput, "路径包含非法字符")
                })?;
                names.push(c);
            }
            _ => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "路径不允许包含 ..",
                ));
            }
        }
    }
    let mut current = if path.is_absolute() {
        open_dir_path(Path::new("/"))?
    } else {
        open_dir_path(Path::new("."))?
    };
    for name in &names {
        current = open_dir_at(&current, name)?;
    }
    Ok(current)
}

fn read_dir_entries_at(dir: &OwnedFd, display: &Path) -> Result<Vec<Vec<u8>>, String> {
    let dup = unsafe { libc::dup(dir.as_raw_fd()) };
    if dup < 0 {
        return Err(io_err("读取目录", display, std::io::Error::last_os_error()));
    }
    let dirp = unsafe { libc::fdopendir(dup) };
    if dirp.is_null() {
        let err = std::io::Error::last_os_error();
        unsafe { libc::close(dup) };
        return Err(io_err("读取目录", display, err));
    }
    let mut names: Vec<Vec<u8>> = Vec::new();
    loop {
        let entry = unsafe { libc::readdir(dirp) };
        if entry.is_null() {
            break;
        }
        let name_ptr = unsafe { (*entry).d_name.as_ptr() };
        let bytes = unsafe { CStr::from_ptr(name_ptr) }.to_bytes().to_vec();
        if bytes == b"." || bytes == b".." {
            continue;
        }
        names.push(bytes);
    }
    unsafe { libc::closedir(dirp) };
    Ok(names)
}

/// 在已打开的目录 fd 内逐项删除内容（不跟随符号链接），可保留指定名称的子项。
fn remove_contents_at(dir: &OwnedFd, display: &Path, keep: &[&str]) -> Result<(), String> {
    for raw_name in read_dir_entries_at(dir, display)? {
        if keep.iter().any(|k| k.as_bytes() == raw_name.as_slice()) {
            continue;
        }
        let name = CString::new(raw_name.clone()).map_err(|_| "路径包含非法字符".to_string())?;
        let child_display = display.join(String::from_utf8_lossy(&raw_name).as_ref());
        match open_dir_at(dir, &name) {
            Ok(child_dir) => {
                let result = remove_contents_at(&child_dir, &child_display, &[]);
                drop(child_dir);
                result?;
                let rc =
                    unsafe { libc::unlinkat(dir.as_raw_fd(), name.as_ptr(), libc::AT_REMOVEDIR) };
                if rc != 0 {
                    let err = std::io::Error::last_os_error();
                    if err.kind() != std::io::ErrorKind::NotFound {
                        return Err(io_err("删除目录", &child_display, err));
                    }
                }
            }
            Err(err)
                if err.raw_os_error() == Some(libc::ELOOP)
                    || err.kind() == std::io::ErrorKind::NotADirectory =>
            {
                // 普通文件或符号链接：unlinkat 只移除条目本身，不跟随链接目标。
                match unlink_at(dir, &name) {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(io_err("删除文件", &child_display, e)),
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(io_err("读取条目信息", &child_display, err)),
        }
    }
    Ok(())
}

#[cfg(test)]
fn cstring_os(name: &std::ffi::OsStr) -> Result<CString, String> {
    CString::new(name.as_bytes()).map_err(|_| "路径包含非法字符".to_string())
}

/// 在已打开的父目录 fd 内删除单个条目（文件 / 符号链接 / 目录树），不跟随符号链接。
fn remove_entry_at(parent_fd: &OwnedFd, name_c: &CString, display: &Path) -> Result<(), String> {
    match open_dir_at(parent_fd, name_c) {
        Ok(dir_fd) => {
            remove_contents_at(&dir_fd, display, &[])?;
            drop(dir_fd);
            let rc = unsafe {
                libc::unlinkat(parent_fd.as_raw_fd(), name_c.as_ptr(), libc::AT_REMOVEDIR)
            };
            if rc != 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() != std::io::ErrorKind::NotFound {
                    return Err(io_err("删除目录", display, err));
                }
            }
        }
        Err(err)
            if err.raw_os_error() == Some(libc::ELOOP)
                || err.kind() == std::io::ErrorKind::NotADirectory =>
        {
            match unlink_at(parent_fd, name_c) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(io_err("删除文件", display, e)),
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(io_err("读取条目信息", display, err)),
    }
    Ok(())
}

/// 删除单个文件 / 符号链接 / 目录树，递归过程基于目录 fd + `openat` 不跟随符号链接。
/// 注意：仍会解析父目录路径中的符号链接；容器可控路径请使用 `remove_entry_under`。
#[cfg(test)]
pub fn remove_entry_no_follow(path: &Path) -> Result<(), String> {
    let parent = path.parent().filter(|dir| !dir.as_os_str().is_empty());
    let Some(name) = path.file_name() else {
        // 路径为根目录或空路径时不做递归删除，避免误删。
        return Err(format!("拒绝删除无效路径：{}", path.display()));
    };
    let canon_parent = match parent {
        Some(dir) => match fs::canonicalize(dir) {
            Ok(dir) => dir,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(io_err("解析所在目录", dir, err)),
        },
        None => fs::canonicalize(".").map_err(|e| io_err("解析当前目录", Path::new("."), e))?,
    };
    let parent_fd = match open_dir_no_follow(&canon_parent) {
        Ok(fd) => fd,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(io_err("打开所在目录", path, err)),
    };
    let name_c = cstring_os(name)?;
    remove_entry_at(&parent_fd, &name_c, path)
}

/// 把 `path` 解析为相对可信根目录 `base` 的路径分段（禁止 `..` 或越界）。
fn relative_components_from(base: &Path, path: &Path) -> Result<(PathBuf, Vec<String>), String> {
    let base_canon = fs::canonicalize(base).map_err(|e| io_err("解析可信根目录", base, e))?;
    let rel = path
        .strip_prefix(base)
        .or_else(|_| path.strip_prefix(&base_canon))
        .map_err(|_| format!("目标路径不在允许范围内：{}", path.display()))?;
    let mut names: Vec<String> = Vec::new();
    for component in rel.components() {
        match component {
            Component::Normal(name) => names.push(name.to_string_lossy().into_owned()),
            Component::CurDir => {}
            _ => return Err(format!("目标路径包含非法路径段：{}", path.display())),
        }
    }
    Ok((base_canon, names))
}

fn open_parent_under(
    base: &Path,
    names: &[String],
    display: &Path,
) -> Result<Option<OwnedFd>, String> {
    let mut dir_fd = open_dir_path(base).map_err(|e| io_err("打开可信根目录", base, e))?;
    for name in names {
        let segment = cstring_segment(name)?;
        match open_dir_at(&dir_fd, &segment) {
            Ok(next) => dir_fd = next,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(io_err("打开所在目录", display, err)),
        }
    }
    Ok(Some(dir_fd))
}

/// 在可信根目录 `base` 内删除 `path`（文件 / 符号链接 / 目录树）：
/// 从 `base` 起逐段 `openat` + `O_NOFOLLOW`，中间路径出现符号链接时拒绝跟随，不删除根目录本身。
pub fn remove_entry_under(base: &Path, path: &Path) -> Result<(), String> {
    if !base.exists() {
        return Ok(());
    }
    let (base_canon, names) = relative_components_from(base, path)?;
    let Some((last, dirs)) = names.split_last() else {
        return Err(format!("拒绝删除可信根目录：{}", path.display()));
    };
    let Some(parent_fd) = open_parent_under(&base_canon, dirs, path)? else {
        return Ok(());
    };
    let name_c = cstring_segment(last)?;
    remove_entry_at(&parent_fd, &name_c, path)
}

/// 若可信根 `base` 内的 `path` 是一个真实空目录（不跟随符号链接），则移除并返回 true；
/// 非空 / 不存在 / 符号链接 / 非目录返回 false。
pub fn remove_empty_dir_under(base: &Path, path: &Path) -> Result<bool, String> {
    if !base.exists() {
        return Ok(false);
    }
    let (base_canon, names) = relative_components_from(base, path)?;
    let Some((last, dirs)) = names.split_last() else {
        return Ok(false);
    };
    let Some(parent_fd) = open_parent_under(&base_canon, dirs, path)? else {
        return Ok(false);
    };
    let name_c = cstring_segment(last)?;
    let dir_fd = match open_dir_at(&parent_fd, &name_c) {
        Ok(fd) => fd,
        Err(err)
            if err.kind() == std::io::ErrorKind::NotFound
                || err.kind() == std::io::ErrorKind::NotADirectory
                || err.raw_os_error() == Some(libc::ELOOP) =>
        {
            return Ok(false);
        }
        Err(err) => return Err(io_err("打开目录", path, err)),
    };
    let entries = read_dir_entries_at(&dir_fd, path)?;
    if !entries.is_empty() {
        return Ok(false);
    }
    drop(dir_fd);
    let rc = unsafe { libc::unlinkat(parent_fd.as_raw_fd(), name_c.as_ptr(), libc::AT_REMOVEDIR) };
    if rc == 0 {
        return Ok(true);
    }
    let err = std::io::Error::last_os_error();
    if err.kind() == std::io::ErrorKind::NotFound
        || err.raw_os_error() == Some(libc::ENOTEMPTY)
        || err.raw_os_error() == Some(libc::EEXIST)
    {
        Ok(false)
    } else {
        Err(io_err("删除目录", path, err))
    }
}

/// 在可信根目录 `base` 内清空目录 `dir` 的内容（可保留指定顶层条目）；
/// 目标本身或中间路径被符号链接替换时拒绝。
pub fn clear_dir_under(base: &Path, dir: &Path, keep: &[&str]) -> Result<(), String> {
    if !base.exists() {
        return Ok(());
    }
    let (base_canon, names) = relative_components_from(base, dir)?;
    let Some((last, dirs)) = names.split_last() else {
        return Err(format!("路径不是目录：{}", dir.display()));
    };
    let Some(parent_fd) = open_parent_under(&base_canon, dirs, dir)? else {
        return Ok(());
    };
    let name_c = cstring_segment(last)?;
    match open_dir_at(&parent_fd, &name_c) {
        Ok(dir_fd) => remove_contents_at(&dir_fd, dir, keep),
        Err(err)
            if err.raw_os_error() == Some(libc::ELOOP)
                || err.kind() == std::io::ErrorKind::NotADirectory =>
        {
            match entry_kind_at(&parent_fd, &name_c) {
                Ok(Some(EntryKind::Symlink)) => {
                    Err(format!("目录被符号链接替换，已拒绝清理：{}", dir.display()))
                }
                Ok(Some(EntryKind::Dir)) => Ok(()),
                Ok(Some(EntryKind::Other)) => Err(format!("路径不是目录：{}", dir.display())),
                Ok(None) => Ok(()),
                Err(e) => Err(io_err("读取目录信息", dir, e)),
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(io_err("读取目录信息", dir, err)),
    }
}

/// 清空目录内容（可保留指定顶层条目，如 `node_modules`）；目录本身被符号链接替换时拒绝。
#[cfg(test)]
pub fn clear_dir_no_follow(dir: &Path, keep: &[&str]) -> Result<(), String> {
    let parent = dir.parent().filter(|p| !p.as_os_str().is_empty());
    let Some(name) = dir.file_name() else {
        return Err(format!("路径不是目录：{}", dir.display()));
    };
    let canon_parent = match parent {
        Some(p) => match fs::canonicalize(p) {
            Ok(p) => p,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(io_err("解析所在目录", p, err)),
        },
        None => fs::canonicalize(".").map_err(|e| io_err("解析当前目录", Path::new("."), e))?,
    };
    let parent_fd = match open_dir_no_follow(&canon_parent) {
        Ok(fd) => fd,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(io_err("打开所在目录", dir, err)),
    };
    let name_c = cstring_os(name)?;
    match open_dir_at(&parent_fd, &name_c) {
        Ok(dir_fd) => remove_contents_at(&dir_fd, dir, keep),
        Err(err)
            if err.raw_os_error() == Some(libc::ELOOP)
                || err.kind() == std::io::ErrorKind::NotADirectory =>
        {
            match entry_kind_at(&parent_fd, &name_c) {
                Ok(Some(EntryKind::Symlink)) => {
                    Err(format!("目录被符号链接替换，已拒绝清理：{}", dir.display()))
                }
                Ok(Some(EntryKind::Dir)) => Ok(()),
                Ok(Some(EntryKind::Other)) => Err(format!("路径不是目录：{}", dir.display())),
                Ok(None) => Ok(()),
                Err(e) => Err(io_err("读取目录信息", dir, e)),
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(io_err("读取目录信息", dir, err)),
    }
}

/// 解析 canonical 路径并确认它仍位于 `base` 之内；不存在或越界返回 `None`。
pub fn canonical_within(base: &Path, candidate: &Path) -> Option<PathBuf> {
    let base_canon = fs::canonicalize(base).ok()?;
    let candidate_canon = fs::canonicalize(candidate).ok()?;
    candidate_canon
        .starts_with(&base_canon)
        .then_some(candidate_canon)
}

/// 只读校验：`root` 必须存在、相对 `base` 的每一段都是真实目录（拒绝符号链接），
/// 且 canonical 后仍位于 `base` 内；用于限定预览产物根目录。
pub fn canonical_dir_within_no_symlink(base: &Path, root: &Path) -> Option<PathBuf> {
    let base_canon = fs::canonicalize(base).ok()?;
    let rel = root.strip_prefix(base).ok()?;
    let mut current = base_canon.clone();
    for component in rel.components() {
        match component {
            std::path::Component::Normal(name) => {
                current.push(name);
                let meta = fs::symlink_metadata(&current).ok()?;
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return None;
                }
            }
            std::path::Component::CurDir => {}
            _ => return None,
        }
    }
    let canon = fs::canonicalize(&current).ok()?;
    canon.starts_with(&base_canon).then_some(canon)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "atoms-safe-fs-{label}-{}",
            crate::repo::new_id("t")
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn write_file_under_creates_nested_dirs_and_writes() {
        let base = temp_dir("write");
        let root = base.join(".preview").join("static");
        write_file_under(&base, &root, "web/index.html", b"<h1>ok</h1>").expect("write");
        assert_eq!(
            fs::read_to_string(root.join("web/index.html")).unwrap(),
            "<h1>ok</h1>"
        );
        // 重复覆盖普通文件允许。
        write_file_under(&base, &root, "web/index.html", b"<h1>v2</h1>").expect("rewrite");
        assert_eq!(
            fs::read_to_string(root.join("web/index.html")).unwrap(),
            "<h1>v2</h1>"
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn relative_segments_reject_traversal() {
        assert!(relative_segments("../escape.txt").is_err());
        assert!(relative_segments("a/../../b").is_err());
        assert!(relative_segments("a\0b").is_err());
        assert_eq!(relative_segments("a/./b").unwrap(), vec!["a", "b"]);
    }

    #[cfg(unix)]
    #[test]
    fn write_file_under_replaces_symlinked_dir_and_file_without_touching_target() {
        use std::os::unix::fs::symlink;
        let base = temp_dir("symlink-write");
        let outside = temp_dir("outside");
        let root = base.join(".preview").join("app");
        fs::create_dir_all(&root).unwrap();
        let outside_file = outside.join("victim.txt");
        fs::write(&outside_file, "original").unwrap();

        // 中间目录被替换为指向宿主目录的符号链接：只移除链接，写入仍落在会话目录内。
        symlink(&outside, root.join("src")).unwrap();
        write_file_under(&base, &root, "src/index.ts", b"safe").expect("write should succeed");
        let meta = fs::symlink_metadata(root.join("src")).unwrap();
        assert!(meta.is_dir());
        assert!(!meta.file_type().is_symlink());
        assert_eq!(
            fs::read_to_string(root.join("src/index.ts")).unwrap(),
            "safe"
        );
        assert_eq!(fs::read_to_string(&outside_file).unwrap(), "original");
        assert!(!outside.join("index.ts").exists());

        // 目标文件是符号链接：只移除链接并写入普通文件，外部文件保持不变。
        symlink(&outside_file, root.join("index.html")).unwrap();
        write_file_under(&base, &root, "index.html", b"safe-html").expect("write should succeed");
        assert!(
            !fs::symlink_metadata(root.join("index.html"))
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert_eq!(
            fs::read_to_string(root.join("index.html")).unwrap(),
            "safe-html"
        );
        assert_eq!(fs::read_to_string(&outside_file).unwrap(), "original");

        let _ = fs::remove_dir_all(&base);
        let _ = fs::remove_dir_all(&outside);
    }

    #[cfg(unix)]
    #[test]
    fn ensure_dir_within_replaces_symlinked_root_and_clear_preserves_keep() {
        use std::os::unix::fs::symlink;
        let base = temp_dir("ensure-dir");
        let outside = temp_dir("outside-dir");
        let root = base.join(".preview");
        symlink(&outside, &root).unwrap();
        let created = ensure_dir_within(&base, &root.join("app")).expect("heal symlink");
        assert!(
            !fs::symlink_metadata(&root)
                .unwrap()
                .file_type()
                .is_symlink(),
            "symlink should be replaced by a real directory"
        );
        assert!(created.starts_with(fs::canonicalize(&base).unwrap()));
        assert!(outside.exists(), "symlink target must not be deleted");

        // clear_dir_no_follow 保留 node_modules，删除其余内容且不跟随符号链接。
        fs::create_dir_all(root.join("app/node_modules/pkg")).unwrap();
        fs::write(root.join("app/node_modules/pkg/index.js"), "keep").unwrap();
        fs::create_dir_all(root.join("app/dist")).unwrap();
        fs::write(root.join("app/dist/index.html"), "drop").unwrap();
        symlink(&outside, root.join("app/linked")).unwrap();
        clear_dir_no_follow(&root.join("app"), &["node_modules"]).unwrap();
        assert!(root.join("app/node_modules/pkg/index.js").exists());
        assert!(!root.join("app/dist").exists());
        assert!(fs::symlink_metadata(root.join("app/linked")).is_err());
        assert!(outside.exists(), "symlink target must not be deleted");

        let _ = fs::remove_dir_all(&base);
        let _ = fs::remove_dir_all(&outside);
    }

    #[cfg(unix)]
    #[test]
    fn canonical_within_rejects_symlink_escape() {
        use std::os::unix::fs::symlink;
        let base = temp_dir("canon");
        let outside = temp_dir("canon-outside");
        fs::create_dir_all(base.join(".preview/static")).unwrap();
        fs::write(outside.join("index.html"), "secret").unwrap();
        fs::remove_dir_all(base.join(".preview/static")).unwrap();
        symlink(&outside, base.join(".preview/static")).unwrap();
        assert!(
            canonical_within(&base, &base.join(".preview/static")).is_none(),
            "symlink pointing outside base must be rejected"
        );
        let _ = fs::remove_dir_all(&base);
        let _ = fs::remove_dir_all(&outside);
    }

    #[cfg(unix)]
    #[test]
    fn canonical_dir_within_no_symlink_rejects_symlink_and_accepts_real_dir() {
        use std::os::unix::fs::symlink;
        let base = temp_dir("canon-nosym");
        let outside = temp_dir("canon-nosym-outside");
        fs::create_dir_all(base.join(".preview/static")).unwrap();
        assert_eq!(
            canonical_dir_within_no_symlink(&base, &base.join(".preview/static")),
            Some(fs::canonicalize(base.join(".preview/static")).unwrap())
        );
        fs::remove_dir_all(base.join(".preview/static")).unwrap();
        symlink(&outside, base.join(".preview/static")).unwrap();
        assert!(canonical_dir_within_no_symlink(&base, &base.join(".preview/static")).is_none());
        let _ = fs::remove_dir_all(&base);
        let _ = fs::remove_dir_all(&outside);
    }

    #[cfg(unix)]
    #[test]
    fn remove_entry_under_rejects_symlinked_parent_and_spares_outside_files() {
        use std::os::unix::fs::symlink;
        let base = temp_dir("under-base");
        let outside = temp_dir("under-outside");
        fs::write(outside.join("victim.txt"), "keep").unwrap();
        symlink(&outside, base.join("scripts")).unwrap();
        let err = remove_entry_under(&base, &base.join("scripts/victim.txt"))
            .expect_err("symlinked parent must be rejected");
        assert!(
            err.contains("打开所在目录") || err.contains("符号链接"),
            "{err}"
        );
        assert_eq!(
            fs::read_to_string(outside.join("victim.txt")).unwrap(),
            "keep"
        );
        let clear_err = clear_dir_under(&base, &base.join("scripts"), &[])
            .expect_err("symlinked dir must be rejected");
        assert!(clear_err.contains("符号链接"), "{clear_err}");
        assert_eq!(
            fs::read_to_string(outside.join("victim.txt")).unwrap(),
            "keep"
        );

        // 正常目录树可以删除，且不跨越可信根。
        fs::create_dir_all(base.join("ok/sub")).unwrap();
        fs::write(base.join("ok/sub/file.txt"), "x").unwrap();
        remove_entry_under(&base, &base.join("ok")).expect("remove inside base");
        assert!(!base.join("ok").exists());
        let escape = remove_entry_under(&base, &base.join("../escape"))
            .expect_err("path outside base must be rejected");
        assert!(
            escape.contains("不在允许范围内") || escape.contains("非法路径段"),
            "{escape}"
        );
        let _ = fs::remove_dir_all(&base);
        let _ = fs::remove_dir_all(&outside);
    }

    #[cfg(unix)]
    #[test]
    fn remove_empty_dir_under_only_removes_real_empty_dirs_inside_base() {
        use std::os::unix::fs::symlink;
        let base = temp_dir("empty-dir-base");
        let outside = temp_dir("empty-dir-outside");
        fs::create_dir_all(base.join("empty")).unwrap();
        assert!(remove_empty_dir_under(&base, &base.join("empty")).unwrap());
        assert!(!base.join("empty").exists());

        fs::create_dir_all(base.join("nonempty")).unwrap();
        fs::write(base.join("nonempty/file.txt"), "x").unwrap();
        assert!(!remove_empty_dir_under(&base, &base.join("nonempty")).unwrap());
        assert!(base.join("nonempty/file.txt").exists());

        symlink(&outside, base.join("linked")).unwrap();
        assert!(!remove_empty_dir_under(&base, &base.join("linked")).unwrap());
        assert!(outside.exists(), "symlink target must not be removed");
        let _ = fs::remove_dir_all(&base);
        let _ = fs::remove_dir_all(&outside);
    }

    #[cfg(unix)]
    #[test]
    fn remove_entry_no_follow_deletes_tree_without_following_symlinks() {
        use std::os::unix::fs::symlink;
        let base = temp_dir("remove");
        let outside = temp_dir("remove-outside");
        fs::write(outside.join("keep.txt"), "keep").unwrap();
        fs::create_dir_all(base.join("tree/sub")).unwrap();
        fs::write(base.join("tree/sub/file.txt"), "x").unwrap();
        symlink(&outside, base.join("tree/link")).unwrap();
        remove_entry_no_follow(&base.join("tree")).expect("remove tree");
        assert!(!base.join("tree").exists());
        assert_eq!(
            fs::read_to_string(outside.join("keep.txt")).unwrap(),
            "keep"
        );
        // 单个符号链接被移除时也不能删除链接目标。
        symlink(&outside, base.join("link-file")).unwrap();
        remove_entry_no_follow(&base.join("link-file")).expect("remove link");
        assert!(!base.join("link-file").exists());
        assert!(outside.join("keep.txt").exists());
        let _ = fs::remove_dir_all(&base);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn read_to_string_no_follow_rejects_symlink() {
        let base = temp_dir("read");
        let target = base.join("secret.txt");
        fs::write(&target, "secret").unwrap();
        #[cfg(unix)]
        {
            let link = base.join("link.txt");
            std::os::unix::fs::symlink(&target, &link).unwrap();
            assert!(read_to_string_no_follow(&link).is_err());
        }
        assert_eq!(read_to_string_no_follow(&target).unwrap(), "secret");
        let _ = fs::remove_dir_all(&base);
    }
}
