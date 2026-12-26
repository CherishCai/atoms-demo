//! 宿主机文件系统安全辅助：写入 / 清理 / 读取会话目录时拒绝或替换符号链接、阻断路径穿越，
//! 防止容器内生成的符号链接把宿主机操作引向会话目录之外。

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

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

/// 在 `base` 内的 `root` 下安全写入相对路径 `rel`：中间目录遇到符号链接时只移除链接并重建目录，
/// 目标文件若是符号链接同样只移除链接后重建普通文件，绝不跟随链接写到宿主机其他位置。
pub fn write_file_under(base: &Path, root: &Path, rel: &str, content: &[u8]) -> Result<(), String> {
    let segments = relative_segments(rel)?;
    let Some((file_name, dirs)) = segments.split_last() else {
        return Err("文件路径为空".to_string());
    };
    let mut current = ensure_dir_within(base, root)?;
    for dir in dirs {
        current.push(dir);
        ensure_real_dir(&current)?;
    }
    let target = current.join(file_name);
    match fs::symlink_metadata(&target) {
        Ok(meta) => {
            if meta.is_dir() && !meta.file_type().is_symlink() {
                return Err(format!("目标路径是目录：{}", target.display()));
            }
            if meta.file_type().is_symlink() {
                tracing::warn!("目标文件是符号链接，移除链接后重建：{}", target.display());
            }
            // 普通文件或符号链接都先删除（remove_file 只移除链接本身，不跟随目标）。
            fs::remove_file(&target).map_err(|e| io_err("清理旧文件", &target, e))?;
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(io_err("读取文件信息", &target, err)),
    }
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .map_err(|e| io_err("创建文件", &target, e))?;
    file.write_all(content)
        .map_err(|e| io_err("写入文件", &target, e))?;
    Ok(())
}

/// 读取普通文件；路径是符号链接 / 目录 / 不存在时返回错误。
pub fn read_to_string_no_follow(path: &Path) -> Result<String, String> {
    let meta = fs::symlink_metadata(path).map_err(|e| io_err("读取文件信息", path, e))?;
    if meta.file_type().is_symlink() {
        return Err(format!("拒绝读取符号链接：{}", path.display()));
    }
    if !meta.is_file() {
        return Err(format!("路径不是普通文件：{}", path.display()));
    }
    fs::read_to_string(path).map_err(|e| io_err("读取文件", path, e))
}

/// 删除单个文件 / 符号链接 / 目录树，递归过程不跟随符号链接。
pub fn remove_entry_no_follow(path: &Path) -> Result<(), String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(io_err("读取条目信息", path, err)),
    };
    if meta.file_type().is_symlink() || meta.is_file() {
        fs::remove_file(path).map_err(|e| io_err("删除文件", path, e))?;
        return Ok(());
    }
    if meta.is_dir() {
        let entries = fs::read_dir(path).map_err(|e| io_err("读取目录", path, e))?;
        for entry in entries {
            let entry = entry.map_err(|e| io_err("读取目录项", path, e))?;
            remove_entry_no_follow(&entry.path())?;
        }
        fs::remove_dir(path).map_err(|e| io_err("删除目录", path, e))?;
    }
    Ok(())
}

/// 清空目录内容（可保留指定顶层条目，如 `node_modules`）；目录本身被符号链接替换时拒绝。
pub fn clear_dir_no_follow(dir: &Path, keep: &[&str]) -> Result<(), String> {
    let meta = match fs::symlink_metadata(dir) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(io_err("读取目录信息", dir, err)),
    };
    if meta.file_type().is_symlink() {
        return Err(format!("目录被符号链接替换，已拒绝清理：{}", dir.display()));
    }
    if !meta.is_dir() {
        return Err(format!("路径不是目录：{}", dir.display()));
    }
    let entries = fs::read_dir(dir).map_err(|e| io_err("读取目录", dir, e))?;
    for entry in entries {
        let entry = entry.map_err(|e| io_err("读取目录项", dir, e))?;
        let name = entry.file_name();
        if keep.iter().any(|k| *k == name.to_string_lossy()) {
            continue;
        }
        remove_entry_no_follow(&entry.path())?;
    }
    Ok(())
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
